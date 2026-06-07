import { useState, useEffect, useRef } from "react";
import { Command } from "@tauri-apps/plugin-shell";
import { open } from "@tauri-apps/plugin-dialog";
import mermaid from "mermaid";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import "./App.css";

const MermaidGraph = ({ chart }: { chart: string }) => {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // Force dark mode so it matches your awesome UI
    mermaid.initialize({ startOnLoad: false, theme: "dark" });

    if (ref.current && chart) {
      // Generate a random ID so multiple graphs don't conflict
      const id = `mermaid-${Math.random().toString(36).substr(2, 9)}`;
      mermaid
        .render(id, chart)
        .then(({ svg }) => {
          if (ref.current) ref.current.innerHTML = svg;
        })
        .catch((err) => {
          console.error("Mermaid syntax error:", err);
        });
    }
  }, [chart]);

  return (
    <div
      ref={ref}
      style={{ display: "flex", justifyContent: "center", margin: "20px 0" }}
    />
  );
};

function App() {
  const [selectedModel, setSelectedModel] = useState("gpt-4o-mini");
  const [godMode, setGodMode] = useState(true); // Toggles write_file permission
  const [output, setOutput] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [isThinking, setIsThinking] = useState(false);
  const messagesEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [output]);

  useEffect(() => {
    let isAlive = true;
    let activeChild: any = null;

    const startEngine = async () => {
      try {
        // Pass the '--server' argument to completely bypass non-TTY stream buffering
        const command = Command.sidecar("binaries/mcp-engine", ["--server"]);

        command.on("close", (data) => {
          if (!isAlive) return;
          setOutput((prev) => [
            ...prev,
            `[System]: Engine process terminated (code: ${data.code})`
          ]);
        });

        command.on("error", (error) => {
          if (!isAlive) return;
          setOutput((prev) => [...prev, `[System Error]: ${error}`]);
        });

        // We can still listen to stdout to see initialization logs in real-time!
        command.stdout.on("data", (line) => {
          if (!isAlive) return;
          setOutput((prev) => [...prev, line]);
        });

        command.stderr.on("data", (line) => {
          if (!isAlive) return;
          setOutput((prev) => [...prev, `[Engine Log]: ${line}`]);
        });

        const child = await command.spawn();

        // If React unmounted this hook while the promise was resolving, kill the orphan immediately
        if (!isAlive) {
          child.kill();
          return;
        }

        activeChild = child;
      } catch (e) {
        if (!isAlive) return;
        setOutput((prev) => [...prev, `[Initialization Failure]: ${e}`]);
      }
    };

    startEngine();

    // Strict clean-up handler: eliminates duplicate background processes permanently
    return () => {
      isAlive = false;
      if (activeChild) {
        activeChild.kill();
      }
    };
  }, []);

  const handleSelectWorkspace = async () => {
    try {
      // Open the native OS folder picker
      const selectedPath = await open({
        directory: true,
        multiple: false,
        title: "Select React Project Workspace"
      });

      if (selectedPath && typeof selectedPath === "string") {
        // Tell the background engine to update its root path
        await fetch("http://localhost:14200/workspace", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ path: selectedPath })
        });

        setOutput((prev) => [
          ...prev,
          `[System]: Workspace firmly set to ${selectedPath}`
        ]);
      }
    } catch (err) {
      setOutput((prev) => [
        ...prev,
        `[System Error]: Failed to set workspace.`
      ]);
    }
  };

const handleSend = async () => {
  if (!query.trim() || isThinking) return;

  const userMessage = query;
  setQuery("");
  setIsThinking(true);
  setOutput((prev) => [...prev, `\n> ${userMessage}`]);

  try {
    // Fire a clean network request directly into the sidecar
    const response = await fetch("http://localhost:14200/query", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // INJECT THE UI SETTINGS HERE
      body: JSON.stringify({
        query: userMessage,
        model: selectedModel,
        godMode: godMode
      })
    });

    const data = await response.json();

    if (data.response) {
      setOutput((prev) => [...prev, data.response]);
    } else if (data.error) {
      setOutput((prev) => [...prev, `[Engine Exception]: ${data.error}`]);
    }
  } catch (err) {
    setOutput((prev) => [
      ...prev,
      `[Communication Link Failure]: Could not connect to sidecar server.`
    ]);
  } finally {
    setIsThinking(false);
  }
};

  return (
    <div
      style={{
        padding: "20px",
        fontFamily: "monospace",
        display: "flex",
        flexDirection: "column",
        height: "100vh",
        boxSizing: "border-box",
        backgroundColor: "#121212",
        color: "#e0e0e0"
      }}
    >
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          marginBottom: "15px"
        }}
      >
        <h2 style={{ margin: 0 }}>React AST Explorer</h2>
        <div className="settings-bar">
          <button onClick={handleSelectWorkspace}>📁 Select Workspace</button>

          <select
            className="model-select"
            value={selectedModel}
            onChange={(e) => setSelectedModel(e.target.value)}
          >
            <optgroup label="OpenAI">
              <option value="gpt-4o-mini">GPT-4o Mini (Fast & Safe)</option>
              <option value="gpt-4o">GPT-4o (Max Power)</option>
            </optgroup>
            <optgroup label="Anthropic">
              <option value="claude-3-haiku-20240307">Claude 3 Haiku</option>
              <option value="claude-3-5-sonnet-20240620">
                Claude 3.5 Sonnet
              </option>
            </optgroup>
          </select>

          {/* The Tool Toggle (God Mode) */}
          <label className="god-mode-label">
            <input
              className="god-mode-checkbox"
              type="checkbox"
              checked={godMode}
              onChange={(e) => setGodMode(e.target.checked)}
            />
            Enable Write Tools
          </label>
        </div>
      </div>

      {/* The "Terminal" Output Window */}
      <div
        style={{
          flexGrow: 1,
          backgroundColor: "#121212",
          overflowY: "auto",
          padding: "15px",
          marginBottom: "15px",
          borderRadius: "8px",
          display: "flex",
          flexDirection: "column",
          gap: "10px"
        }}
      >
        {output.map((line, i) => {
          const isUser = line.trim().startsWith(">");
          const isSystem = line.trim().startsWith("[");

          // 1. System Logs (Centered, small, gray)
          if (isSystem) {
            return (
              <div
                key={i}
                style={{
                  textAlign: "center",
                  fontSize: "12px",
                  color: "#666",
                  fontFamily: "monospace",
                  margin: "4px 0"
                }}
              >
                {line}
              </div>
            );
          }

          // 2. User Messages (Right-aligned, blue bubble)
          if (isUser) {
            return (
              <div
                key={i}
                style={{ display: "flex", justifyContent: "flex-end" }}
              >
                <div
                  style={{
                    backgroundColor: "#007bff",
                    color: "white",
                    padding: "12px 16px",
                    borderRadius: "16px 16px 0 16px",
                    maxWidth: "75%",
                    fontSize: "15px",
                    boxShadow: "0 2px 5px rgba(0,0,0,0.2)"
                  }}
                >
                  {line.substring(1).trim()}
                </div>
              </div>
            );
          }

          // 3. AI Responses (Left-aligned, dark bubble, rich markdown)
          return (
            <div
              key={i}
              style={{ display: "flex", justifyContent: "flex-start" }}
            >
              <div
                style={{
                  backgroundColor: "#1e1e1e",
                  color: "#e0e0e0",
                  padding: "15px",
                  borderRadius: "16px 16px 16px 0",
                  maxWidth: "85%",
                  boxShadow: "0 2px 5px rgba(0,0,0,0.2)",
                  border: "1px solid #333"
                }}
              >
                <ReactMarkdown
                  remarkPlugins={[remarkGfm]}
                  components={{
                    code(props) {
                      const { children, className, node, ...rest } = props;
                      const match = /language-(\w+)/.exec(className || "");
                      if (match && match[1] === "mermaid") {
                        return (
                          <MermaidGraph
                            chart={String(children).replace(/\n$/, "")}
                          />
                        );
                      }
                      return (
                        <code
                          {...rest}
                          className={className}
                          style={{
                            backgroundColor: "#000",
                            padding: "3px 6px",
                            borderRadius: "4px",
                            color: "#ff9d00",
                            fontFamily: "monospace"
                          }}
                        >
                          {children}
                        </code>
                      );
                    }
                  }}
                >
                  {line}
                </ReactMarkdown>
              </div>
            </div>
          );
        })}
        {/* Invisible div to anchor the auto-scroll */}
        <div ref={messagesEndRef} />
      </div>

      <div style={{ display: "flex", gap: "10px" }}>
        <input
          value={query}
          disabled={isThinking}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && handleSend()}
          style={{
            flexGrow: 1,
            padding: "12px",
            fontSize: "16px",
            borderRadius: "4px",
            border: "1px solid #333",
            backgroundColor: "#2d2d2d",
            color: "#fff"
          }}
          placeholder={
            isThinking
              ? "Thinking..."
              : "Ask the AI about your React components..."
          }
        />
        <button
          onClick={handleSend}
          disabled={isThinking}
          style={{
            padding: "12px 24px",
            fontSize: "16px",
            cursor: "pointer",
            borderRadius: "4px",
            backgroundColor: isThinking ? "#555" : "#007bff",
            color: "white",
            border: "none"
          }}
        >
          {isThinking ? "Processing..." : "Send"}
        </button>
      </div>
    </div>
  );
}

export default App;
