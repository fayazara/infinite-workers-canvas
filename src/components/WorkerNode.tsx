import { memo, useState, useCallback, useRef, useEffect } from "react";
import { type NodeProps, type Node } from "@xyflow/react";
import { RotateCw, X, Code, Eye, Copy, Check } from "lucide-react";
import type { WorkerNodeData } from "../types";

type WorkerNode = Node<WorkerNodeData, "worker">;

const STATE_LABELS: Record<string, string> = {
  idle: "IDLE",
  pending: "AWAITING",
  generating: "GENERATING",
  building: "BUILDING",
  running: "LIVE",
  error: "ERROR",
};

function WorkerNodeComponent({ id, data }: NodeProps<WorkerNode>) {
  const [promptValue, setPromptValue] = useState("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [showCode, setShowCode] = useState(false);
  const [copied, setCopied] = useState(false);
  const iframeRef = useRef<HTMLIFrameElement>(null);

  useEffect(() => {
    if (data.state === "pending" && textareaRef.current) {
      setTimeout(() => textareaRef.current?.focus(), 100);
    }
  }, [data.state]);

  const handleSubmit = useCallback(() => {
    if (!promptValue.trim()) return;
    window.dispatchEvent(
      new CustomEvent("worker-node:submit", {
        detail: { nodeId: id, prompt: promptValue.trim() },
      })
    );
  }, [id, promptValue]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        handleSubmit();
      }
    },
    [handleSubmit]
  );

  const handleDelete = useCallback(() => {
    window.dispatchEvent(
      new CustomEvent("worker-node:delete", { detail: { nodeId: id } })
    );
  }, [id]);

  const handleRerun = useCallback(() => {
    window.dispatchEvent(
      new CustomEvent("worker-node:rerun", { detail: { nodeId: id } })
    );
  }, [id]);

  const handleCopyCode = useCallback(() => {
    if (data.code) {
      navigator.clipboard.writeText(data.code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }
  }, [data.code]);

  const isHtml =
    data.responseHeaders?.["content-type"]?.includes("text/html") ||
    data.responseBody?.trim().startsWith("<!") ||
    data.responseBody?.trim().startsWith("<html");

  const stateClass = data.state;
  const hasOutput = data.state === "running" || data.state === "error";

  return (
    <div className="worker-node" data-state={stateClass}>
      {/* Header */}
      <div className="worker-node__header">
        <div className="worker-node__status-dot" />
        <span className="worker-node__title">
          {data.prompt
            ? data.prompt.slice(0, 40) + (data.prompt.length > 40 ? "..." : "")
            : `worker_${id.slice(0, 6)}`}
        </span>
        <span className={`worker-node__badge worker-node__badge--${stateClass}`}>
          {STATE_LABELS[stateClass] ?? stateClass}
        </span>
        <div className="worker-node__actions">
          {/* Code/Preview toggle */}
          {hasOutput && data.code && (
            <>
              <button
                className={`worker-node__action-btn ${showCode ? "worker-node__action-btn--active" : ""}`}
                onClick={() => setShowCode(!showCode)}
                title={showCode ? "Show preview" : "Show code"}
              >
                {showCode ? <Eye size={12} /> : <Code size={12} />}
              </button>
              {showCode && (
                <button
                  className="worker-node__action-btn"
                  onClick={handleCopyCode}
                  title="Copy code"
                >
                  {copied ? <Check size={12} /> : <Copy size={12} />}
                </button>
              )}
            </>
          )}
          {(data.state === "running" || data.state === "error") && (
            <button className="worker-node__action-btn" onClick={handleRerun} title="Re-run">
              <RotateCw size={12} />
            </button>
          )}
          <button className="worker-node__action-btn worker-node__action-btn--danger" onClick={handleDelete} title="Delete">
            <X size={12} />
          </button>
        </div>
      </div>

      {/* ── Pending ─────────────────────────── */}
      {data.state === "pending" && (
        <div className="worker-node__body--padded">
          <textarea
            ref={textareaRef}
            className="prompt-input nodrag nowheel"
            placeholder="Describe what this worker should do..."
            value={promptValue}
            onChange={(e) => setPromptValue(e.target.value)}
            onKeyDown={handleKeyDown}
          />
          <button
            className="prompt-submit"
            onClick={handleSubmit}
            disabled={!promptValue.trim()}
          >
            Generate & Run
          </button>
          <div className="prompt-hint">Cmd+Enter to submit</div>
        </div>
      )}

      {/* ── Generating ──────────────────────── */}
      {data.state === "generating" && (
        <>
          <div className="worker-node__body--padded">
            <div className="generating-indicator">
              <div className="spinner" />
              <span>generating worker code...</span>
            </div>
          </div>
          {data.code && (
            <div className="worker-node__code-stream">
              <pre className="code-streaming">{data.code}</pre>
            </div>
          )}
        </>
      )}

      {/* ── Building ────────────────────────── */}
      {data.state === "building" && (
        <div className="worker-node__body--padded">
          <div className="generating-indicator">
            <div className="spinner" />
            <span>bundling & executing...</span>
          </div>
        </div>
      )}

      {/* ── Running ─────────────────────────── */}
      {data.state === "running" && (
        <>
          {/* Code view */}
          {showCode && data.code && (
            <div className="worker-node__code-panel">
              <pre>{data.code}</pre>
            </div>
          )}

          {/* Preview — iframe or text */}
          {!showCode && (
            <>
              {isHtml && data.responseBody && (
                <iframe
                  ref={iframeRef}
                  srcDoc={data.responseBody}
                  sandbox="allow-scripts"
                  className="worker-node__iframe nodrag nowheel"
                  title={`Worker ${id}`}
                />
              )}

              {!isHtml && data.responseBody && (
                <div className="worker-node__text-response">
                  <pre>{tryFormatJson(data.responseBody)}</pre>
                </div>
              )}
            </>
          )}

          {/* Timing */}
          {data.timing && (
            <div className="timing-bar">
              <div className="timing-item">
                <span className="timing-item__label">Build</span>
                <span className="timing-item__value">{data.timing.buildTime}ms</span>
              </div>
              <div className="timing-item">
                <span className="timing-item__label">Load</span>
                <span className="timing-item__value">{data.timing.loadTime}ms</span>
              </div>
              <div className="timing-item">
                <span className="timing-item__label">Run</span>
                <span className="timing-item__value">{data.timing.runTime}ms</span>
              </div>
              <div className="timing-item">
                <span className="timing-item__label">Total</span>
                <span className="timing-item__value">{data.timing.totalTime}ms</span>
              </div>
            </div>
          )}

          {/* Logs */}
          {data.logs.length > 0 && (
            <div className="logs-panel">
              <div className="logs-panel__header">CONSOLE ({data.logs.length})</div>
              <div className="logs-panel__entries">
                {data.logs.map((log, i) => (
                  <div
                    key={i}
                    className={`log-entry ${log.level === "error" ? "log-entry--error" : log.level === "warn" ? "log-entry--warn" : ""}`}
                  >
                    <span className="log-entry__level">
                      {log.level === "error" ? "ERR" : log.level === "warn" ? "WRN" : "LOG"}
                    </span>
                    <span>{log.message}</span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      )}

      {/* ── Error ───────────────────────────── */}
      {data.state === "error" && (
        <>
          {showCode && data.code && (
            <div className="worker-node__code-panel">
              <pre>{data.code}</pre>
            </div>
          )}
          {!showCode && data.error && (
            <div className="error-display">
              <div className="error-display__text">{data.error}</div>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function tryFormatJson(str: string): string {
  try {
    return JSON.stringify(JSON.parse(str), null, 2);
  } catch {
    return str;
  }
}

export default memo(WorkerNodeComponent);
