import mysql from "mysql2/promise";
import { IReplacedObjects } from "../types";
import { connectToMysql } from "./connection";
import { readCopyPlan } from "./definitions";

const CONNECT_TIMEOUT_MS = 5000;

const connectToTargetOrNothing = async (uri: string): Promise<mysql.Connection | null> => {
  try {
    return await connectToMysql(uri, { connectTimeout: CONNECT_TIMEOUT_MS });
  } catch (error) {
    // The copy creates a missing database, so there is nothing in it to replace.
    if ((error as { code?: string }).code === "ER_BAD_DB_ERROR") return null;
    throw error;
  }
};

/** What a copy would delete from the target. MySQL keeps views when their tables go. */
export const findReplacedObjects = async (
  sourceUri: string,
  targetUri: string,
  selectedObjects?: string[]
): Promise<IReplacedObjects> => {
  const source = await connectToMysql(sourceUri, { connectTimeout: CONNECT_TIMEOUT_MS });
  let target: mysql.Connection | null = null;
  try {
    const plan = await readCopyPlan(source, selectedObjects);
    target = await connectToTargetOrNothing(targetUri);
    if (!target) return { tables: [], definitions: [], lost: [] };

    const [existing] = await target.query<mysql.RowDataPacket[]>(
      `SELECT TABLE_NAME AS name, TABLE_TYPE AS type FROM information_schema.TABLES
       WHERE TABLE_SCHEMA = DATABASE() ORDER BY TABLE_NAME`
    );
    const [routines] = await target.query<mysql.RowDataPacket[]>(
      `SELECT ROUTINE_NAME AS name, ROUTINE_TYPE AS kind FROM information_schema.ROUTINES
       WHERE ROUTINE_SCHEMA = DATABASE() ORDER BY ROUTINE_TYPE, ROUTINE_NAME`
    );

    // MySQL servers on Windows and macOS ignore case in table names, so "Users" replaces "users" there.
    const copied = (type: string, names: string[]) => {
      const wanted = new Set(names.map((name) => name.toLowerCase()));
      return existing.filter((row) => row.type === type && wanted.has(String(row.name).toLowerCase()));
    };
    const copiedRoutines = (kind: "function" | "procedure") => {
      const wanted = new Set(
        plan.routines.filter((routine) => routine.kind === kind).map((routine) => routine.name.toLowerCase())
      );
      return routines.filter(
        (row) => String(row.kind).toLowerCase() === kind && wanted.has(String(row.name).toLowerCase())
      );
    };

    return {
      tables: copied("BASE TABLE", plan.tables).map((row) => String(row.name)),
      definitions: [
        ...copied("VIEW", plan.views.map((view) => view.name)).map((row) => `view ${row.name}`),
        ...copiedRoutines("function").map((row) => `function ${row.name}`),
        ...copiedRoutines("procedure").map((row) => `procedure ${row.name}`),
      ],
      lost: [],
    };
  } finally {
    await source.end().catch(() => undefined);
    await target?.end().catch(() => undefined);
  }
};
