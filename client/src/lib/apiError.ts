import { isAxiosError } from "axios";

export const getApiError = (error: unknown, fallback: string): string => {
  const data: unknown = isAxiosError(error) ? error.response?.data : undefined;
  const message = (data as { error?: unknown } | undefined)?.error;
  return typeof message === "string" ? message : fallback;
};
