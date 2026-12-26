import { randomUUID } from "crypto";
import mysql from "mysql2/promise";
import { addLog } from "../../lib/jobManager";
import { createAll } from "../createAll";
import { isFatalError } from "./connection";
import { ICopyPlan, IRoutineDefinition, ISessionSettings, labelOf } from "./definitions";

const ER_TABLE_EXISTS_ERROR = 1050;
const ER_WRONG_OBJECT = 1347;
const ER_BINLOG_CREATE_ROUTINE_NEED_SUPER = 1419;

interface ITargetSession {
  sqlMode: string;
  characterSet: string;
  collation: string;
}

const describeFailure = (error: unknown): string => {
  const { errno, message } = error as { errno?: number; message?: string };
  const text = message ?? String(error);
  if (errno === ER_TABLE_EXISTS_ERROR || errno === ER_WRONG_OBJECT) {
    return `a table with that name already exists in the target (${text})`;
  }
  if (errno === ER_BINLOG_CREATE_ROUTINE_NEED_SUPER) {
    return `the target server needs log_bin_trust_function_creators = 1, or a user with more rights, to create it (${text})`;
  }
  return text;
};

const applySession = (target: mysql.Connection, settings: ITargetSession) =>
  target.query("SET SESSION sql_mode = ?, character_set_client = ?, collation_connection = ?", [
    settings.sqlMode,
    settings.characterSet,
    settings.collation,
  ]);

const readTargetSession = async (target: mysql.Connection): Promise<ITargetSession> => {
  const [rows] = await target.query<mysql.RowDataPacket[]>(
    "SELECT @@sql_mode AS sqlMode, @@character_set_client AS characterSet, @@collation_connection AS collation"
  );
  return rows[0] as ITargetSession;
};

const accepts = async (target: mysql.Connection, variable: string, value: string): Promise<boolean> => {
  try {
    await target.query(`SET SESSION ${variable} = ?`, [value]);
    return true;
  } catch (error) {
    if (isFatalError(error)) throw error;
    return false;
  }
};

/** Leaves out settings that the target does not have, such as modes that only older servers know. */
const createSettingsAdapter = (target: mysql.Connection, original: ITargetSession) => {
  const known = new Map<string, Promise<boolean>>();
  const isKnown = (variable: string, value: string) => {
    const key = `${variable}=${value}`;
    const answer = known.get(key) ?? accepts(target, variable, value);
    known.set(key, answer);
    return answer;
  };
  return async (session: ISessionSettings): Promise<ITargetSession> => {
    const modes: string[] = [];
    for (const mode of session.sqlMode?.split(",") ?? []) {
      if (await isKnown("sql_mode", mode)) modes.push(mode);
    }
    const hasText =
      (await isKnown("character_set_client", session.characterSet)) &&
      (await isKnown("collation_connection", session.collation));
    return {
      sqlMode: session.sqlMode === undefined ? original.sqlMode : modes.join(","),
      characterSet: hasText ? session.characterSet : original.characterSet,
      collation: hasText ? session.collation : original.collation,
    };
  };
};

const CREATE_ROUTINE = /^(CREATE\s+(?:FUNCTION|PROCEDURE)\s+)(?:`(?:[^`]|``)*`|"(?:[^"]|"")*")/i;

/**
 * Creates the views, triggers and routines of a plan on the target, replacing ones of the same
 * name. Returns what could not be carried over; only a lost connection stops the copy.
 */
export const copyDefinitions = async (
  jobId: string,
  target: mysql.Connection,
  plan: ICopyPlan
): Promise<string[]> => {
  const leftOut = [...plan.unreadable];
  const original = await readTargetSession(target);
  const adapt = createSettingsAdapter(target, original);

  const runUnder = async (session: ISessionSettings, statements: string[]): Promise<void> => {
    try {
      await applySession(target, await adapt(session));
      for (const statement of statements) await target.query(statement);
    } finally {
      await applySession(target, original);
    }
  };

  const [existing] = await target.query<mysql.RowDataPacket[]>(
    "SELECT ROUTINE_TYPE AS kind, LOWER(ROUTINE_NAME) AS name FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = DATABASE()"
  );
  const present = new Set(existing.map((row) => `${String(row.kind).toLowerCase()} ${row.name}`));

  const createRoutine = async ({ kind, name, sql, session }: IRoutineDefinition): Promise<void> => {
    const keyword = kind.toUpperCase();
    if (!present.has(`${kind} ${name.toLowerCase()}`)) return runUnder(session, [sql]);
    // Created under another name first, so the target keeps its own version if this one is refused.
    const trial = `dbmover_trial_${randomUUID().replace(/-/g, "")}`;
    await runUnder(session, [
      sql.replace(CREATE_ROUTINE, `$1${trial}`),
      `DROP ${keyword} ${trial}`,
      `DROP ${keyword} ${mysql.escapeId(name, true)}`,
      sql,
    ]);
  };

  const definitions = [
    ...plan.routines.map((routine) => ({
      kind: routine.kind as string,
      name: routine.name,
      label: labelOf(routine.kind, routine.name),
      create: () => createRoutine(routine),
    })),
    ...plan.views.map(({ name, sql, session }) => ({
      kind: "view",
      name,
      label: labelOf("view", name),
      create: () => runUnder(session, [sql.replace(/^CREATE\s+/i, "CREATE OR REPLACE ")]),
    })),
    ...plan.triggers.map(({ name, table, sql, session }) => ({
      kind: "trigger",
      name,
      label: labelOf("trigger", name, table),
      create: () => runUnder(session, [sql]),
    })),
  ];

  const failures = await createAll(
    definitions.map((item) => ({
      item,
      create: async () => {
        await item.create();
        addLog(jobId, `Created ${item.kind}: ${item.name}`);
      },
    })),
    isFatalError
  );
  for (const { item, error } of failures) leftOut.push(`${item.label}: ${describeFailure(error)}`);

  if (plan.events.length > 0) {
    leftOut.push(`scheduled events: ${plan.events.join(", ")} (they would start running on the target)`);
  }
  if (plan.notSelected.length > 0) leftOut.push(`not selected: ${plan.notSelected.join(", ")}`);
  return leftOut;
};
