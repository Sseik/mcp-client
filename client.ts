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

let GITHUB_TOKEN = process.env.GITHUB_TOKEN;
if (!GITHUB_TOKEN) {
  throw new Error("GITHUB_TOKEN is not set in .env file");
}

let github = createOpenAI({
  baseURL: "https://models.inference.ai.azure.com",
  apiKey: GITHUB_TOKEN
});

class MCPClient {
  private mcp: Client;
  private transport: StdioClientTransport | null = null;
  private dynamicTools: Record<string, any> = {};

  // CHANGED: Use any[] so it can cleanly accept the SDK's native ToolMessages
  private conversationHistory: any[] = [];
  private workspaceRoot: string = "";

  constructor() {
    this.mcp = new Client(
      { name: "react-ast-client-cli", version: "1.0.0" },
      { capabilities: {} }
    );
  }

  async connectToServer(configPath: string) {
    try {
      const configRaw = fs.readFileSync(path.resolve(configPath), "utf-8");
      const config = JSON.parse(configRaw);
      const serverConfig = config.mcpServers["react-ast"];

      if (!serverConfig) {
        throw new Error("Could not find 'react-ast' configuration in mcp.json");
      }

      const getAstServerCommand = () => {
        // Режим розробки (якщо сервер запущено через ts-node)
        if (!process.pkg) {
          return {
            cmd: "node",
            args: [path.join(__dirname, "../../react-ast-mcp/dist/index.js")]
          };
        }

        // Production режим (спрацьовує всередині бінарника)
        const platform = process.platform;
        const exeDir = path.dirname(process.execPath);

        // Tauri розміщує ресурси по-різному на Mac та Windows/Linux
        const resourceDir =
          platform === "darwin"
            ? path.join(exeDir, "../Resources/ast-server")
            : path.join(exeDir, "resources/ast-server");

        if (!fs.existsSync(resourceDir)) {
          throw new Error(
            `AST Server resource directory not found at: ${resourceDir}`
          );
        }

        // Динамічний пошук потрібного бінарника
        const files = fs.readdirSync(resourceDir);
        const binaryName = files.find((f) => {
          if (platform === "win32") return f.includes("win");
          if (platform === "darwin")
            return process.arch === "arm64"
              ? f.includes("macos-arm64")
              : f.includes("macos-x64");
          if (platform === "linux") return f.includes("linux");
          return false;
        });

        if (!binaryName)
          throw new Error(
            "Could not find suitable AST Server binary for this OS."
          );

        const fullPath = path.join(resourceDir, binaryName);

        // Надаємо права на виконання для Mac/Linux
        if (platform !== "win32") fs.chmodSync(fullPath, 0o755);

        return { cmd: fullPath, args: [] };
      };

      const serverInfo = getAstServerCommand();
      this.transport = new StdioClientTransport({
        command: serverInfo.cmd,
        args: serverInfo.args
      });

      await this.mcp.connect(this.transport);
      const { tools } = await this.mcp.listTools();

      // --- REMOTE MCP TOOLS ---
      for (const t of tools) {
        const toolConfig: any = {
          description: t.description,
          inputSchema: jsonSchema(t.inputSchema as any),
          execute: async (args: any) => {
            console.log(`\n[Agent executing remote tool]: ${t.name}`);

            if (
              args.filePath &&
              !path.isAbsolute(args.filePath) &&
              this.workspaceRoot
            ) {
              args.filePath = path.join(this.workspaceRoot, args.filePath);
            } else if (
              args.path &&
              !path.isAbsolute(args.path) &&
              this.workspaceRoot
            ) {
              args.path = path.join(this.workspaceRoot, args.path);
            }

            const result = await this.mcp.callTool({
              name: t.name,
              arguments: args
            });

            return (result as any).content
              .map((c: any) => (c.type === "text" ? c.text : JSON.stringify(c)))
              .join("\n");
          }
        };
        this.dynamicTools[t.name] = tool(toolConfig);
      }

      // --- LOCAL TOOL: READ FILE ---
      this.dynamicTools["read_file"] = tool({
        description:
          "Read the exact, raw text contents of a file. ALWAYS use this before using write_file.",
        inputSchema: z.object({
          filePath: z
            .string()
            .describe("The relative path of the file to read.")
        }),
        execute: async ({ filePath }) => {
          try {
            console.log(
              `\n[Agent executing local tool]: read_file on ${filePath}`
            );
            const absolutePath = path.resolve(this.workspaceRoot, filePath);

            if (!absolutePath.startsWith(path.resolve(this.workspaceRoot))) {
              return {
                error:
                  "Security Error: Blocked attempt to read outside the active workspace."
              };
            }
            if (!fs.existsSync(absolutePath)) {
              return { error: `File '${filePath}' does not exist.` };
            }
            return fs.readFileSync(absolutePath, "utf-8");
          } catch (err: unknown) {
            return {
              error: `Failed to read file: ${err instanceof Error ? err.message : String(err)}`
            };
          }
        }
      });

      // --- LOCAL TOOL: WRITE FILE ---
      this.dynamicTools["write_file"] = tool({
        description:
          "Write or overwrite a file with new content inside the workspace.",
        inputSchema: z.object({
          filePath: z
            .string()
            .describe("The relative path of the file to write to."),
          content: z
            .string()
            .describe("The full content to write into the file.")
        }),
        execute: async ({ filePath, content }) => {
          try {
            console.log(
              `\n[Agent executing local tool]: write_file on ${filePath}`
            );
            const absolutePath = path.resolve(this.workspaceRoot, filePath);

            if (!absolutePath.startsWith(path.resolve(this.workspaceRoot))) {
              return "Security Error: Blocked attempt to write outside the active workspace.";
            }

            fs.writeFileSync(absolutePath, content, "utf-8");
            return `Successfully wrote ${content.length} characters to ${filePath}.`;
          } catch (err: unknown) {
            return `Failed to write file: ${err instanceof Error ? err.message : String(err)}`;
          }
        }
      });

      // --- LOCAL TOOL: LIST DIRECTORY ---
      this.dynamicTools["list_directory"] = tool({
        description:
          "List the files and folders inside a directory. Use this to explore the project structure.",
        inputSchema: z.object({
          dirPath: z
            .string()
            .describe(
              "The path to the directory. ALWAYS pass '.' to list the root workspace directory."
            )
        }),
        execute: async ({ dirPath }) => {
          try {
            console.log(
              `\n[Agent executing local tool]: list_directory on ${dirPath}`
            );
            const absolutePath = path.resolve(this.workspaceRoot, dirPath);

            if (!absolutePath.startsWith(path.resolve(this.workspaceRoot))) {
              return {
                error:
                  "Security Error: Blocked attempt to read outside the active workspace."
              };
            }
            if (!fs.existsSync(absolutePath)) {
              return { error: `Directory '${dirPath}' does not exist.` };
            }

            const items = fs.readdirSync(absolutePath, { withFileTypes: true });
            const filtered = items.filter(
              (item) =>
                !["node_modules", ".git", "dist", "build", ".next"].includes(
                  item.name
                )
            );

            const contents = filtered.map(
              (item) => `${item.isDirectory() ? "📁" : "📄"} ${item.name}`
            );

            return {
              directory: dirPath,
              files: contents.length > 0 ? contents : ["(Empty directory)"]
            };
          } catch (err: unknown) {
            return {
              error: `Runtime error: ${err instanceof Error ? err.message : String(err)}`
            };
          }
        }
      });

      console.log(
        `Connected to MCP server. Loaded ${Object.keys(this.dynamicTools).length} tools.`
      );
    } catch (e) {
      console.error("Failed to connect to MCP server: ", e);
      throw e;
    }
  }

  async processQuery(
    query: string,
    selectedModel: string = "gpt-4o-mini",
    godMode: boolean = true
  ) {
    this.conversationHistory.push({ role: "user", content: query });

    let isDone = false;
    let loopCount = 0;
    let finalResponseText = "";

    const activeTools = { ...this.dynamicTools };
    if (!godMode) {
      delete activeTools["write_file"];
      console.log("[System]: God Mode disabled. Agent is in Read-Only mode.");
    }

    while (!isDone && loopCount < 5) {
      loopCount++;

      const response = await generateText({
        model: github.chat(selectedModel),
        system: `You are an expert React architect connected to a local MCP server. 
Current User Workspace Root: ${this.workspaceRoot || "Not specified"}.

CRITICAL INSTRUCTIONS:
1. NO HESITATION ON PATHS: If the user provides a filename, immediately combine it with the Workspace Root to locate the file.
2. STRICT SEQUENCING (READ BEFORE WRITE): You must NEVER execute 'write_file' in the same step as an analysis or read tool. You must ALWAYS use 'read_file' or analyze the file first, wait for the results, and ONLY THEN use 'write_file' in a subsequent step.
3. PRESERVE UNRELATED CODE: When using 'write_file', you must output the ENTIRE file contents, strictly preserving all unrelated imports, components, and logic exactly as they were. Do not hallucinate missing components.
4. If you generate a component tree or diagram, you MUST wrap the syntax in standard markdown code blocks using the \`\`\`mermaid language tag.
5. ANTI-LOOP DIRECTIVE: When you execute a tool and receive a successful response, summarize it and STOP. NEVER call the same tool twice in a row.`,
        messages: this.conversationHistory,
        tools: activeTools
      });

      // MAGIC FIX: Push the SDK's natively generated Assistant and Tool messages directly back into history.
      // This includes the results of the tool executions perfectly mapped to their Tool IDs.
      if (response.response.messages && response.response.messages.length > 0) {
        this.conversationHistory.push(...response.response.messages);
      }

      if (response.toolCalls && response.toolCalls.length > 0) {
        console.log(`...executed ${response.toolCalls.length} tool(s)...`);
        // We DO NOT manually execute the tools here anymore! The SDK already did it for us.
        // We just loop around so the LLM can read the newly appended tool results.
      } else {
        isDone = true;
        finalResponseText = response.text || "";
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
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type");

      if (req.method === "GET" && req.url === "/status") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ hasToken: !!GITHUB_TOKEN }));
        return;
      }

      if (req.method === "POST" && req.url === "/config") {
        let body = "";
        req.on("data", (chunk) => (body += chunk));
        req.on("end", () => {
          const { token } = JSON.parse(body);
          GITHUB_TOKEN = token;
          github = createOpenAI({
            baseURL: "https://models.inference.ai.azure.com",
            apiKey: GITHUB_TOKEN || ""
          });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ success: true }));
        });
        return;
      }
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
            this.setWorkspace(path);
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
            const {
              query,
              model = "gpt-4o-mini",
              godMode = true
            } = JSON.parse(body);

            console.log(
              `[Server Engine] Processing query: ${query} (Model: ${model}, GodMode: ${godMode})`
            );

            const response = await this.processQuery(query, model, godMode);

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
    const finalMcpPath = path.join(__dirname, "../mcp.json");
    await mcpClient.connectToServer(finalMcpPath);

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
