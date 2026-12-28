import { PRIVATE_ADDRESS_MESSAGE } from "./privateNetwork";
import { classifyTelemetryError, TelemetryErrorCode } from "./telemetry";

const MAX_DETAIL_LENGTH = 300;

const MESSAGES: Record<TelemetryErrorCode, string> = {
  auth_failed: "The username, password or key was rejected.",
  host_not_found: "The host could not be found. Check the address for typos.",
  connection_refused: "The server refused or closed the connection. Check the host and port, and that it allows outside connections.",
  network_unreachable: "The server could not be reached. Check the host and port.",
  connection_timeout: "The server did not answer in time. Check the host and port, and that its firewall or IP allowlist lets this server in.",
  tls_error: "A secure (TLS) connection could not be set up. Check the SSL options in the connection string, and the IP allowlist if there is one.",
  permission_denied: "The login works, but it does not have the permissions it needs.",
  database_not_found: "The database was not found. Check its name or URL.",
  invalid_uri: "The connection string is not valid.",
  private_address: PRIVATE_ADDRESS_MESSAGE,
  aborted: "The database operation was cancelled.",
  unsupported_operation: "This database operation is not supported.",
  unknown_error: "The database operation failed. Check the database connection and try again.",
};

/** Driver errors can contain connection strings, so this exposes only a safe, actionable summary. */
export const getSafeOperationError = (error: unknown): string => MESSAGES[classifyTelemetryError(error)];

export interface IConnectionFailure {
  message: string;
  /** What the driver said, for the person who typed the connection string. Never log or report it. */
  detail?: string;
  errorCode: TelemetryErrorCode;
}

export const describeConnectionFailure = (error: unknown): IConnectionFailure => {
  const errorCode = classifyTelemetryError(error);
  const message = errorCode === "unknown_error" ? "The connection failed." : MESSAGES[errorCode];
  if (errorCode === "private_address") return { message, errorCode };
  const raw = error instanceof Error ? error.message || (error as NodeJS.ErrnoException).code : String(error);
  const detail = raw?.replace(/\/\/\S*@/g, "//***@").trim().slice(0, MAX_DETAIL_LENGTH);
  return { message, detail: detail || undefined, errorCode };
};
