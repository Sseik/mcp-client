import { useState, useEffect } from "react";
import { Command } from "@tauri-apps/plugin-shell";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import "./App.css";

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
      <h2>React AST Explorer</h2>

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
              <ReactMarkdown remarkPlugins={[remarkGfm]}>{line}</ReactMarkdown>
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
