import { findReplacedObjects as findReplacedInMysql } from "../databases/mysql/replacedObjects";
import { findReplacedObjects as findReplacedInPostgres } from "../databases/postgres/replacedObjects";
import { IReplacedObjects } from "../databases/types";
import { BrowserServiceError } from "./browser";

const FINDERS = new Map<string, typeof findReplacedInPostgres>([
  ["postgres", findReplacedInPostgres],
  ["mysql", findReplacedInMysql],
]);

/** Names what a PostgreSQL or MySQL copy would delete from the target and create again. */
export const findReplacedObjects = async (body: Record<string, unknown>): Promise<IReplacedObjects> => {
  const { dbType, sourceUri, targetUri, selectedObjects } = body;
  const find = typeof dbType === "string" ? FINDERS.get(dbType) : undefined;
  if (!find) throw new BrowserServiceError("Unsupported database type");
  if (typeof sourceUri !== "string" || typeof targetUri !== "string") {
    throw new BrowserServiceError("Missing URIs");
  }
  const selected = Array.isArray(selectedObjects)
    ? selectedObjects.filter((name): name is string => typeof name === "string")
    : undefined;
  return find(sourceUri, targetUri, selected);
};
