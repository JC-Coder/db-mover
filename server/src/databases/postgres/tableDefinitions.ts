import { Client } from "pg";
import { quoteIdentifier } from "./connection";
import { ICopyPlan } from "./copyPlan";
import { ISequence } from "./definitions";
import { IRelationName, qualify } from "./names";
import { ITable } from "./tables";

export interface IForeignKey {
  table: IRelationName;
  name: string;
  definition: string;
  references: IRelationName;
}

export interface IConstraint {
  name: string;
  definition: string;
  isCheck: boolean;
}

export interface IIndex {
  name: string;
  sql: string;
}

export interface ITableDefinition {
  table: ITable;
  createSql: string;
  // Columns that rows are written to, which leaves out generated ones.
  columnList: string;
  sequences: ISequence[];
  constraints: IConstraint[];
  foreignKeys: IForeignKey[];
  indexes: IIndex[];
}

interface IColumnRow {
  relation: string;
  name: string;
  type: string;
  notNull: boolean;
  expression: string | null;
  identity: string;
  generated: string;
}

const toColumn = (column: IColumnRow, table: ITable, identities: Map<string, ISequence>): string => {
  const parts = [quoteIdentifier(column.name), column.type];
  // A partition takes the identity of its parent when it is attached, and refuses to have its own.
  if (column.identity && !table.isPartition) {
    const sequence = identities.get(`${table.oid}.${column.name}`);
    parts.push(`GENERATED ${column.identity === "a" ? "ALWAYS" : "BY DEFAULT"} AS IDENTITY`);
    if (sequence) parts.push(`(${sequence.options})`);
  } else if (column.generated) {
    parts.push(`GENERATED ALWAYS AS (${column.expression}) ${column.generated === "v" ? "VIRTUAL" : "STORED"}`);
  }
  if (column.notNull) parts.push("NOT NULL");
  if (column.expression && !column.identity && !column.generated) parts.push(`DEFAULT ${column.expression}`);
  return parts.join(" ");
};

/** Indexes that do not come with a constraint. Works for tables and materialized views. */
export const readIndexes = async (client: Client, relationOids: string[]): Promise<Map<string, IIndex[]>> => {
  const result = await client.query<{ relation: string; name: string; sql: string; prefix: string }>(
    `SELECT i.indrelid::text AS relation, x.relname::text AS name, pg_get_indexdef(i.indexrelid) AS sql,
       'CREATE ' || CASE WHEN i.indisunique THEN 'UNIQUE ' ELSE '' END || 'INDEX ' || quote_ident(x.relname) || ' ON ' AS prefix
     FROM pg_index i
     JOIN pg_class x ON x.oid = i.indexrelid
     WHERE i.indrelid = ANY($1::oid[])
       AND NOT EXISTS (
         SELECT 1 FROM pg_constraint con WHERE con.conindid = i.indexrelid AND con.contype IN ('p', 'u', 'x')
       )
     ORDER BY x.relname`,
    [relationOids]
  );
  const indexes = new Map<string, IIndex[]>();
  for (const { relation, name, sql, prefix } of result.rows) {
    // ONLY would create the index of a partitioned table without the ones of its partitions.
    const only = `${prefix}ONLY `;
    const index = { name, sql: sql.startsWith(only) ? prefix + sql.slice(only.length) : sql };
    indexes.set(relation, [...(indexes.get(relation) ?? []), index]);
  }
  return indexes;
};

export const readTableDefinitions = async (
  client: Client,
  { tables, sequences, serverVersion }: ICopyPlan
): Promise<ITableDefinition[]> => {
  const oids = tables.map((table) => table.oid);
  const parentConstraint = serverVersion >= 110000 ? "con.conparentid" : "0::oid";

  const columns = await client.query<IColumnRow>(
    `SELECT a.attrelid::text AS relation, a.attname::text AS name, format_type(a.atttypid, a.atttypmod) AS type,
       a.attnotnull AS "notNull", pg_get_expr(d.adbin, d.adrelid) AS expression, a.attidentity AS identity,
       ${serverVersion >= 120000 ? "a.attgenerated" : "''"} AS generated
     FROM pg_attribute a
     LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE a.attrelid = ANY($1::oid[]) AND a.attnum > 0 AND NOT a.attisdropped
     ORDER BY a.attrelid, a.attnum`,
    [oids]
  );
  // PostgreSQL 18 lists NOT NULL here too (type n), and triggers have their own copy step (type t).
  const constraints = await client.query<{
    relation: string; name: string; type: string; definition: string;
    parentRelation: string | null; referencedSchema: string | null; referencedName: string | null;
  }>(
    `SELECT con.conrelid::text AS relation, con.conname::text AS name, con.contype AS type,
       pg_get_constraintdef(con.oid) AS definition,
       (SELECT up.conrelid::text FROM pg_constraint up WHERE up.oid = ${parentConstraint}) AS "parentRelation",
       n.nspname::text AS "referencedSchema", ref.relname::text AS "referencedName"
     FROM pg_constraint con
     LEFT JOIN pg_class ref ON ref.oid = con.confrelid
     LEFT JOIN pg_namespace n ON n.oid = ref.relnamespace
     WHERE con.conrelid = ANY($1::oid[]) AND con.contype IN ('p', 'u', 'x', 'c', 'f')
     ORDER BY con.conrelid, con.conname`,
    [oids]
  );
  const defaults = await client.query<{ relation: string; sequence: string }>(
    `SELECT DISTINCT a.adrelid::text AS relation, s.oid::text AS sequence
     FROM pg_attrdef a
     JOIN pg_depend d ON d.classid = 'pg_attrdef'::regclass AND d.objid = a.oid AND d.refclassid = 'pg_class'::regclass
     JOIN pg_class s ON s.oid = d.refobjid AND s.relkind = 'S'
     WHERE a.adrelid = ANY($1::oid[])`,
    [oids]
  );
  const indexes = await readIndexes(client, oids);

  const copied = new Set(oids);
  const identities = new Map(
    sequences.flatMap((sequence) =>
      sequence.isIdentity && sequence.owner
        ? [[`${sequence.owner.tableOid}.${sequence.owner.column}`, sequence] as const]
        : []
    )
  );

  return tables.map((table) => {
    const own = columns.rows.filter((column) => column.relation === table.oid);
    const rules = constraints.rows.filter((constraint) => constraint.relation === table.oid);
    const partitionBy = table.partitionKey ? ` PARTITION BY ${table.partitionKey}` : "";
    return {
      table,
      createSql: `CREATE TABLE ${qualify(table)} (${own
        .map((column) => toColumn(column, table, identities))
        .join(", ")})${partitionBy}`,
      columnList: own
        .filter((column) => !column.generated)
        .map((column) => quoteIdentifier(column.name))
        .join(", "),
      sequences: defaults.rows
        .filter((row) => row.relation === table.oid)
        .flatMap((row) => sequences.filter((sequence) => sequence.oid === row.sequence)),
      constraints: rules
        .filter((rule) => rule.type !== "f")
        .map(({ name, definition, type }) => ({ name, definition, isCheck: type === "c" })),
      foreignKeys: rules
        // A partition gets the foreign keys of its parent along with it.
        .filter((rule) => rule.type === "f" && !(rule.parentRelation && copied.has(rule.parentRelation)))
        .map(({ name, definition, referencedSchema, referencedName }) => ({
          table,
          name,
          definition,
          references: { schema: referencedSchema ?? "", name: referencedName ?? "" },
        })),
      indexes: indexes.get(table.oid) ?? [],
    };
  });
};
