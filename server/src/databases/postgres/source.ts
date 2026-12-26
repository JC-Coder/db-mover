import { randomUUID } from "crypto";
import { Client, ClientConfig } from "pg";
import { turnsUp } from "../replica";
import { connectToPostgres, createPostgresClient, quoteIdentifier } from "./connection";
import { logError } from "../../lib/logError";

const NO_LIMIT = [
  "statement_timeout",
  "idle_in_transaction_session_timeout",
  "idle_session_timeout",
  "transaction_timeout",
];

export const readServerVersion = async (client: Client): Promise<number> => {
  const result = await client.query<{ version: number }>(
    "SELECT current_setting('server_version_num')::int AS version"
  );
  return result.rows[0].version;
};

/** Schemas that hold extensions, such as "extensions" on Supabase. */
export const readExtensionSchemas = async (client: Client): Promise<string[]> => {
  const result = await client.query<{ name: string }>(`
    SELECT DISTINCT n.nspname::text AS name
    FROM pg_extension e
    JOIN pg_namespace n ON n.oid = e.extnamespace
    WHERE n.nspname NOT IN ('public', 'pg_catalog')
    ORDER BY name
  `);
  return result.rows.map((row) => row.name);
};

export const toSearchPath = (schemas: string[]): string =>
  ["public", ...schemas].map(quoteIdentifier).join(", ");

/**
 * Opens a read-only session that sees the database as it was at one moment, or as it was for the
 * session that exported `snapshotId`. Settings are local to the transaction, so that a connection
 * pooler does not hand them to the next client.
 */
export const openSource = async (
  uri: string,
  snapshotId: string | null = null,
  config: ClientConfig = {}
): Promise<Client> => {
  const client = createPostgresClient(uri, { keepAlive: true, ...config });
  try {
    await client.connect();
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    if (snapshotId) await client.query(`SET TRANSACTION SNAPSHOT ${client.escapeLiteral(snapshotId)}`);
    await client.query("SELECT set_config(name, '0', true) FROM pg_settings WHERE name = ANY($1)", [NO_LIMIT]);
    // Same as pg_dump: full float precision on old servers, and an error when policies hide rows
    // from this user, instead of copying the rest.
    await client.query("SET LOCAL extra_float_digits = 3");
    await client.query("SET LOCAL row_security = off");
    // Definitions leave out the schema of anything on this path. The target gets the same path
    // plus its own extension schemas, because providers install extensions in different ones.
    await client.query(`SET LOCAL search_path TO ${toSearchPath(await readExtensionSchemas(client))}`);
    return client;
  } catch (error) {
    await closeQuietly(client);
    throw error;
  }
};

/** Runs a query that may be refused, without ending the transaction it runs in. */
export const attempt = async <T>(client: Client, run: () => Promise<T>): Promise<T | null> => {
  await client.query("SAVEPOINT attempt");
  try {
    const result = await run();
    await client.query("RELEASE SAVEPOINT attempt");
    return result;
  } catch {
    await client.query("ROLLBACK TO SAVEPOINT attempt");
    return null;
  }
};

/** Opens a source session whose view of the database other sessions can share. */
export const openSharedSource = async (
  uri: string
): Promise<{ client: Client; snapshotId: string | null }> => {
  const client = await openSource(uri);
  try {
    const result = await client.query<{ id: string }>("SELECT pg_export_snapshot() AS id");
    return { client, snapshotId: result.rows[0].id };
  } catch (error) {
    logError("The source cannot export a snapshot", error);
    await closeQuietly(client);
    return { client: await openSource(uri), snapshotId: null };
  }
};

/** Keeps tables from being altered, truncated or dropped while they are being read. */
export const lockTables = async (client: Client, tables: string[]): Promise<void> => {
  for (const table of tables) {
    await attempt(client, async () => {
      await client.query("SET LOCAL lock_timeout = '10s'");
      await client.query(`LOCK TABLE ${table} IN ACCESS SHARE MODE`);
      await client.query("SET LOCAL lock_timeout = 0");
    });
  }
};

const REPLICA_WAIT_MS = 5000;

const readServerIdentity = async (client: Client) => {
  const result = await client.query<{ system: string; database: string; isReplica: boolean }>(
    `SELECT (SELECT system_identifier::text FROM pg_control_system()) AS system,
       current_database()::text AS database, pg_is_in_recovery() AS "isReplica"`
  );
  return result.rows[0];
};

/** Creates an empty schema on the target and watches whether it turns up in the source. */
const isReplicaOf = async (sourceUri: string, source: Client, target: Client): Promise<boolean> => {
  const from = await attempt(source, () => readServerIdentity(source));
  if (!from?.isReplica) return false;
  const to = await readServerIdentity(target);
  if (from.system !== to.system || from.database !== to.database) return false;

  // A server restored from a backup has the same identity as the original, so that is no proof.
  const probe = `dbmover_probe_${randomUUID().replace(/-/g, "")}`;
  const watcher = await connectToPostgres(sourceUri);
  try {
    await target.query(`CREATE SCHEMA ${probe}`);
    return await turnsUp(REPLICA_WAIT_MS, async () => {
      const result = await watcher.query("SELECT 1 FROM pg_namespace WHERE nspname = $1", [probe]);
      return result.rows.length > 0;
    });
  } finally {
    await target.query(`DROP SCHEMA IF EXISTS ${probe}`);
    await closeQuietly(watcher);
  }
};

/**
 * Advisory locks belong to one database, so a lock the target cannot take means it is the source.
 * A read replica has locks of its own, but emptying the target would empty the replica as well.
 */
export const isSameDatabase = async (sourceUri: string, source: Client, target: Client): Promise<boolean> => {
  const key = Math.floor(Math.random() * Number.MAX_SAFE_INTEGER);
  const taken = await attempt(source, () =>
    source.query("SELECT pg_advisory_xact_lock($1::bigint)", [key])
  );
  if (taken) {
    const result = await target.query<{ free: boolean }>(
      "SELECT pg_try_advisory_xact_lock($1::bigint) AS free",
      [key]
    );
    if (!result.rows[0].free) return true;
  }
  return isReplicaOf(sourceUri, source, target);
};

export const closeQuietly = async (client: Client | null): Promise<void> => {
  try {
    await client?.end();
  } catch (error) {
    logError("Error closing PostgreSQL client", error);
  }
};
