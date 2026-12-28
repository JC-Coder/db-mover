import { classifyTelemetryError } from "./telemetry";

const DRIVER_CODE = /^[A-Za-z0-9_]{1,50}$/;
const MAX_FRAMES = 6;

const getStackFrames = (error: unknown): string => {
  if (!(error instanceof Error) || !error.stack) return "";
  const frames = error.stack.replace(error.message, "").split("\n").filter((line) => /^\s+at /.test(line));
  return frames.slice(0, MAX_FRAMES).map((frame) => `\n${frame}`).join("");
};

/**
 * Logs what went wrong without the message. Driver errors can quote the connection string, or a
 * value from the user's data, and the log of a server usually ends up on disk.
 */
export const logError = (context: string, error: unknown): void => {
  const errorCode = classifyTelemetryError(error);
  const driverCode = String((error as { code?: unknown } | null | undefined)?.code ?? "");
  const suffix = DRIVER_CODE.test(driverCode) ? ` (${driverCode})` : "";
  console.error(`${context}: ${errorCode}${suffix}${errorCode === "unknown_error" ? getStackFrames(error) : ""}`);
};
