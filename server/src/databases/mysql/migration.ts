import mysql from "mysql2/promise";
import { addLog, failJob, getCancelSignal, updateJob } from "../../lib/jobManager";
import { completeCopy, logLeftOut, SAME_DATABASE_MESSAGE } from "../copyResult";
import { abandonConnection, connectToMysql, isFatalError, releaseTables, startSnapshot } from "./connection";
import { copyTableRows } from "./copyTable";
import { copyDefinitions } from "./createDefinitions";
import { findNonInnoDbTables, readCopyPlan } from "./definitions";
import { isSameDatabase } from "./sameDatabase";
import { logError } from "../../lib/logError";

const MAX_INSERT_BYTES = 1024 * 1024;

const getDbName = (uri: string): string => {
  try {
    const url = new URL(uri);
    return url.pathname.replace(/^\//, "").split("?")[0];
  } catch (e) {
    const match = uri.match(/\/\/(?:[^@]+@)?[^\/]+\/([^?]+)/);
    return match ? match[1] : "";
  }
};

const buildUriWithoutDb = (uri: string): string => {
  try {
    const url = new URL(uri);
    url.pathname = "/";
    return url.toString();
  } catch (e) {
    // Fallback: remove database name from URI
    return uri.replace(/\/[^\/\?]+(\?|$)/, "/$1");
  }
};

const createDatabaseIfNotExists = async (
  adminConnection: mysql.Connection,
  dbName: string,
  jobId: string
): Promise<void> => {
  try {
    // Check if database exists
    const [databases] = await adminConnection.query<mysql.RowDataPacket[]>(
      `SELECT SCHEMA_NAME FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME = ?`,
      [dbName]
    );

    if (databases.length === 0) {
      addLog(jobId, `Creating target database: ${dbName}`);
      // Create database (cannot use parameterized query for database name)
      await adminConnection.query(
        `CREATE DATABASE IF NOT EXISTS ${mysql.escapeId(
          dbName
        )} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
      );
      addLog(jobId, `Database created successfully: ${dbName}`);
    } else {
      addLog(jobId, `Target database already exists: ${dbName}`);
    }
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    // If database already exists, that's fine
    if (
      errorMessage.includes("already exists") ||
      errorMessage.includes("Duplicate")
    ) {
      addLog(jobId, `Database already exists: ${dbName}`);
    } else if (errorMessage.includes("Access denied")) {
      addLog(
        jobId,
        `Error: Access denied. Your MySQL user needs CREATE DATABASE privileges. Details: ${errorMessage}`
      );
      throw error;
    } else {
      throw error;
    }
  }
};

// SHOW CREATE TABLE carries the table's foreign keys, and FOREIGN_KEY_CHECKS=0 lets
// MySQL create one that points at a table this migration never copies. The constraint
// looks fine until the first write to the child table fails with errno 1452, so drop
// any reference that cannot resolve inside the migrated set.
const stripUnresolvableForeignKeys = (
  createTableSQL: string,
  migratedTables: Set<string>
): { sql: string; removed: string[] } => {
  const lines = createTableSQL.split("\n");
  const closeIndex = lines.findIndex((line) => line.startsWith(")"));
  if (closeIndex <= 0) return { sql: createTableSQL, removed: [] };

  const removed: string[] = [];
  const definitions = lines.slice(1, closeIndex).filter((line) => {
    const match = line.match(
      /^\s*CONSTRAINT\s+`([^`]+)`\s+FOREIGN KEY\s+.*?REFERENCES\s+`([^`]+)`(?:\s*\.\s*`([^`]+)`)?/i
    );
    if (!match) return true;

    const isCrossDatabase = Boolean(match[3]);
    const referencedTable = match[3] || match[2];
    if (!isCrossDatabase && migratedTables.has(referencedTable)) return true;

    removed.push(`${match[1]} -> ${referencedTable}`);
    return false;
  });

  if (removed.length === 0) return { sql: createTableSQL, removed };

  const body = definitions
    .map((line) => line.replace(/,\s*$/, ""))
    .join(",\n");

  return {
    sql: [lines[0], body, ...lines.slice(closeIndex)].join("\n"),
    removed,
  };
};

const connectToSource = async (uri: string): Promise<mysql.Connection> => {
  const connection = await connectToMysql(uri);
  // UTC on both sides keeps TIMESTAMP values stable. The write timeout covers a target that is
  // slower than the source, which leaves the streamed result waiting.
  await connection.query(
    "SET SESSION sql_mode = '', time_zone = '+00:00', net_write_timeout = 3600"
  );
  return connection;
};

const connectToTarget = async (uri: string): Promise<mysql.Connection> => {
  const connection = await connectToMysql(uri);
  // Strict, so values are never silently truncated, but still accepting the zero dates and
  // zero ids that a source may legitimately hold.
  await connection.query(
    "SET SESSION sql_mode = 'STRICT_ALL_TABLES,ALLOW_INVALID_DATES,NO_AUTO_VALUE_ON_ZERO', time_zone = '+00:00', foreign_key_checks = 0"
  );
  return connection;
};

export const runCopyMigration = async (
  jobId: string,
  sourceUri: string,
  targetUri: string,
  selectedObjects?: string[]
) => {
  let sourceConnection: mysql.Connection | null = null;
  let targetConnection: mysql.Connection | null = null;
  const signal = getCancelSignal(jobId);

  try {
    updateJob(jobId, { status: "running", progress: 0 });
    addLog(jobId, "Starting MySQL migration...");

    // Connect to source
    addLog(jobId, "Connecting to source database...");
    sourceConnection = await connectToSource(sourceUri);
    addLog(jobId, "Connected to source.");

    const targetDbName = getDbName(targetUri);

    // Create target database if it doesn't exist
    if (targetDbName) {
      addLog(jobId, `Checking if target database exists: ${targetDbName}`);

      // Try connecting to target DB first to see if it already exists
      let targetExists = false;
      try {
        const checkConnection = await connectToMysql(targetUri);
        targetExists = true;
        addLog(jobId, `Target database ${targetDbName} already exists.`);
        await checkConnection.end();
      } catch (e: unknown) {
        // Database does not exist
        const error = e as { code?: string; message?: string };
        addLog(
          jobId,
          `Target database ${targetDbName} does not exist or is not accessible. Attempting to create...`
        );
      }

      if (!targetExists) {
        const adminUri = buildUriWithoutDb(targetUri);
        try {
          const adminConnection = await connectToMysql(adminUri);
          try {
            await createDatabaseIfNotExists(
              adminConnection,
              targetDbName,
              jobId
            );
          } finally {
            await adminConnection.end();
          }
        } catch (dbCreateError) {
          const errorMsg =
            dbCreateError instanceof Error
              ? dbCreateError.message
              : String(dbCreateError);
          addLog(
            jobId,
            `Warning: Could not create database automatically: ${errorMsg}`
          );
          addLog(
            jobId,
            `Continuing - ensure the target database exists and is accessible`
          );
        }
      }
    }

    // Connect to target
    addLog(jobId, "Connecting to target database...");
    targetConnection = await connectToTarget(targetUri);
    addLog(jobId, "Connected to target.");

    if (await isSameDatabase(sourceConnection, targetConnection)) {
      throw new Error(SAME_DATABASE_MESSAGE);
    }

    const beginSnapshot = async (connection: mysql.Connection): Promise<boolean> => {
      try {
        await startSnapshot(connection);
        return true;
      } catch (error) {
        if (isFatalError(error)) throw error;
        const reason = error instanceof Error ? error.message : String(error);
        addLog(
          jobId,
          `Warning: Could not read the source as of a single moment, so changes made during the copy may show up in some tables: ${reason}`
        );
        return false;
      }
    };
    let hasSnapshot = await beginSnapshot(sourceConnection);
    const startedWithSnapshot = hasSnapshot;

    const [packetRows] = await targetConnection.query<mysql.RowDataPacket[]>(
      "SELECT @@max_allowed_packet AS bytes"
    );
    const maxInsertBytes = Math.min(MAX_INSERT_BYTES, Number(packetRows[0].bytes) / 2);

    const plan = await readCopyPlan(sourceConnection, selectedObjects);
    const tablesList = plan.tables;
    if (selectedObjects && selectedObjects.length > 0) {
      addLog(
        jobId,
        `Selective migration enabled (${tablesList.length} of ${plan.availableTables} tables selected)`
      );
      // An explicit selection that matches nothing means the selection is stale
      // (usually saved against a different source). Completing here would report
      // success for a migration that moved no data at all.
      if (tablesList.length === 0) {
        throw new Error(
          "None of the selected tables exist in the source database. Re-open the selection and choose tables from this source."
        );
      }
    }

    const nonInnoDb = await findNonInnoDbTables(sourceConnection, tablesList);
    if (nonInnoDb.length > 0) {
      addLog(
        jobId,
        `Notice: These tables are not InnoDB, so they may be from a slightly different moment than the rest: ${nonInnoDb.join(", ")}`
      );
    }

    if (hasSnapshot) await releaseTables(sourceConnection);

    let totalRowsCopied = 0;
    if (tablesList.length === 0) {
      addLog(jobId, "No tables found in source database.");
    } else {
      addLog(
        jobId,
        `Found ${tablesList.length} tables to migrate: ${tablesList.join(", ")}`
      );
      const [replaced] = await targetConnection.query<mysql.RowDataPacket[]>(
        `SELECT TABLE_NAME AS name FROM information_schema.tables
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' AND TABLE_NAME IN (?)
         ORDER BY TABLE_NAME`,
        [tablesList]
      );
      if (replaced.length > 0) {
        addLog(
          jobId,
          `Notice: Replacing tables that already exist in the target: ${replaced.map((row) => row.name).join(", ")}`
        );
      }
    }

    const totalTables = tablesList.length;
    let tablesProcessed = 0;
    const migratedTableSet = new Set(tablesList);
    const tableErrors: string[] = [];

    // Migrate each table
    for (const tableName of tablesList) {
      signal?.throwIfAborted();
      addLog(jobId, `Processing table: ${tableName}`);

      try {
        if (!sourceConnection) throw new Error("The connection to the source was lost.");

        // Get CREATE TABLE statement
        const [createTableRows] = await sourceConnection.query<
          mysql.RowDataPacket[]
        >(`SHOW CREATE TABLE ${mysql.escapeId(tableName)}`);

        const createTableSQL = createTableRows[0]["Create Table"] as string;
        const { sql: targetCreateSQL, removed: droppedForeignKeys } =
          stripUnresolvableForeignKeys(createTableSQL, migratedTableSet);

        // Drop table if exists on target
        await targetConnection.query(
          `DROP TABLE IF EXISTS ${mysql.escapeId(tableName)}`
        );

        // Create table on target
        await targetConnection.query(targetCreateSQL);
        addLog(jobId, `Created table structure: ${tableName}`);

        for (const droppedForeignKey of droppedForeignKeys) {
          addLog(
            jobId,
            `Notice: Skipping foreign key ${droppedForeignKey} on ${tableName} because the referenced table was excluded.`
          );
        }

        const reportRows = (tableRows: number) =>
          updateJob(jobId, {
            stats: {
              tables: tablesProcessed,
              documents: totalRowsCopied + tableRows,
            },
          });

        let copiedRows: number;
        try {
          copiedRows = await copyTableRows(
            sourceConnection,
            targetConnection,
            tableName,
            maxInsertBytes,
            reportRows,
            signal
          );
        } catch (error) {
          // The abandoned result set leaves the source connection unusable for the next table.
          abandonConnection(sourceConnection);
          sourceConnection = null;
          signal?.throwIfAborted();
          sourceConnection = await connectToSource(sourceUri);
          hasSnapshot = startedWithSnapshot && (await beginSnapshot(sourceConnection));
          if (hasSnapshot) {
            addLog(
              jobId,
              "Warning: The source connection was replaced after an error, so the tables after this one are read from a later moment than the first ones."
            );
          }
          throw error;
        }
        if (hasSnapshot) await releaseTables(sourceConnection);
        totalRowsCopied += copiedRows;
        reportRows(0);

        addLog(jobId, `Copied ${copiedRows} rows from table: ${tableName}`);

        tablesProcessed++;
        const progress = (tablesProcessed / totalTables) * 100;
        updateJob(jobId, {
          progress,
          stats: {
            tables: tablesProcessed,
            documents: totalRowsCopied,
          },
        });

        addLog(jobId, `Finished table: ${tableName}`);
      } catch (error: unknown) {
        signal?.throwIfAborted();
        const errorMessage =
          error instanceof Error ? error.message : String(error);
        addLog(jobId, `Error processing table ${tableName}: ${errorMessage}`);
        tableErrors.push(`${tableName}: ${errorMessage}`);
        // Continue with next table
      }
    }

    let leftOut: string[] = [];
    try {
      leftOut = await copyDefinitions(jobId, targetConnection, plan);
    } catch (error) {
      if (tableErrors.length === 0) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      addLog(jobId, `Error creating views, triggers and routines: ${reason}`);
    }

    if (tableErrors.length > 0) {
      logLeftOut(jobId, leftOut);
      throw new Error(
        `MySQL migration completed with ${tableErrors.length} table errors: ${tableErrors.join(" | ")}`
      );
    }

    completeCopy(jobId, leftOut);
  } catch (error: unknown) {
    failJob(jobId, error);
  } finally {
    if (sourceConnection) {
      try {
        await sourceConnection.end();
      } catch (e) {
        logError("Error closing source connection", e);
      }
    }
    if (targetConnection) {
      try {
        await targetConnection.end();
      } catch (e) {
        logError("Error closing target connection", e);
      }
    }
  }
};
