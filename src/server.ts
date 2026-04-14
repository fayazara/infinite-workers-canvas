import { exports } from "cloudflare:workers";
import { createWorker } from "@cloudflare/worker-bundler";
import OpenAI from "openai";

export { DynamicWorkerTail, LogSession } from "./logging";

type LoaderExports = {
  LogSession: {
    getByName(name: string): {
      waitForLogs(): Promise<{
        getLogs(timeoutMs: number): Promise<unknown[]>;
      }>;
    };
  };
  DynamicWorkerTail(options: { props: { workerId: string } }): Fetcher;
};

const runtimeExports = exports as LoaderExports;

// ── Types ────────────────────────────────────────

interface GenerateRequest {
  prompt: string;
  model?: string;
}

const AI_GATEWAY_URL =
  "https://gateway.ai.cloudflare.com/v1/e9bc21da719562a3e45d77de7dd042de/fayaz/compat";

// Models routed via AI Gateway (OpenAI-compatible)
const GATEWAY_MODELS = [
  "anthropic/claude-sonnet-4-6",
  "anthropic/claude-opus-4-6",
  "openai/gpt-5.4-nano",
  "openai/gpt-5.4-mini",
];

// Models routed via Workers AI binding
const WORKERS_AI_MODELS = [
  "@cf/moonshotai/kimi-k2.5",
  "@cf/zai-org/glm-4.7-flash",
  "@cf/nvidia/nemotron-3-120b-a12b",
  "@cf/meta/llama-3.1-8b-instruct",
];

const ALL_MODELS = [...GATEWAY_MODELS, ...WORKERS_AI_MODELS];

interface RunRequest {
  code: string;
  nodeId: string;
}

interface RunResult {
  bundleInfo: { mainModule: string; modules: string[]; warnings: string[] } | null;
  response: { status: number; headers: Record<string, string>; body: string };
  workerError: { message: string; stack?: string } | null;
  logs: unknown[];
  timing: { buildTime: number; loadTime: number; runTime: number; totalTime: number };
}

// ── Code generation prompt ───────────────────────

const SYSTEM_PROMPT = `You are a Cloudflare Workers code generator. You output ONLY valid JavaScript/TypeScript Worker code with no markdown fencing, no explanation, no comments outside the code.

The user describes what they want their Worker to do. You produce a complete, self-contained Cloudflare Worker that exports a default fetch handler.

CRITICAL rules:
- Export a default object with a fetch(request, env, ctx) handler
- The worker MUST return a visible, self-contained response when called with a plain GET / request with NO query parameters and NO request body
- ALWAYS return an HTML page with Content-Type "text/html"
- The HTML MUST be interactive — include forms, inputs, buttons, and client-side JavaScript so the user can actually use it. Never show only a static result.
- For example: if "add two numbers" → show two input fields, an "Add" button, and display the result live when clicked. If "todo list" → show an input, add button, and a live list.
- The HTML must be designed for a SMALL viewport (max 320px wide, ~300px tall). Use compact layout, small font sizes (12-14px), tight padding (8-12px). No giant headings. Everything must fit without horizontal scrolling.
- Use clean, minimal inline CSS. Simple colors, no heavy decoration. System font stack. Light background.
- If the user asks for a game or animation, make it fully playable/animated within the small viewport using canvas or inline JS.
- Keep code concise
- Do NOT wrap output in markdown code fences
- Do NOT include any text outside the code
- Use modern JavaScript syntax`;

// ── Helpers ──────────────────────────────────────

async function createWorkerId(code: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(code)
  );
  const hash = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0")
  )
    .join("")
    .slice(0, 16);
  return `workers-canvas-${hash}`;
}

function stripCodeFences(code: string): string {
  let cleaned = code.trim();
  // Remove markdown fences if the model wraps them
  cleaned = cleaned.replace(/^```(?:typescript|javascript|ts|js)?\n?/i, "");
  cleaned = cleaned.replace(/\n?```\s*$/i, "");
  return cleaned.trim();
}

// ── Handlers ─────────────────────────────────────

async function handleGenerate(
  request: Request,
  env: Env
): Promise<Response> {
  const { prompt, model } = (await request.json()) as GenerateRequest;

  if (!prompt || prompt.trim().length === 0) {
    return Response.json({ error: "Prompt is required" }, { status: 400 });
  }

  const selectedModel = model && ALL_MODELS.includes(model)
    ? model
    : "anthropic/claude-sonnet-4-6";

  const messages: { role: "system" | "user"; content: string }[] = [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: prompt }
  ];

  // Route to AI Gateway for premium models, Workers AI for @cf/ models
  if (GATEWAY_MODELS.includes(selectedModel)) {
    const client = new OpenAI({
      apiKey: env.CF_AIG_TOKEN,
      baseURL: AI_GATEWAY_URL,
    });

    const stream = await client.chat.completions.create({
      model: selectedModel,
      messages,
      max_tokens: 4096,
      temperature: 0.3,
      stream: true,
    });

    // Convert the OpenAI stream to SSE ReadableStream
    const encoder = new TextEncoder();
    const readable = new ReadableStream({
      async start(controller) {
        try {
          for await (const chunk of stream) {
            const data = JSON.stringify(chunk);
            controller.enqueue(encoder.encode(`data: ${data}\n\n`));
          }
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        } catch (err) {
          controller.enqueue(
            encoder.encode(`data: ${JSON.stringify({ error: String(err) })}\n\n`)
          );
          controller.close();
        }
      },
    });

    return new Response(readable, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    });
  } else {
    // Workers AI path
    // @ts-expect-error — model names are valid on Workers AI but not in local types
    const stream = await env.AI.run(selectedModel, {
      messages,
      stream: true,
      max_tokens: 4096,
      temperature: 0.3,
    }) as ReadableStream;

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    });
  }
}

async function handleRun(
  request: Request,
  env: Env,
  ctx: ExecutionContext
): Promise<Response> {
  const { code, nodeId } = (await request.json()) as RunRequest;

  if (!code || code.trim().length === 0) {
    return Response.json({ error: "Code is required" }, { status: 400 });
  }

  const cleanCode = stripCodeFences(code);
  const workerId = await createWorkerId(cleanCode + nodeId + Date.now());

  const files: Record<string, string> = {
    "src/index.ts": cleanCode,
    "package.json": JSON.stringify({
      name: "workers-canvas-worker",
      main: "src/index.ts"
    })
  };

  const contextExports = (ctx as unknown as { exports: LoaderExports }).exports;

  let buildTime = 0;
  let bundleInfo: RunResult["bundleInfo"] = null;

  try {
    const worker = env.LOADER.get(workerId, async () => {
      const buildStart = Date.now();
      const { mainModule, modules, wranglerConfig, warnings } = await createWorker({
        files,
        bundle: true,
        minify: false
      });

      buildTime = Date.now() - buildStart;
      bundleInfo = {
        mainModule,
        modules: Object.keys(modules),
        warnings: warnings ?? []
      };

      return {
        mainModule,
        modules: modules as Record<string, string>,
        compatibilityDate: wranglerConfig?.compatibilityDate ?? "2026-01-01",
        compatibilityFlags: wranglerConfig?.compatibilityFlags ?? [],
        env: { WORKER_ID: workerId },
        globalOutbound: null,
        tails: [
          contextExports.DynamicWorkerTail({ props: { workerId } })
        ]
      };
    });

    // Warmup
    const entrypoint = worker.getEntrypoint() as Fetcher & {
      __warmup__?: () => Promise<void>;
    };

    const loadStart = Date.now();
    try {
      await entrypoint.__warmup__?.();
    } catch {
      // Expected — forces cold start
    }
    const loadTime = Date.now() - loadStart;

    // Set up log capture
    const logSessionStub = runtimeExports.LogSession.getByName(workerId);
    const logWaiter = await logSessionStub.waitForLogs();

    // Execute
    const runStart = Date.now();
    let workerResponse: Response;
    let responseBody = "";
    let workerError: RunResult["workerError"] = null;

    try {
      workerResponse = await entrypoint.fetch(new Request("https://worker.local/"));
      responseBody = await workerResponse.text();

      if (workerResponse.status >= 500) {
        workerError = {
          message: responseBody || "Worker returned an internal error."
        };
      }
    } catch (error) {
      workerError = {
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined
      };
      workerResponse = new Response("Worker execution failed", { status: 500 });
    }

    const runTime = Date.now() - runStart;
    const logs = await logWaiter.getLogs(1000);

    const headers: Record<string, string> = {};
    workerResponse.headers.forEach((value, key) => {
      headers[key] = value;
    });

    return Response.json({
      bundleInfo: bundleInfo ?? { mainModule: "(cached)", modules: [], warnings: [] },
      response: { status: workerResponse.status, headers, body: responseBody },
      workerError,
      logs,
      timing: { buildTime, loadTime, runTime, totalTime: buildTime + loadTime + runTime }
    } satisfies RunResult);
  } catch (error) {
    console.error("Error running worker:", error);
    return Response.json(
      {
        error: error instanceof Error ? error.message : "Unknown error",
        stack: error instanceof Error ? error.stack : undefined
      },
      { status: 500 }
    );
  }
}

// ── Main handler ─────────────────────────────────

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/api/generate" && request.method === "POST") {
      return handleGenerate(request, env);
    }

    if (url.pathname === "/api/run" && request.method === "POST") {
      return handleRun(request, env, ctx);
    }

    return new Response("Not found", { status: 404 });
  }
} satisfies ExportedHandler<Env>;
