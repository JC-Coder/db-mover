import mysql from "mysql2/promise";
import { streamRows } from "./connection";

const PROGRESS_INTERVAL_MS = 250;

const BINARY_TYPES = new Set([
  "binary", "varbinary", "tinyblob", "blob", "mediumblob", "longblob", "bit", "vector",
  "geometry", "point", "linestring", "polygon", "multipoint", "multilinestring",
  "multipolygon", "geomcollection", "geometrycollection",
]);

interface IColumn {
  name: string;
  type: string;
}

type RawValue = string | Buffer | null;

const readWritableColumns = async (
  connection: mysql.Connection,
  tableName: string
): Promise<IColumn[]> => {
  const [rows] = await connection.query<mysql.RowDataPacket[]>(
    `SELECT COLUMN_NAME AS name, DATA_TYPE AS type, EXTRA AS extra
     FROM information_schema.columns
     WHERE table_schema = DATABASE() AND table_name = ?
     ORDER BY ordinal_position`,
    [tableName]
  );
  // DEFAULT_GENERATED marks an expression default, which is an ordinary writable column.
  return rows
    .filter((row) => !/\b(VIRTUAL|STORED|PERSISTENT) GENERATED\b/i.test(row.extra))
    .map((row) => ({ name: row.name, type: String(row.type).toLowerCase() }));
};

const selectExpression = ({ name, type }: IColumn): string => {
  const column = mysql.escapeId(name, true);
  // MySQL prints FLOAT with six digits; as a double it prints every digit it stores.
  return type === "float" ? `${column} + 0E0 AS ${column}` : column;
};

/**
 * Streams one table through a single SELECT, so concurrent writes cannot shift rows between pages.
 * Values travel as the server's own text or raw bytes and are never converted to JavaScript
 * numbers, dates or objects.
 *
 * If this rejects, the source connection may still hold unread rows and must be replaced.
 */
export const copyTableRows = async (
  sourceConnection: mysql.Connection,
  targetConnection: mysql.Connection,
  tableName: string,
  maxInsertBytes: number,
  onProgress: (rows: number) => void,
  signal?: AbortSignal
): Promise<number> => {
  const columns = await readWritableColumns(sourceConnection, tableName);
  const binaryColumns = new Set(
    columns.filter(({ type }) => BINARY_TYPES.has(type)).map(({ name }) => name)
  );
  const tableRef = mysql.escapeId(tableName, true);
  const insertPrefix = `INSERT INTO ${tableRef} (${columns
    .map(({ name }) => mysql.escapeId(name, true))
    .join(", ")}) VALUES `;

  const rows = streamRows<RawValue[]>(sourceConnection, {
    sql: `SELECT ${columns.map(selectExpression).join(", ")} FROM ${tableRef}`,
    rowsAsArray: true,
    typeCast: (field) =>
      binaryColumns.has(field.name) ? field.buffer() : field.string("utf8"),
  });

  let copied = 0;
  let reportedAt = Date.now();
  let batch: string[] = [];
  let batchBytes = 0;

  const flush = async () => {
    signal?.throwIfAborted();
    if (batch.length === 0) return;
    await targetConnection.query(insertPrefix + batch.join(","));
    copied += batch.length;
    batch = [];
    batchBytes = 0;
    if (Date.now() - reportedAt >= PROGRESS_INTERVAL_MS) {
      reportedAt = Date.now();
      onProgress(copied);
    }
  };

  for await (const row of rows) {
    const tuple = `(${row.map((value) => mysql.escape(value)).join(",")})`;
    const tupleBytes = Buffer.byteLength(tuple);
    if (batchBytes + tupleBytes > maxInsertBytes) await flush();
    batch.push(tuple);
    batchBytes += tupleBytes;
  }
  await flush();
  return copied;
};
