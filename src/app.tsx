import { useCallback, useEffect, useRef, useState } from "react";
import {
  ReactFlow,
  Background,
  Controls,
  useNodesState,
  BackgroundVariant,
  type Node,
  type ReactFlowInstance,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { Plus, Trash2, ChevronDown } from "lucide-react";

import WorkerNodeComponent from "./components/WorkerNode";
import type { WorkerNodeData, RunResult } from "./types";

// ── Available models ─────────────────────────────

const MODELS: { id: string; label: string; group: string }[] = [
  { id: "anthropic/claude-sonnet-4-6", label: "Claude Sonnet 4", group: "AI Gateway" },
  { id: "anthropic/claude-opus-4-6", label: "Claude Opus 4", group: "AI Gateway" },
  { id: "openai/gpt-5.4-nano", label: "GPT-5.4 Nano", group: "AI Gateway" },
  { id: "openai/gpt-5.4-mini", label: "GPT-5.4 Mini", group: "AI Gateway" },
  { id: "@cf/moonshotai/kimi-k2.5", label: "Kimi K2.5", group: "Workers AI" },
  { id: "@cf/zai-org/glm-4.7-flash", label: "GLM 4.7 Flash", group: "Workers AI" },
  { id: "@cf/nvidia/nemotron-3-120b-a12b", label: "Nemotron 120B", group: "Workers AI" },
  { id: "@cf/meta/llama-3.1-8b-instruct", label: "Llama 3.1 8B", group: "Workers AI" },
];

// ── Node types registry ──────────────────────────

const nodeTypes = {
  worker: WorkerNodeComponent,
};

// ── Default data for new nodes ───────────────────

function createDefaultNodeData(): WorkerNodeData {
  return {
    state: "pending",
    prompt: "",
    code: "",
    responseBody: "",
    responseHeaders: {},
    responseStatus: 0,
    error: null,
    logs: [],
    timing: null,
  };
}

// ── Helpers ──────────────────────────────────────

let nodeCounter = 0;
function nextNodeId(): string {
  return `w${++nodeCounter}_${Date.now().toString(36)}`;
}

// ── SSE stream reader ────────────────────────────

async function readGenerateStream(
  response: Response,
  onChunk: (text: string) => void
): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("No response body");

  const decoder = new TextDecoder();
  let fullCode = "";
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });

    const lines = buffer.split("\n");
    buffer = lines.pop() || "";

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data: ")) continue;

      const jsonStr = trimmed.slice(6);
      if (jsonStr === "[DONE]") continue;

      try {
        const parsed = JSON.parse(jsonStr);

        if (parsed.choices?.[0]?.delta) {
          const token = parsed.choices[0].delta.content ?? "";
          if (token) {
            fullCode += token;
            onChunk(fullCode);
          }
        } else if (parsed.response != null) {
          fullCode += parsed.response;
          onChunk(fullCode);
        }
      } catch {
        // Partial JSON across chunks
      }
    }
  }

  return fullCode;
}

// ── Main App ─────────────────────────────────────

export default function App() {
  const [nodes, setNodes, onNodesChange] = useNodesState<Node<WorkerNodeData>>([]);
  const reactFlowInstance = useRef<ReactFlowInstance<Node<WorkerNodeData>> | null>(null);
  const [selectedModel, setSelectedModel] = useState(MODELS[0].id);
  const activeProcesses = useRef(new Set<string>());

  // ── Add a new node ──────────────────────────────

  const addNode = useCallback(
    (position?: { x: number; y: number }) => {
      const id = nextNodeId();

      let pos = position;
      if (!pos) {
        const instance = reactFlowInstance.current;
        if (instance) {
          const viewport = instance.getViewport();
          const centerX = (window.innerWidth / 2 - viewport.x) / viewport.zoom;
          const centerY = (window.innerHeight / 2 - viewport.y) / viewport.zoom;
          const offset = nodes.length * 30;
          pos = { x: centerX - 170 + offset, y: centerY - 100 + offset };
        } else {
          pos = { x: 200, y: 200 };
        }
      }

      const newNode: Node<WorkerNodeData> = {
        id,
        type: "worker",
        position: pos,
        data: createDefaultNodeData(),
        dragHandle: ".worker-node__header",
      };

      setNodes((nds) => [...nds, newNode]);
      return id;
    },
    [nodes.length, setNodes]
  );

  // ── Delete a node ───────────────────────────────

  const deleteNode = useCallback(
    (nodeId: string) => {
      setNodes((nds) => nds.filter((n) => n.id !== nodeId));
    },
    [setNodes]
  );

  // ── Update node data ────────────────────────────

  const updateNodeData = useCallback(
    (nodeId: string, update: Partial<WorkerNodeData>) => {
      setNodes((nds) =>
        nds.map((node) =>
          node.id === nodeId
            ? { ...node, data: { ...node.data, ...update } }
            : node
        )
      );
    },
    [setNodes]
  );

  // ── Generate + Run pipeline ─────────────────────

  const runPipeline = useCallback(
    async (nodeId: string, prompt: string) => {
      if (activeProcesses.current.has(nodeId)) return;
      activeProcesses.current.add(nodeId);

      try {
        updateNodeData(nodeId, {
          state: "generating",
          prompt,
          code: "",
          responseBody: "",
          error: null,
          logs: [],
          timing: null,
        });

        const genRes = await fetch("/api/generate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ prompt, model: selectedModel }),
        });

        if (!genRes.ok) {
          const err = await genRes.json() as { error?: string };
          throw new Error(err.error || "Generation failed");
        }

        const code = await readGenerateStream(genRes, (partial) => {
          updateNodeData(nodeId, { code: partial });
        });

        if (!code.trim()) {
          throw new Error("AI returned empty code");
        }

        updateNodeData(nodeId, { state: "building", code });

        const runRes = await fetch("/api/run", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code, nodeId }),
        });

        if (!runRes.ok) {
          const err = await runRes.json() as { error?: string };
          throw new Error(err.error || "Run failed");
        }

        const result = (await runRes.json()) as RunResult;

        if (result.workerError) {
          updateNodeData(nodeId, {
            state: "error",
            error: result.workerError.message,
            logs: result.logs as WorkerNodeData["logs"],
            timing: result.timing,
          });
        } else {
          updateNodeData(nodeId, {
            state: "running",
            responseBody: result.response.body,
            responseHeaders: result.response.headers,
            responseStatus: result.response.status,
            logs: result.logs as WorkerNodeData["logs"],
            timing: result.timing,
          });
        }
      } catch (error) {
        updateNodeData(nodeId, {
          state: "error",
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        activeProcesses.current.delete(nodeId);
      }
    },
    [updateNodeData, selectedModel]
  );

  // ── Re-run a node with existing code ────────────

  const rerunNode = useCallback(
    async (nodeId: string) => {
      const node = nodes.find((n) => n.id === nodeId) as
        | Node<WorkerNodeData>
        | undefined;
      if (!node || !node.data.code) return;
      if (activeProcesses.current.has(nodeId)) return;
      activeProcesses.current.add(nodeId);

      try {
        updateNodeData(nodeId, {
          state: "building",
          error: null,
          logs: [],
          timing: null,
        });

        const runRes = await fetch("/api/run", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code: node.data.code, nodeId }),
        });

        if (!runRes.ok) {
          const err = await runRes.json() as { error?: string };
          throw new Error(err.error || "Run failed");
        }

        const result = (await runRes.json()) as RunResult;

        if (result.workerError) {
          updateNodeData(nodeId, {
            state: "error",
            error: result.workerError.message,
            logs: result.logs as WorkerNodeData["logs"],
            timing: result.timing,
          });
        } else {
          updateNodeData(nodeId, {
            state: "running",
            responseBody: result.response.body,
            responseHeaders: result.response.headers,
            responseStatus: result.response.status,
            logs: result.logs as WorkerNodeData["logs"],
            timing: result.timing,
          });
        }
      } catch (error) {
        updateNodeData(nodeId, {
          state: "error",
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        activeProcesses.current.delete(nodeId);
      }
    },
    [nodes, updateNodeData]
  );

  // ── Listen for custom events from nodes ─────────

  useEffect(() => {
    const handleSubmit = (e: Event) => {
      const { nodeId, prompt } = (e as CustomEvent).detail;
      runPipeline(nodeId, prompt);
    };
    const handleDelete = (e: Event) => {
      const { nodeId } = (e as CustomEvent).detail;
      deleteNode(nodeId);
    };
    const handleRerun = (e: Event) => {
      const { nodeId } = (e as CustomEvent).detail;
      rerunNode(nodeId);
    };

    window.addEventListener("worker-node:submit", handleSubmit);
    window.addEventListener("worker-node:delete", handleDelete);
    window.addEventListener("worker-node:rerun", handleRerun);

    return () => {
      window.removeEventListener("worker-node:submit", handleSubmit);
      window.removeEventListener("worker-node:delete", handleDelete);
      window.removeEventListener("worker-node:rerun", handleRerun);
    };
  }, [runPipeline, deleteNode, rerunNode]);

  // ── Stats ───────────────────────────────────────

  const runningCount = nodes.filter(
    (n) => (n.data as WorkerNodeData).state === "running"
  ).length;
  const totalCount = nodes.length;

  // ── Keyboard shortcut ───────────────────────────

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (
        e.key === "n" &&
        !e.metaKey &&
        !e.ctrlKey &&
        !(e.target instanceof HTMLTextAreaElement) &&
        !(e.target instanceof HTMLInputElement)
      ) {
        addNode();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [addNode]);

  return (
    <div style={{ width: "100%", height: "100%" }}>
      {/* Toolbar */}
      <div className="canvas-toolbar">
        <div className="canvas-toolbar__pill">
          <div className="canvas-toolbar__logo-mark">W</div>
          <span className="canvas-toolbar__logo-text">workers canvas</span>
        </div>
        <div className="canvas-toolbar__pill">
          <div className="model-picker">
            <ChevronDown size={11} className="model-picker__icon" />
            <select
              className="model-picker__select"
              value={selectedModel}
              onChange={(e) => setSelectedModel(e.target.value)}
            >
              {Object.entries(
                MODELS.reduce<Record<string, typeof MODELS>>((acc, m) => {
                  (acc[m.group] ??= []).push(m);
                  return acc;
                }, {})
              ).map(([group, models]) => (
                <optgroup key={group} label={group}>
                  {models.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.label}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </div>
          <div className="canvas-toolbar__sep" />
          <button
            className="canvas-toolbar__btn canvas-toolbar__btn--accent"
            onClick={() => addNode()}
          >
            <Plus size={14} />
            New Worker
          </button>
          <div className="canvas-toolbar__sep" />
          <button
            className="canvas-toolbar__btn"
            onClick={() => setNodes([])}
          >
            <Trash2 size={13} />
          </button>
        </div>
      </div>

      {/* Canvas */}
      <ReactFlow
        nodes={nodes}
        onNodesChange={onNodesChange}
        nodeTypes={nodeTypes}
        onInit={(instance) => {
          reactFlowInstance.current = instance;
        }}
        onPaneClick={(event) => {
          if (event.detail === 2) {
            const instance = reactFlowInstance.current;
            if (!instance) return;
            const position = instance.screenToFlowPosition({
              x: event.clientX,
              y: event.clientY,
            });
            addNode(position);
          }
        }}
        fitView={false}
        defaultViewport={{ x: 0, y: 0, zoom: 1 }}
        minZoom={0.3}
        maxZoom={2}
        proOptions={{ hideAttribution: true }}
        deleteKeyCode={null}
        selectionKeyCode={null}
        multiSelectionKeyCode="Meta"
        snapToGrid
        snapGrid={[20, 20]}
      >
        <Background variant={BackgroundVariant.Dots} gap={20} size={1} />
        <Controls showInteractive={false} />
      </ReactFlow>

      {/* Stats bar */}
      <div className="canvas-stats">
        <div className="canvas-stats__item">
          <div className="canvas-stats__dot" style={{ background: "var(--running)" }} />
          {runningCount} live
        </div>
        <div className="canvas-stats__item">
          <div className="canvas-stats__dot" style={{ background: "var(--text-dim)" }} />
          {totalCount} total
        </div>
      </div>

      {/* Hint when empty */}
      {nodes.length === 0 && (
        <div className="canvas-hint">
          <span className="canvas-hint__key">double-click</span>
          <span className="canvas-hint__text">
            or press <strong>N</strong> to create a new worker
          </span>
        </div>
      )}
    </div>
  );
}
