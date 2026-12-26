import "./env";
import { randomUUID } from "crypto";
import { createPostgresClient } from "../src/databases/postgres/connection";
import { runCopyMigration } from "../src/databases/postgres/migration";
import { createJob, Job } from "../src/lib/jobManager";

const SOURCE_SERVER =
  process.env.TEST_PG_SOURCE_URL || "postgresql://dbmover:dbmover@localhost:5442/source_db";
const TARGET_SERVER =
  process.env.TEST_PG_TARGET_URL || "postgresql://dbmover:dbmover@localhost:5443/target_db";

const withDatabase = (serverUri: string, database: string): string => {
  const url = new URL(serverUri);
  url.pathname = `/${database}`;
  return url.toString();
};

export const execute = async (uri: string, sql: string) => {
  const client = createPostgresClient(uri);
  await client.connect();
  try {
    return await client.query(sql);
  } finally {
    await client.end();
  }
};

export const scalar = async (uri: string, sql: string): Promise<unknown> => {
  const result = await execute(uri, sql);
  return Object.values(result.rows[0] ?? {})[0];
};

export interface IDatabasePair {
  sourceUri: string;
  targetUri: string;
  copy: (selectedObjects?: string[], onStart?: (job: Job) => void) => Promise<Job>;
}

/** Runs `use` against a fresh, isolated source and target database, then drops both. */
export const withDatabasePair = async (
  seedSql: string,
  use: (pair: IDatabasePair) => Promise<void>,
): Promise<void> => {
  const name = `dbmover_test_${randomUUID().replace(/-/g, "")}`;
  const sourceUri = withDatabase(SOURCE_SERVER, name);
  const targetUri = withDatabase(TARGET_SERVER, name);
  await execute(SOURCE_SERVER, `CREATE DATABASE ${name}`);
  await execute(TARGET_SERVER, `CREATE DATABASE ${name}`);
  try {
    await execute(sourceUri, seedSql);
    await use({
      sourceUri,
      targetUri,
      copy: async (selectedObjects, onStart) => {
        const job = createJob("copy", "postgres");
        onStart?.(job);
        await runCopyMigration(job.id, sourceUri, targetUri, selectedObjects);
        return job;
      },
    });
  } finally {
    await execute(SOURCE_SERVER, `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await execute(TARGET_SERVER, `DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  }
};
