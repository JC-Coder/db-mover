import { Client } from "pg";
import { quoteIdentifier } from "./connection";
import { displayName, IRelationName, qualify } from "./names";
import { ITable } from "./tables";

export interface IPolicy {
  name: string;
  table: IRelationName;
  sql: string;
}

export interface IRowSecurity {
  // Oids of the source tables.
  enabled: Set<string>;
  forced: Set<string>;
  policies: IPolicy[];
}

interface IPolicyRow extends IRelationName {
  policy: string;
  permissive: string;
  command: string;
  roles: string[];
  using: string | null;
  check: string | null;
}

const PUBLIC_ROLE = "public";

const toPolicy = (row: IPolicyRow): IPolicy => {
  const roles = row.roles.map((role) => (role === PUBLIC_ROLE ? "PUBLIC" : quoteIdentifier(role)));
  return {
    name: `${row.policy} on ${displayName(row)}`,
    table: { schema: row.schema, name: row.name },
    sql: [
      `CREATE POLICY ${quoteIdentifier(row.policy)} ON ${qualify(row)}`,
      `AS ${row.permissive} FOR ${row.command} TO ${roles.join(", ")}`,
      row.using === null ? "" : `USING (${row.using})`,
      row.check === null ? "" : `WITH CHECK (${row.check})`,
    ].join(" "),
  };
};

/** Reads who may see which rows, so that a copied table is not more open than its source. */
export const readRowSecurity = async (client: Client, tables: ITable[]): Promise<IRowSecurity> => {
  const oids = tables.map((table) => table.oid);
  const flags = await client.query<{ oid: string; enabled: boolean; forced: boolean }>(
    `SELECT oid::text, relrowsecurity AS enabled, relforcerowsecurity AS forced
     FROM pg_class WHERE oid = ANY($1::oid[])`,
    [oids]
  );
  const policies = await client.query<IPolicyRow>(
    `SELECT p.policyname::text AS policy, p.schemaname::text AS schema, p.tablename::text AS name,
       p.permissive, p.cmd AS command, p.roles::text[] AS roles, p.qual AS using, p.with_check AS check
     FROM pg_policies p
     JOIN pg_namespace n ON n.nspname = p.schemaname
     JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = p.tablename
     WHERE c.oid = ANY($1::oid[])
     ORDER BY p.schemaname, p.tablename, p.policyname`,
    [oids]
  );

  return {
    enabled: new Set(flags.rows.filter((row) => row.enabled).map((row) => row.oid)),
    forced: new Set(flags.rows.filter((row) => row.forced).map((row) => row.oid)),
    policies: policies.rows.map(toPolicy),
  };
};
