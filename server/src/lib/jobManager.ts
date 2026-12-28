import { EventEmitter } from "events";
import { randomUUID } from "crypto";
import { classifyTelemetryError, trackEvent, TelemetryDeployment, TelemetryErrorCode } from "./telemetry";
import { logError } from "./logError";

export interface IJobStats {
  collections?: number; // For MongoDB
  tables?: number; // For SQL databases
  keys?: number; // For Redis
  documents?: number; // Generic count (documents for MongoDB, rows for SQL)
  totalDocuments?: number;
}

export interface Job {
  id: string;
  type: "copy" | "download";
  dbType?: string;
  selectedObjects?: string[];
  status: "pending" | "running" | "completed" | "failed" | "cancelled";
  logs: string[];
  /** When each line of `logs` was written, in milliseconds. */
  logTimes: number[];
  stats: IJobStats;
  progress: number;
  /** What a completed copy did not carry over. */
  leftOut?: string[];
  error?: string;
  errorCode?: TelemetryErrorCode;
  startedAt: string;
  finishedAt?: string;
  visitorId?: string;
  sessionId?: string;
  deployment?: TelemetryDeployment;
  /** Stable id for telemetry: the visitor when known, else a UUID. Job ids are not valid ids. */
  telemetryId: string;
  retryCount: number;
  outputBytes: number;
  downloadUrl?: string;
  downloadKey?: string;
  downloadExpiry?: string;
  fileSizeBytes?: number;
  telemetryRecorded: boolean;
  emitter: EventEmitter;
  canceller: AbortController;
}

export interface IJobTelemetryContext {
  visitorId?: string;
  sessionId?: string;
  deployment?: TelemetryDeployment;
  retryCount?: number;
  selectedObjects?: string[];
}

const jobs = new Map<string, Job>();

export const createJob = (
  type: "copy" | "download",
  dbType: string,
  context: IJobTelemetryContext = {},
): Job => {
  const id = `job_${Date.now()}_${randomUUID()}`;
  const startedAt = new Date().toISOString();
  const job: Job = {
    id,
    type,
    dbType,
    selectedObjects: context.selectedObjects,
    status: "pending",
    logs: [],
    logTimes: [],
    stats: { collections: 0, documents: 0, tables: 0, keys: 0 },
    progress: 0,
    startedAt,
    visitorId: context.visitorId,
    sessionId: context.sessionId,
    deployment: context.deployment,
    telemetryId: context.visitorId || randomUUID(),
    retryCount: context.retryCount ?? 0,
    outputBytes: 0,
    telemetryRecorded: false,
    emitter: new EventEmitter(),
    canceller: new AbortController(),
  };
  jobs.set(id, job);

  trackEvent({
    distinctId: job.telemetryId,
    event: "operation_started",
    deployment: context.deployment,
    properties: {
      operationId: id,
      sessionId: context.sessionId,
      mode: type,
      databaseType: dbType,
      retryCount: context.retryCount ?? 0,
    },
  });

  return job;
};

export const getJob = (id: string) => jobs.get(id);

export const isFinished = (job: Job): boolean => ["completed", "failed", "cancelled"].includes(job.status);

export const updateJob = (id: string, updates: Partial<Job>) => {
  const job = jobs.get(id);
  if (!job) return;

  Object.assign(job, updates);

  if (updates.status && isFinished(job)) job.finishedAt ??= new Date().toISOString();

  if (
    job.finishedAt &&
    !job.telemetryRecorded &&
    (updates.status === "completed" || updates.status === "failed")
  ) {
    job.telemetryRecorded = true;
    const objectCount = job.stats.collections ?? job.stats.tables ?? job.stats.keys ?? 0;
    const durationMs = Date.parse(job.finishedAt) - Date.parse(job.startedAt);

    trackEvent({
      distinctId: job.telemetryId,
      event: updates.status === "completed" ? "operation_completed" : "operation_failed",
      deployment: job.deployment,
      properties: {
        operationId: job.id,
        sessionId: job.sessionId,
        mode: job.type,
        databaseType: job.dbType,
        status: updates.status,
        startedAt: job.startedAt,
        completedAt: job.finishedAt,
        durationMs,
        recordsProcessed: job.stats.documents ?? 0,
        objectsProcessed: objectCount,
        outputBytes: job.outputBytes,
        retryCount: job.retryCount,
        // Never the raw message — driver errors embed hosts, users and connection strings.
        errorCode: job.errorCode,
      },
    });
  }

  job.emitter.emit("update", job);
};

export const addLog = (id: string, message: string) => {
  const job = jobs.get(id);
  if (!job) return;
  job.logs.push(message);
  job.logTimes.push(Date.now());
  job.emitter.emit("log", message);
  job.emitter.emit("update", job);
};

const CANCELLED_MESSAGE = "The job was cancelled.";

/** Asks a job to stop. It ends as soon as its current step can be stopped safely. */
export const cancelJob = (job: Job): void => {
  if (isFinished(job) || job.canceller.signal.aborted) return;
  job.canceller.abort(new Error(CANCELLED_MESSAGE));
  addLog(job.id, "Cancelling...");
};

/** Aborted once the job is asked to stop. */
export const getCancelSignal = (id: string): AbortSignal | undefined => jobs.get(id)?.canceller.signal;

/** Ends a job after an error, which is expected when the job was asked to stop. */
export const failJob = (
  id: string,
  error: unknown,
  message = error instanceof Error ? error.message : String(error),
): void => {
  if (getCancelSignal(id)?.aborted) {
    if (message !== CANCELLED_MESSAGE) addLog(id, `Error: ${message}`);
    addLog(id, CANCELLED_MESSAGE);
    updateJob(id, { status: "cancelled" });
    return;
  }
  logError("Job failed", error);
  addLog(id, `Error: ${message}`);
  updateJob(id, { status: "failed", error: message, errorCode: classifyTelemetryError(error) });
};

const RETENTION_MS = 60 * 60 * 1000;

const cleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const [id, job] of jobs.entries()) {
    if (job.finishedAt && Date.parse(job.finishedAt) < now - RETENTION_MS) jobs.delete(id);
  }
}, 60000);
cleanupTimer.unref();
