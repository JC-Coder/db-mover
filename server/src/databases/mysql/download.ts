import mysql from "mysql2/promise";
import archiver from "archiver";
import { appendJsonRows, finalizeArchive } from "../../lib/archive";
import { abandonConnection, connectToMysql, isFatalError, startSnapshot, streamRows } from "./connection";
import { logError } from "../../lib/logError";

const getDbName = (uri: string): string => {
  try {
    const url = new URL(uri);
    return url.pathname.replace(/^\//, "").split("?")[0];
  } catch (e) {
    const match = uri.match(/\/\/(?:[^@]+@)?[^\/]+\/([^?]+)/);
    return match ? match[1] : "";
  }
};

/** Keeps dates as text: a JS Date drops microseconds and cannot hold zero dates. */
const exportTypeCast: mysql.TypeCast = (field, next) => {
  if (!["TIMESTAMP", "DATETIME", "DATE", "NEWDATE"].includes(field.type)) return next();
  const value = field.string();
  if (value === null) return null;
  const iso = value.replace(" ", "T");
  return field.type === "TIMESTAMP" ? `${iso}+00:00` : iso;
};

export const runDownload = async (
  sourceUri: string,
  archive: archiver.Archiver,
  selectedObjects?: string[],
) => {
  let connection: mysql.Connection | null = null;

  try {
    connection = await connectToMysql(sourceUri, {
      // Integers beyond 2^53 become strings instead of being rounded.
      supportBigNumbers: true,
      typeCast: exportTypeCast,
    });
    await connection.query("SET SESSION time_zone = '+00:00', net_write_timeout = 3600");

    const sourceDbName = getDbName(sourceUri);
    if (sourceDbName) {
      await connection.query(`USE ${mysql.escapeId(sourceDbName)}`);
    }

    try {
      await startSnapshot(connection);
    } catch (error) {
      if (isFatalError(error)) throw error;
      logError("Could not read the export as of a single moment", error);
    }

    // Get list of tables
    const [tables] =
      await connection.query<mysql.RowDataPacket[]>("SHOW TABLES");

    const tableKey = `Tables_in_${sourceDbName || "database"}`;
    let tablesList = tables.map((row) => row[tableKey] as string);

    if (selectedObjects && selectedObjects.length > 0) {
      const selectedSet = new Set(selectedObjects);
      tablesList = tablesList.filter((t) => selectedSet.has(t));
      if (tablesList.length === 0) {
        throw new Error(
          "None of the selected tables exist in the source database. Re-open the selection and choose tables from this source."
        );
      }
    }

    if (tablesList.length === 0) {
      // Create empty manifest if no tables
      archive.append(Buffer.from(JSON.stringify({ tables: [] }, null, 2)), {
        name: "_manifest.json",
      });
    }

    for (const tableName of tablesList) {
      const rows = streamRows(connection, {
        sql: `SELECT * FROM ${mysql.escapeId(tableName, true)}`,
      });

      appendJsonRows(archive, `${tableName}.json`, rows);
    }

    await finalizeArchive(archive);
    await connection.end();
  } catch (e) {
    logError("Download error", e);
    // The adapter destroys the archive. A clean end() would wait for rows nobody reads.
    if (connection) abandonConnection(connection);
    throw e;
  }
};
