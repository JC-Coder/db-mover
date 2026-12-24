import { addLog, updateJob } from "../lib/jobManager";

export const SAME_DATABASE_MESSAGE =
  "The source and the target are the same database. Nothing was changed.";

export const logLeftOut = (jobId: string, leftOut: string[]): void => {
  for (const item of leftOut) addLog(jobId, `Warning: Left out: ${item}`);
};

/** Ends a copy whose rows all arrived, naming anything that was not carried over. */
export const completeCopy = (jobId: string, leftOut: string[]): void => {
  if (leftOut.length === 0) {
    addLog(jobId, "Migration completed successfully!");
  } else {
    addLog(jobId, "Warning: Migration completed, but these were left out:");
    logLeftOut(jobId, leftOut);
  }
  updateJob(jobId, { status: "completed", progress: 100, leftOut });
};
