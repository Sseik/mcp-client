import { generateText, tool, jsonSchema } from "ai";
import { createOpenAI } from "@ai-sdk/openai";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import readline from "readline/promises";
import * as fs from "fs";
import * as path from "path";
import dotenv from "dotenv";

dotenv.config();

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
If a tool requires a file path and the user provides a relative path, you MUST append it to the workspace root or pass it exactly as the user wrote it if you suspect the client handles resolution. Always summarize tool results clearly.`,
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
}

async function main() {
  const mcpClient = new MCPClient();

  try {
    // Hardcoded to look for mcp.json in the same directory
    await mcpClient.connectToServer("mcp.json");
    await mcpClient.chatLoop();
  } catch (e) {
    console.error("Fatal Error:", e);
  } finally {
    await mcpClient.cleanup();
    process.exit(0);
  }
}

main();
