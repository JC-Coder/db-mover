import { Client, QueryResult } from "pg";
import { quoteIdentifier } from "./connection";

export interface IPolicy {
  name: string;
  table: string;
  sql: string;
}

export interface IRowSecurity {
  enabled: Set<string>;
  forced: Set<string>;
  policies: IPolicy[];
}

interface IPolicyRow {
  name: string;
  table: string;
  permissive: string;
  command: string;
  roles: string[];
  using: string | null;
  check: string | null;
}

const PUBLIC_ROLE = "public";

const readPolicies = async (client: Client, tables: string[]): Promise<IPolicy[]> => {
  let policies: QueryResult<IPolicyRow>;
  // Expressions leave out the schema of anything on the search_path. The target session only has
  // public on its own, so a function like auth.uid() must keep its schema here.
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL search_path TO public");
    policies = await client.query<IPolicyRow>(
      `SELECT policyname::text AS name, tablename::text AS table, permissive, cmd AS command,
         roles::text[] AS roles, qual AS using, with_check AS check
       FROM pg_policies
       WHERE schemaname = 'public' AND tablename::text = ANY($1::text[])
       ORDER BY tablename, policyname`,
      [tables]
    );
  } finally {
    await client.query("ROLLBACK");
  }

  return policies.rows.map((row) => {
    const roles = row.roles.map((role) => (role === PUBLIC_ROLE ? "PUBLIC" : quoteIdentifier(role)));
    return {
      name: row.name,
      table: row.table,
      sql: [
        `CREATE POLICY ${quoteIdentifier(row.name)} ON public.${quoteIdentifier(row.table)}`,
        `AS ${row.permissive} FOR ${row.command} TO ${roles.join(", ")}`,
        row.using === null ? "" : `USING (${row.using})`,
        row.check === null ? "" : `WITH CHECK (${row.check})`,
      ].join(" "),
    };
  });
};

/** Reads who may see which rows, so that a copied table is not more open than its source. */
export const readRowSecurity = async (client: Client, tables: string[]): Promise<IRowSecurity> => {
  const flags = await client.query<{ name: string; enabled: boolean; forced: boolean }>(
    `SELECT relname::text AS name, relrowsecurity AS enabled, relforcerowsecurity AS forced
     FROM pg_class
     WHERE relnamespace = 'public'::regnamespace AND relname::text = ANY($1::text[])`,
    [tables]
  );

  return {
    enabled: new Set(flags.rows.filter((row) => row.enabled).map((row) => row.name)),
    forced: new Set(flags.rows.filter((row) => row.forced).map((row) => row.name)),
    policies: await readPolicies(client, tables),
  };
};
