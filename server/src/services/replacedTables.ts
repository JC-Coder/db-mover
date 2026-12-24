import { BrowserServiceError, listBrowserObjects } from "./browser";

const MISSING_DATABASE_CODES = ["3D000", "ER_BAD_DB_ERROR"];

const listTables = async (dbType: string, sourceUri: unknown): Promise<string[]> => {
  const { objects } = await listBrowserObjects({ dbType, sourceUri });
  return objects
    .filter((object) => dbType !== "postgres" || object.schema === "public")
    .map((object) => object.name);
};

const listTargetTables = async (dbType: string, targetUri: unknown): Promise<string[]> => {
  try {
    return await listTables(dbType, targetUri);
  } catch (error) {
    // The copy creates a missing database, so there is nothing in it to replace.
    if (MISSING_DATABASE_CODES.includes((error as { code?: string }).code ?? "")) return [];
    throw error;
  }
};

/** Names the target tables that a PostgreSQL or MySQL copy would delete and create again. */
export const findReplacedTables = async (body: Record<string, unknown>): Promise<string[]> => {
  const { dbType, sourceUri, targetUri, selectedObjects } = body;
  if (dbType !== "postgres" && dbType !== "mysql") {
    throw new BrowserServiceError("Unsupported database type");
  }

  const [sourceTables, targetTables] = await Promise.all([
    listTables(dbType, sourceUri),
    listTargetTables(dbType, targetUri),
  ]);
  const selected = Array.isArray(selectedObjects) && selectedObjects.length > 0 ? selectedObjects : null;
  const copied = selected ? sourceTables.filter((name) => selected.includes(name)) : sourceTables;

  // MySQL servers on Windows and macOS ignore case in table names, so "Users" replaces "users" there.
  const normalize = (name: string) => (dbType === "mysql" ? name.toLowerCase() : name);
  const copiedNames = new Set(copied.map(normalize));
  return targetTables.filter((name) => copiedNames.has(normalize(name)));
};
