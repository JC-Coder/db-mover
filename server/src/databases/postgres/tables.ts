import { Client } from "pg";
import { displayName, IRelationName } from "./names";

export interface ITable extends IRelationName {
  oid: string;
  // As PostgreSQL itself prints it, for example in notices.
  display: string;
  isPartitioned: boolean;
  isPartition: boolean;
  partitionKey: string | null;
  partitionBound: string | null;
  parents: string[];
  children: string[];
}

/** Tables a copy or export can carry: not the ones of an extension or of a skipped schema. */
export const readTables = async (client: Client, skippedSchemas: string[]): Promise<ITable[]> => {
  const result = await client.query<ITable>(
    `SELECT c.oid::text, n.nspname::text AS schema, c.relname::text AS name, c.oid::regclass::text AS display,
       c.relkind = 'p' AS "isPartitioned", c.relispartition AS "isPartition",
       CASE WHEN c.relkind = 'p' THEN pg_get_partkeydef(c.oid) END AS "partitionKey",
       pg_get_expr(c.relpartbound, c.oid) AS "partitionBound",
       ARRAY(SELECT inhparent::text FROM pg_inherits WHERE inhrelid = c.oid ORDER BY inhseqno) AS parents,
       ARRAY(SELECT inhrelid::text FROM pg_inherits WHERE inhparent = c.oid ORDER BY inhrelid) AS children
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r', 'p') AND c.relpersistence <> 't'
       AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND n.nspname <> ALL($1::text[])
       AND NOT EXISTS (
         SELECT 1 FROM pg_depend d
         WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e'
       )
     ORDER BY n.nspname <> 'public', n.nspname, c.relname`,
    [skippedSchemas]
  );
  return result.rows;
};

/** A partitioned table holds no rows of its own, so selecting one brings its partitions. */
export const selectTables = (tables: ITable[], selectedObjects?: string[]): ITable[] => {
  if (!selectedObjects || selectedObjects.length === 0) return tables;

  const names = new Set(selectedObjects);
  const selected = new Set(tables.filter((table) => names.has(displayName(table))).map((table) => table.oid));
  if (selected.size === 0) {
    throw new Error(
      "None of the selected tables exist in the source database. Re-open the selection and choose tables from this source."
    );
  }
  for (const oid of selected) {
    const table = tables.find((candidate) => candidate.oid === oid);
    if (table?.isPartitioned) table.children.forEach((child) => selected.add(child));
  }
  return tables.filter((table) => selected.has(table.oid));
};

/** Reading a parent also returns the rows of its children, which must not be copied twice. */
export const readsOwnRowsOnly = (table: ITable, copied: Set<string>): boolean =>
  !table.isPartitioned && table.children.length > 0 && table.children.every((child) => copied.has(child));
