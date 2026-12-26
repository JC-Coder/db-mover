import mysql from "mysql2/promise";
import { findMentionedRoutines } from "../mentions";
import { isFatalError } from "./connection";

export interface ISessionSettings {
  sqlMode?: string;
  characterSet: string;
  collation: string;
}

export interface IDefinition {
  name: string;
  sql: string;
  session: ISessionSettings;
  error?: string;
}

export interface ITriggerDefinition extends IDefinition {
  table: string;
  body: string;
}

export interface IRoutineDefinition extends IDefinition {
  kind: "function" | "procedure";
  body: string;
}

export interface ICopyPlan {
  tables: string[];
  availableTables: number;
  views: IDefinition[];
  triggers: ITriggerDefinition[];
  routines: IRoutineDefinition[];
  unreadable: string[];
  events: string[];
  notSelected: string[];
}

const IDENTIFIER = "(?:`(?:[^`]|``)*`|[^\\s@`]+)";
const DEFINER = new RegExp(
  `^(CREATE\\s+(?:OR\\s+REPLACE\\s+)?(?:ALGORITHM\\s*=\\s*\\w+\\s+)?)DEFINER\\s*=\\s*${IDENTIFIER}(?:@${IDENTIFIER})?\\s+`,
  "i"
);

/** Leaves the new object owned by whoever creates it, since the original owner may not exist. */
export const stripDefiner = (sql: string): string => sql.replace(DEFINER, "$1");

export const labelOf = (kind: string, name: string, table?: string): string =>
  table === undefined ? `${kind} ${name}` : `${kind} ${name} on ${table}`;

const MISSING_PRIVILEGE = "its definition could not be read, the source user lacks the privilege to see it";

const unreadable = (name: string, reason: string): IDefinition => ({
  name,
  sql: "",
  session: { characterSet: "", collation: "" },
  error: reason,
});

const describeReadError = (error: unknown): string => {
  if (isFatalError(error)) throw error;
  return error instanceof Error ? error.message : String(error);
};

const readView = async (
  connection: mysql.Connection,
  name: string,
  sourceDatabase: string
): Promise<IDefinition> => {
  try {
    const [rows] = await connection.query<mysql.RowDataPacket[]>(
      `SHOW CREATE VIEW ${mysql.escapeId(name, true)}`
    );
    const row = rows[0];
    if (typeof row["Create View"] !== "string") return unreadable(name, MISSING_PRIVILEGE);
    // A view names its tables as `database`.`table`; without the prefix they resolve in the
    // target database, whatever it is called.
    const sql = stripDefiner(row["Create View"]).split(`${mysql.escapeId(sourceDatabase, true)}.`).join("");
    return {
      name,
      sql,
      session: { characterSet: row.character_set_client, collation: row.collation_connection },
    };
  } catch (error) {
    return unreadable(name, describeReadError(error));
  }
};

const readRoutine = async (
  connection: mysql.Connection,
  kind: "function" | "procedure",
  name: string
): Promise<IRoutineDefinition> => {
  try {
    const keyword = kind.toUpperCase();
    const label = kind === "function" ? "Function" : "Procedure";
    const [rows] = await connection.query<mysql.RowDataPacket[]>(
      `SHOW CREATE ${keyword} ${mysql.escapeId(name, true)}`
    );
    const row = rows[0];
    if (typeof row[`Create ${label}`] !== "string") {
      return { ...unreadable(name, MISSING_PRIVILEGE), kind, body: "" };
    }
    const sql = stripDefiner(row[`Create ${label}`]);
    return {
      kind,
      name,
      sql,
      body: sql,
      session: {
        sqlMode: row.sql_mode,
        characterSet: row.character_set_client,
        collation: row.collation_connection,
      },
    };
  } catch (error) {
    return { ...unreadable(name, describeReadError(error)), kind, body: "" };
  }
};

const readTriggers = async (connection: mysql.Connection): Promise<ITriggerDefinition[]> => {
  const [rows] = await connection.query<mysql.RowDataPacket[]>(
    `SELECT TRIGGER_NAME AS name, EVENT_OBJECT_TABLE AS tableName, ACTION_TIMING AS timing,
       EVENT_MANIPULATION AS event, ACTION_STATEMENT AS statement, SQL_MODE AS sqlMode,
       CHARACTER_SET_CLIENT AS characterSet, COLLATION_CONNECTION AS collation
     FROM information_schema.TRIGGERS
     WHERE TRIGGER_SCHEMA = DATABASE()
     ORDER BY EVENT_OBJECT_TABLE, ACTION_TIMING, EVENT_MANIPULATION, ACTION_ORDER, CREATED, TRIGGER_NAME`
  );
  return rows.map((row) => {
    const table = String(row.tableName);
    if (typeof row.statement !== "string") {
      return { ...unreadable(row.name, MISSING_PRIVILEGE), table, body: "" };
    }
    return {
      name: String(row.name),
      table,
      body: row.statement,
      sql: `CREATE TRIGGER ${mysql.escapeId(row.name, true)} ${row.timing} ${row.event} ON ${mysql.escapeId(table, true)} FOR EACH ROW ${row.statement}`,
      session: { sqlMode: row.sqlMode, characterSet: row.characterSet, collation: row.collation },
    };
  });
};

const readRoutines = async (connection: mysql.Connection): Promise<IRoutineDefinition[]> => {
  const [rows] = await connection.query<mysql.RowDataPacket[]>(
    `SELECT ROUTINE_NAME AS name, ROUTINE_TYPE AS kind FROM information_schema.ROUTINES
     WHERE ROUTINE_SCHEMA = DATABASE() ORDER BY ROUTINE_TYPE, ROUTINE_NAME`
  );
  return Promise.all(
    rows.map((row) =>
      readRoutine(connection, String(row.kind).toLowerCase() as "function" | "procedure", String(row.name))
    )
  );
};

const readEvents = async (connection: mysql.Connection): Promise<string[]> => {
  const [rows] = await connection.query<mysql.RowDataPacket[]>(
    "SELECT EVENT_NAME AS name FROM information_schema.EVENTS WHERE EVENT_SCHEMA = DATABASE() ORDER BY EVENT_NAME"
  );
  return rows.map((row) => String(row.name));
};

/**
 * Decides what a copy takes from the source: the tables, and the views, triggers and routines
 * that go with them. A selection takes only the triggers of the chosen tables and the routines
 * those triggers use.
 */
export const readCopyPlan = async (
  connection: mysql.Connection,
  selectedObjects?: string[]
): Promise<ICopyPlan> => {
  const [serverRows] = await connection.query<mysql.RowDataPacket[]>(
    "SELECT DATABASE() AS name, @@lower_case_table_names AS foldsCase"
  );
  const server = serverRows[0];
  const foldsCase = Number(server.foldsCase) !== 0;
  const nameKey = (name: string) => (foldsCase ? name.toLowerCase() : name);

  const [listed] = await connection.query<mysql.RowDataPacket[]>("SHOW FULL TABLES");
  // The name column is called Tables_in_<database>, so read the pair by position.
  const entries = listed.map((row) => Object.values(row) as [string, string]);
  const viewNames = entries.filter(([, type]) => type === "VIEW").map(([name]) => name);
  let tables = entries.filter(([, type]) => type !== "VIEW").map(([name]) => name);
  const availableTables = tables.length;

  const selective = Boolean(selectedObjects && selectedObjects.length > 0);
  if (selectedObjects && selective) {
    const selected = new Set(selectedObjects);
    tables = tables.filter((name) => selected.has(name));
  }

  const [allViews, allTriggers, allRoutines, events] = await Promise.all([
    Promise.all(viewNames.map((name) => readView(connection, name, String(server.name)))),
    readTriggers(connection),
    readRoutines(connection),
    selective ? Promise.resolve([]) : readEvents(connection),
  ]);

  if (!selective) {
    const all = [
      ...allViews.map((item) => ({ item, label: labelOf("view", item.name) })),
      ...allRoutines.map((item) => ({ item, label: labelOf(item.kind, item.name) })),
      ...allTriggers.map((item) => ({ item, label: labelOf("trigger", item.name, item.table) })),
    ];
    return {
      tables,
      availableTables,
      views: allViews.filter((view) => !view.error),
      triggers: allTriggers.filter((trigger) => !trigger.error),
      routines: allRoutines.filter((routine) => !routine.error),
      unreadable: all.filter(({ item }) => item.error).map(({ item, label }) => `${label}: ${item.error}`),
      events,
      notSelected: [],
    };
  }

  const chosenTables = new Set(tables.map(nameKey));
  const triggers = allTriggers.filter((trigger) => chosenTables.has(nameKey(trigger.table)));
  const routines = findMentionedRoutines(
    triggers.map((trigger) => trigger.body),
    allRoutines
  );
  const notRoutines = allRoutines.filter((routine) => !routines.includes(routine));
  const copied = [
    ...routines.map((item) => ({ item, label: labelOf(item.kind, item.name) })),
    ...triggers.map((item) => ({ item, label: labelOf("trigger", item.name, item.table) })),
  ];
  return {
    tables,
    availableTables,
    views: [],
    triggers: triggers.filter((trigger) => !trigger.error),
    routines: routines.filter((routine) => !routine.error),
    unreadable: copied.filter(({ item }) => item.error).map(({ item, label }) => `${label}: ${item.error}`),
    events: [],
    notSelected: [
      ...allViews.map((view) => labelOf("view", view.name)),
      ...notRoutines.map((routine) => labelOf(routine.kind, routine.name)),
    ],
  };
};

export const findNonInnoDbTables = async (
  connection: mysql.Connection,
  tables: string[]
): Promise<string[]> => {
  if (tables.length === 0) return [];
  const [rows] = await connection.query<mysql.RowDataPacket[]>(
    `SELECT TABLE_NAME AS name FROM information_schema.TABLES
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' AND ENGINE <> 'InnoDB' AND TABLE_NAME IN (?)
     ORDER BY TABLE_NAME`,
    [tables]
  );
  return rows.map((row) => String(row.name));
};
