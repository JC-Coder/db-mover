const PREFIX = "migration_";

export type JobConfig = Record<string, unknown>;

/** Keeps what a job was started with for this tab, so that it can be started again. */
export const saveJobConfig = (jobId: string, config: JobConfig): void => {
  try {
    sessionStorage.setItem(PREFIX + jobId, JSON.stringify(config));
  } catch {
    // Without storage the job still runs, it just cannot be retried.
  }
};

export const loadJobConfig = (jobId: string): JobConfig | null => {
  try {
    const parsed: unknown = JSON.parse(sessionStorage.getItem(PREFIX + jobId) ?? "null");
    return parsed && typeof parsed === "object" ? (parsed as JobConfig) : null;
  } catch {
    return null;
  }
};

export const removeJobConfig = (jobId: string): void => {
  try {
    sessionStorage.removeItem(PREFIX + jobId);
  } catch {
    // Nothing was stored either.
  }
};

export const clearJobConfigs = (): void => {
  try {
    for (const key of Object.keys(sessionStorage)) {
      if (key.startsWith(PREFIX)) sessionStorage.removeItem(key);
    }
  } catch {
    // Nothing was stored either.
  }
};
