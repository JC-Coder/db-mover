import { Client } from "pg";

// Supabase's own list: https://github.com/supabase/cli/blob/develop/apps/cli/src/command-internal/supabase-managed.ts
const SUPABASE_SCHEMAS = new Set([
  "_analytics", "_realtime", "_supavisor", "auth", "etl", "extensions", "pgbouncer", "realtime",
  "storage", "supabase_functions", "supabase_migrations", "cron", "dbdev", "graphql",
  "graphql_public", "net", "pgmq", "pgsodium", "pgsodium_masks", "pgtle", "repack", "vault",
]);

/**
 * Schemas a copy leaves alone, each with the reason. Extensions create their own, and replacing
 * the ones Supabase runs on would delete the users and files of the target project.
 */
export const readSkippedSchemas = async (client: Client): Promise<Map<string, string>> => {
  const result = await client.query<{ name: string; extension: string | null; supabase: boolean }>(`
    SELECT n.nspname::text AS name, e.extname::text AS extension,
      EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_admin') AS supabase
    FROM pg_namespace n
    LEFT JOIN pg_depend d
      ON d.classid = 'pg_namespace'::regclass AND d.objid = n.oid AND d.deptype = 'e'
    LEFT JOIN pg_extension e ON d.refclassid = 'pg_extension'::regclass AND e.oid = d.refobjid
    WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
    ORDER BY name
  `);

  const skipped = new Map<string, string>();
  for (const { name, extension, supabase } of result.rows) {
    if (extension) skipped.set(name, `part of the extension ${extension}`);
    else if (supabase && SUPABASE_SCHEMAS.has(name)) skipped.set(name, "managed by Supabase");
  }
  return skipped;
};
