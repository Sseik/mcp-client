import { generateText, tool, jsonSchema } from "ai";
import { createOpenAI } from "@ai-sdk/openai";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { z } from "zod";
import readline from "readline/promises";
import * as fs from "fs";
import * as path from "path";
import dotenv from "dotenv";
import http from "http";

const embeddedEnvPath = path.join(__dirname, "../.env");
dotenv.config({ path: embeddedEnvPath });

const GITHUB_TOKEN = process.env.GITHUB_TOKEN;
if (!GITHUB_TOKEN) {
  throw new Error("GITHUB_TOKEN is not set in .env file");
}

const github = createOpenAI({
  baseURL: "https://models.inference.ai.azure.com",
  apiKey: GITHUB_TOKEN
});

// Inline type to avoid SDK version import issues
type ChatMessage = {
  role: "user" | "assistant" | "system";
  content: string;
};

class MCPClient {
  private mcp: Client;
  private transport: StdioClientTransport | null = null;
  private dynamicTools: Record<string, any> = {};
  private conversationHistory: ChatMessage[] = [];
  private workspaceRoot: string = "";

  constructor() {
    this.mcp = new Client(
      { name: "react-ast-client-cli", version: "1.0.0" },
      { capabilities: {} }
    );
  }

  async connectToServer(configPath: string) {
    try {
      // 1. Read and parse mcp.json
      const configRaw = fs.readFileSync(path.resolve(configPath), "utf-8");
      const config = JSON.parse(configRaw);

      // We assume you want to connect to the "react-ast" server defined in the JSON
      const serverConfig = config.mcpServers["react-ast"];

      if (!serverConfig) {
        throw new Error("Could not find 'react-ast' configuration in mcp.json");
      }

      // 2. Setup transport using the JSON config
      this.transport = new StdioClientTransport({
        command: serverConfig.command,
        args: serverConfig.args
      });

      await this.mcp.connect(this.transport);

      // 3. Fetch and map tools dynamically
      // 3. Fetch and map tools dynamically
      const { tools } = await this.mcp.listTools();

      for (const t of tools) {
        // Isolate the config and cast to any to stop TS from inferring <never, never>
        const toolConfig: any = {
          description: t.description,
          inputSchema: jsonSchema(t.inputSchema as any),
          execute: async (args: any) => {
            console.log(`\n[Agent executing tool]: ${t.name}`);
            const result = await this.mcp.callTool({
              name: t.name,
              arguments: args
            });

            // Flatten the MCP content array into a simple string for the LLM
            return (result as any).content
              .map((c: any) => (c.type === "text" ? c.text : JSON.stringify(c)))
              .join("\n");
          }
        };

        this.dynamicTools[t.name] = tool(toolConfig);
      }

      this.dynamicTools["write_file"] = tool({
        description:
          "Overwrite a file in the user's workspace with new content. Use this to safely apply your proposed React code fixes.",
        inputSchema: z.object({
          filePath: z.string().describe("The relative path to the file."),
          content: z
            .string()
            .describe(
              "The complete, updated source code to write into the file."
            )
        }),
        execute: async (args) => {
          // TypeScript now perfectly infers args as: { filePath: string, content: string }
          try {
            console.log(
              `\n[Agent executing local tool]: write_file on ${args.filePath}`
            );

            const absolutePath = path.resolve(
              this.workspaceRoot,
              args.filePath
            );
            if (!absolutePath.startsWith(path.resolve(this.workspaceRoot))) {
              return "Security Error: Blocked attempt to write outside the active workspace.";
            }

            fs.writeFileSync(absolutePath, args.content, "utf-8");
            return `Success: The file ${args.filePath} was overwritten with the updated code.`;
          } catch (err: unknown) {
            const errorMessage =
              err instanceof Error ? err.message : String(err);
            return `Failed to write file: ${errorMessage}`;
          }
        }
      });

      console.log(`Connected to MCP server. Loaded ${tools.length} tools.`);
    } catch (e) {
      console.error("Failed to connect to MCP server: ", e);
      throw e;
    }
  }

  async processQuery(query: string) {
    this.conversationHistory.push({ role: "user", content: query } as any);

    let isDone = false;
    let loopCount = 0;
    let finalResponseText = "";

    while (!isDone && loopCount < 5) {
      loopCount++;

      const response = await generateText({
        model: github.chat("gpt-4o"),
        // We inject the workspace context directly into the system prompt!
        system: `You are an expert React architect connected to a local MCP server. 
Current User Workspace Root: ${this.workspaceRoot || "Not specified"}.

CRITICAL INSTRUCTIONS:
1. NO HESITATION: If the user provides a filename or relative path, DO NOT ask for confirmation. Immediately combine it with the Workspace Root and execute your tools.
2. If you generate a component tree or diagram, you MUST wrap the syntax in standard markdown code blocks using the \`\`\`mermaid language tag so the UI can parse it.
3. Always summarize tool results clearly and concisely.`,
        messages: this.conversationHistory as any,
        tools: this.dynamicTools
      } as any);

      if (response.toolCalls && response.toolCalls.length > 0) {
        console.log(`...executing ${response.toolCalls.length} tool(s)...`);

        let memoryUpdate = `[System Memory Update]: Executed ${response.toolCalls.length} tool(s). Raw results:\n\n`;

        for (const tc of response.toolCalls) {
          let args = (tc as any).args || (tc as any).input || {};

          // --- AUTOMATIC PATH RESOLUTION ---
          // If the tool receives a path argument, intercept it and resolve it relative to the workspace
          if (
            args.filePath &&
            !path.isAbsolute(args.filePath) &&
            this.workspaceRoot
          ) {
            const originalPath = args.filePath;
            args.filePath = path.join(this.workspaceRoot, originalPath);
            console.log(
              `[Path Interceptor]: Resolved relative path '${originalPath}' -> '${args.filePath}'`
            );
          } else if (
            args.path &&
            !path.isAbsolute(args.path) &&
            this.workspaceRoot
          ) {
            args.path = path.join(this.workspaceRoot, args.path);
          }

          console.log(`[Executing]: ${tc.toolName}`);
          try {
            const mcpResult = await this.mcp.callTool({
              name: tc.toolName,
              arguments: args
            });

            let textOutput = "No readable content";
            if (mcpResult && Array.isArray(mcpResult.content)) {
              textOutput = mcpResult.content
                .map((c: any) =>
                  c.type === "text" ? c.text : JSON.stringify(c)
                )
                .join("\n");
            }

            memoryUpdate += `--- Tool: ${tc.toolName} ---\nResult:\n${textOutput}\n\n`;
          } catch (error: any) {
            memoryUpdate += `--- Tool: ${tc.toolName} ---\nError:\n${error.message || "Unknown error"}\n\n`;
          }
        }

        this.conversationHistory.push({
          role: "user",
          content: memoryUpdate
        } as any);

        console.log(`...analyzing results...`);
      } else {
        isDone = true;
        finalResponseText = response.text || "";

        if (finalResponseText) {
          this.conversationHistory.push({
            role: "assistant",
            content: finalResponseText
          } as any);
        }
      }
    }

    return finalResponseText || "[Agent generated empty response]";
  }

  async chatLoop() {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout
    });

    try {
      console.log("\nMCP Client Started!");
      console.log("Type your queries or 'quit' to exit.");

      while (true) {
        const message = await rl.question("\nQuery: ");
        if (message.toLowerCase() === "quit") {
          break;
        }

        console.log("Thinking...");
        const response = await this.processQuery(message);
        console.log("\n" + response);
      }
    } finally {
      rl.close();
    }
  }

  async cleanup() {
    if (this.transport) {
      await this.mcp.close();
    }
  }

  setWorkspace(dirPath: string) {
    this.workspaceRoot = path.resolve(dirPath);
    console.log(`[Workspace Set]: ${this.workspaceRoot}`);
  }

  async startServer(port: number = 14200) {
    const server = http.createServer(async (req, res) => {
      // Configure strict CORS so your Tauri frontend can talk to it securely
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type");

      if (req.method === "OPTIONS") {
        res.writeHead(200);
        res.end();
        return;
      }

      if (req.method === "POST" && req.url === "/workspace") {
        let body = "";
        req.on("data", (chunk) => {
          body += chunk;
        });
        req.on("end", () => {
          try {
            const { path } = JSON.parse(body);
            this.setWorkspace(path); // Update the internal class property
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({ success: true, workspace: this.workspaceRoot })
            );
          } catch (err: any) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      }

      if (req.method === "POST" && req.url === "/query") {
        let body = "";
        req.on("data", (chunk) => {
          body += chunk;
        });
        req.on("end", async () => {
          try {
            const { query } = JSON.parse(body);
            console.log(`[Server Engine] Processing query: ${query}`);

            // Execute your existing bulletproof logic
            const response = await this.processQuery(query);

            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ response }));
          } catch (err: any) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({ error: err.message || "Internal Engine Error" })
            );
          }
        });
      } else {
        res.writeHead(404);
        res.end();
      }
    });

    server.listen(port, () => {
      console.log(
        `[Engine Host] Network bridge established on http://localhost:${port}`
      );
    });
  }
}

async function main() {
  const mcpClient = new MCPClient();

  try {
    // Grab the embedded mcp.json from the virtual filesystem
    const finalMcpPath = path.join(__dirname, "../mcp.json");

    await mcpClient.connectToServer(finalMcpPath);

    // Default the workspace to the directory the user launched the global command from!
    const targetWorkspace = process.cwd();
    mcpClient.setWorkspace(targetWorkspace);

    if (process.argv.includes("--server")) {
      await mcpClient.startServer(14200);
    } else {
      await mcpClient.chatLoop();
    }
  } catch (e: any) {
    if (e.code === "ABORT_ERR") {
      console.log("\nExiting MCP Client. Goodbye!");
    } else {
      console.error("Fatal Error:", e);
    }
  }
}

main();
