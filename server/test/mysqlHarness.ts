import "./env";
import { randomUUID } from "crypto";
import mysql from "mysql2/promise";
import { runCopyMigration } from "../src/databases/mysql/migration";
import { createJob, Job } from "../src/lib/jobManager";

export const SOURCE_SERVER =
  process.env.TEST_MYSQL_SOURCE_URL || "mysql://root:dbmover@127.0.0.1:3316";
export const TARGET_SERVER =
  process.env.TEST_MYSQL_TARGET_URL || "mysql://root:dbmover@127.0.0.1:3317";

export const execute = async (uri: string, sql: string): Promise<mysql.RowDataPacket[]> => {
  const connection = await mysql.createConnection({ uri, multipleStatements: true, dateStrings: true });
  try {
    const [rows] = await connection.query(sql);
    return rows as mysql.RowDataPacket[];
  } finally {
    await connection.end();
  }
};

export const scalar = async (uri: string, sql: string): Promise<unknown> =>
  Object.values((await execute(uri, sql))[0] ?? {})[0];

export const runCopy = async (
  sourceUri: string,
  targetUri: string,
  selectedObjects?: string[],
): Promise<Job> => {
  const job = createJob("copy", "mysql");
  await runCopyMigration(job.id, sourceUri, targetUri, selectedObjects);
  return job;
};

/** Ends every other session using the database, as a server restart or idle timeout would. */
export const dropConnections = async (uri: string): Promise<void> => {
  const sessions = await execute(
    uri,
    `SELECT id AS session FROM information_schema.processlist
     WHERE db = DATABASE() AND id <> CONNECTION_ID()`,
  );
  for (const { session } of sessions) await execute(uri, `KILL ${session}`);
};

export interface IMysqlDatabasePair {
  sourceUri: string;
  targetUri: string;
  copy: (selectedObjects?: string[], onStart?: (job: Job) => void) => Promise<Job>;
}

/** Runs `use` against a fresh, isolated source and target database, then drops both. */
export const withMysqlDatabasePair = async (
  seedSql: string,
  use: (pair: IMysqlDatabasePair) => Promise<void>,
  options: { differentTargetName?: boolean } = {},
): Promise<void> => {
  const name = `dbmover_test_${randomUUID().replace(/-/g, "")}`;
  const targetName = options.differentTargetName ? `${name}_target` : name;
  const sourceUri = `${SOURCE_SERVER}/${name}`;
  const targetUri = `${TARGET_SERVER}/${targetName}`;
  await execute(SOURCE_SERVER, `CREATE DATABASE ${name}`);
  await execute(TARGET_SERVER, `CREATE DATABASE ${targetName}`);
  try {
    await execute(sourceUri, seedSql);
    await use({
      sourceUri,
      targetUri,
      copy: async (selectedObjects, onStart) => {
        const job = createJob("copy", "mysql");
        onStart?.(job);
        await runCopyMigration(job.id, sourceUri, targetUri, selectedObjects);
        return job;
      },
    });
  } finally {
    await execute(SOURCE_SERVER, `DROP DATABASE IF EXISTS ${name}`);
    await execute(TARGET_SERVER, `DROP DATABASE IF EXISTS ${targetName}`);
  }
};
