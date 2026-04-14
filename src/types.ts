export type WorkerNodeState =
  | "idle"
  | "pending"
  | "generating"
  | "building"
  | "running"
  | "error";

export type WorkerNodeData = {
  [key: string]: unknown;
  state: WorkerNodeState;
  prompt: string;
  code: string;
  responseBody: string;
  responseHeaders: Record<string, string>;
  responseStatus: number;
  error: string | null;
  logs: LogEntry[];
  timing: TimingData | null;
};

export interface LogEntry {
  level: string;
  message: string;
  timestamp: number;
}

export interface TimingData {
  buildTime: number;
  loadTime: number;
  runTime: number;
  totalTime: number;
}

export interface RunResult {
  bundleInfo: {
    mainModule: string;
    modules: string[];
    warnings: string[];
  } | null;
  response: {
    status: number;
    headers: Record<string, string>;
    body: string;
  };
  workerError: {
    message: string;
    stack?: string;
  } | null;
  logs: LogEntry[];
  timing: TimingData;
}
