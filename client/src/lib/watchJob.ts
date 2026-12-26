export type JobStatus = "pending" | "running" | "completed" | "failed" | "cancelled";

export interface IJobUpdate {
  status: JobStatus;
  progress: number;
  isCancelling: boolean;
  logs: string[];
  logTimes: number[];
  // Where `logs` starts. A new connection starts over from 0.
  logOffset: number;
  stats: { collections?: number; documents?: number; keys?: number; tables?: number; totalDocuments?: number };
  dbType?: string;
  type: "copy" | "download";
  selectedObjects?: string[];
  downloadUrl?: string;
  downloadExpiry?: string;
  fileSizeBytes?: number;
  leftOut?: string[];
}

export const isJobFinished = (status: JobStatus): boolean => status !== "pending" && status !== "running";

const RETRY_MS = 3000;
// The server sends a ping every 15 seconds.
const SILENCE_MS = 40000;

interface IJobWatcher {
  onUpdate: (update: IJobUpdate) => void;
  onMissing: () => void;
  onConnectionChange: (isConnected: boolean) => void;
}

/** Follows a job until it ends. Returns a function that stops following it. */
export const watchJob = (jobId: string, { onUpdate, onMissing, onConnectionChange }: IJobWatcher): (() => void) => {
  const url = `/api/migrate/${encodeURIComponent(jobId)}/status`;
  const stopped = new AbortController();
  let source: EventSource | undefined;
  let timer: number | undefined;

  const expectSignOfLife = () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      source?.close();
      onConnectionChange(false);
      void findReason();
    }, SILENCE_MS);
  };

  const open = () => {
    const events = new EventSource(url);
    source = events;
    expectSignOfLife();
    events.addEventListener("ping", () => {
      onConnectionChange(true);
      expectSignOfLife();
    });
    events.onmessage = (event) => {
      const update = JSON.parse(event.data) as IJobUpdate;
      onConnectionChange(true);
      onUpdate(update);
      expectSignOfLife();
      if (isJobFinished(update.status)) {
        events.close();
        window.clearTimeout(timer);
      }
    };
    events.onerror = () => {
      onConnectionChange(false);
      // The browser reconnects by itself, unless the server answered with an error.
      if (events.readyState === EventSource.CLOSED) {
        window.clearTimeout(timer);
        void findReason();
      }
    };
  };

  // EventSource does not tell what the answer was.
  const findReason = async () => {
    const request = new AbortController();
    stopped.signal.addEventListener("abort", () => request.abort(), { once: true });
    const status = await fetch(url, { signal: request.signal }).then((response) => response.status, () => 0);
    request.abort();
    if (stopped.signal.aborted) return;
    if (status === 404) onMissing();
    else timer = window.setTimeout(open, RETRY_MS);
  };

  open();
  return () => {
    stopped.abort();
    source?.close();
    window.clearTimeout(timer);
  };
};
