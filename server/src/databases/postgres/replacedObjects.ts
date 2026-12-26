import { Client } from "pg";
import { IReplacedObjects } from "../types";
import { readCopyPlan } from "./copyPlan";
import { readRoutines, readViews } from "./definitions";
import { readDependents } from "./dependents";
import { displayName } from "./names";
import { readSkippedSchemas } from "./skippedSchemas";
import { closeQuietly, openSource, readServerVersion } from "./source";
import { readTables } from "./tables";

const TIMEOUT = { connectionTimeoutMillis: 5000 };
const MISSING_DATABASE = "3D000";

/** What a copy would delete from the target. */
export const findReplacedObjects = async (
  sourceUri: string,
  targetUri: string,
  selectedObjects?: string[]
): Promise<IReplacedObjects> => {
  let source: Client | null = null;
  let target: Client | null = null;
  try {
    source = await openSource(sourceUri, null, TIMEOUT);
    try {
      target = await openSource(targetUri, null, TIMEOUT);
    } catch (error) {
      // The copy creates a missing database, so there is nothing in it to replace.
      if ((error as { code?: string }).code === MISSING_DATABASE) return { tables: [], definitions: [], lost: [] };
      throw error;
    }

    const skipped = new Map([...(await readSkippedSchemas(target)), ...(await readSkippedSchemas(source))]);
    const plan = await readCopyPlan(source, skipped, selectedObjects);
    const names = [...skipped.keys()];
    const existingTables = new Set((await readTables(target, names)).map(displayName));
    const existing = new Set([
      ...(await readViews(target, names)).map((view) => view.identity),
      ...(await readRoutines(target, names, await readServerVersion(target))).map((routine) => routine.identity),
    ]);
    return {
      tables: plan.tables.map(displayName).filter((name) => existingTables.has(name)),
      definitions: [...plan.views, ...plan.routines]
        .filter((definition) => existing.has(definition.identity))
        .map((definition) => definition.label),
      lost: (await readDependents(target, plan)).map(({ label }) => label),
    };
  } finally {
    await closeQuietly(source);
    await closeQuietly(target);
  }
};
