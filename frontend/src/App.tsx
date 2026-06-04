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
  const [output, setOutput] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [isThinking, setIsThinking] = useState(false);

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
        body: JSON.stringify({ query: userMessage })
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
        <button
          onClick={handleSelectWorkspace}
          style={{
            padding: "8px 16px",
            backgroundColor: "#4caf50",
            color: "white",
            border: "none",
            borderRadius: "4px",
            cursor: "pointer",
            fontWeight: "bold"
          }}
        >
          📁 Select Workspace
        </button>
      </div>

      {/* The "Terminal" Output Window */}
      <div
        style={{
          flexGrow: 1,
          backgroundColor: "#1e1e1e",
          color: "#e0e0e0",
          overflowY: "auto",
          padding: "15px",
          marginBottom: "15px",
          borderRadius: "8px",
          boxShadow: "inset 0 0 10px rgba(0,0,0,0.5)"
        }}
      >
        {output.map((line, i) => {
          // Check if this is a system log or user input (which we want to keep plain)
          const isSystemOrUser =
            line.trim().startsWith("[") || line.trim().startsWith(">");

          if (isSystemOrUser) {
            return (
              <div
                key={i}
                style={{
                  whiteSpace: "pre-wrap",
                  marginBottom: "4px",
                  color: "#888",
                  fontFamily: "monospace"
                }}
              >
                {line}
              </div>
            );
          }

          // Otherwise, it's an LLM response! Render it as rich Markdown.
          return (
            <div
              key={i}
              style={{
                marginBottom: "15px",
                backgroundColor: "#2a2a2a",
                padding: "15px",
                borderRadius: "6px",
                fontFamily: "sans-serif" // LLM responses look better in sans-serif
              }}
            >
              <ReactMarkdown
                remarkPlugins={[remarkGfm]}
                components={{
                  code(props) {
                    const { children, className, node, ...rest } = props;
                    const match = /language-(\w+)/.exec(className || "");

                    // If the LLM tagged it as ```mermaid, render the graph!
                    if (match && match[1] === "mermaid") {
                      return (
                        <MermaidGraph
                          chart={String(children).replace(/\n$/, "")}
                        />
                      );
                    }

                    // Otherwise, render a normal code snippet
                    return (
                      <code
                        {...rest}
                        className={className}
                        style={{
                          backgroundColor: "#111",
                          padding: "2px 4px",
                          borderRadius: "4px"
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
          );
        })}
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
