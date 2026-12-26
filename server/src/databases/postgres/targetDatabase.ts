import { Client } from "pg";
import { addLog } from "../../lib/jobManager";
import { createPostgresClient } from "./connection";

const getDbName = (uri: string): string => {
  try {
    const url = new URL(uri);
    return url.pathname.replace(/^\//, "").split("?")[0];
  } catch (e) {
    // Fallback parsing
    const match = uri.match(/\/\/(?:[^@]+@)?[^\/]+\/([^?]+)/);
    return match ? match[1] : "";
  }
};

const buildUriWithoutDb = (
  uri: string,
  defaultDb: string = "postgres"
): string => {
  try {
    const url = new URL(uri);
    url.pathname = `/${defaultDb}`;
    return url.toString();
  } catch (e) {
    // Fallback: replace database name in URI
    return uri.replace(/\/[^\/\?]+(\?|$)/, `/${defaultDb}$1`);
  }
};

const createDatabaseIfNotExists = async (
  adminClient: Client,
  dbName: string,
  jobId: string
): Promise<void> => {
  try {
    // Check if database exists
    const result = await adminClient.query(
      `SELECT 1 FROM pg_database WHERE datname = $1`,
      [dbName]
    );

    if (result.rows.length === 0) {
      addLog(jobId, `Creating target database: ${dbName}`);
      // Create database (cannot use parameterized query for database name)
      // Escape the database name properly - PostgreSQL identifiers need double quotes
      const escapedDbName = `"${dbName.replace(/"/g, '""')}"`;
      await adminClient.query(`CREATE DATABASE ${escapedDbName}`);
      addLog(jobId, `Database created successfully: ${dbName}`);
    } else {
      addLog(jobId, `Target database already exists: ${dbName}`);
    }
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    // If database already exists, that's fine
    if (errorMessage.includes("already exists")) {
      addLog(jobId, `Database already exists: ${dbName}`);
    } else {
      throw error;
    }
  }
};

/** Creates the target database when the address names one that does not exist yet. */
export const ensureTargetDatabase = async (targetUri: string, jobId: string): Promise<void> => {
  const targetDbName = getDbName(targetUri);
  if (!targetDbName) return;

  addLog(jobId, `Checking if target database exists: ${targetDbName}`);

  // Try connecting to target DB first to see if it already exists
  let targetExists = false;
  const checkClient = createPostgresClient(targetUri);
  try {
    await checkClient.connect();
    targetExists = true;
    addLog(jobId, `Target database ${targetDbName} already exists.`);
  } catch (e: unknown) {
    // Database does not exist (code 3D000)
    const error = e as { code?: string; message?: string };
    if (error.code === "3D000") {
      addLog(
        jobId,
        `Target database ${targetDbName} does not exist. Attempting to create...`
      );
    } else {
      addLog(
        jobId,
        `Warning: Could not connect to target database to check existence: ${error.message}`
      );
      // We'll still try to create it via admin connection just in case
    }
  } finally {
    try {
      await checkClient.end();
    } catch (err) { }
  }

  if (!targetExists) {
    // Attempt to connect to a default database to create the target
    // We try 'postgres' first, then 'template1'
    const defaultDbs = ["postgres", "template1"];
    let connected = false;

    for (const db of defaultDbs) {
      const adminUri = buildUriWithoutDb(targetUri, db);
      const adminClient = createPostgresClient(adminUri);
      try {
        addLog(
          jobId,
          `Connecting to admin database '${db}' to create target...`
        );
        await adminClient.connect();
        await createDatabaseIfNotExists(adminClient, targetDbName, jobId);
        await adminClient.end();
        connected = true;
        break;
      } catch (e: unknown) {
        const error = e as { message?: string };
        addLog(
          jobId,
          `Failed to connect to admin database '${db}': ${error.message}`
        );
        try {
          await adminClient.end();
        } catch (err) { }
      }
    }

    if (!connected) {
      addLog(
        jobId,
        "Warning: Could not connect to any default database to create target. Migration might fail if database doesn't exist."
      );
    }
  }
};
