import mysql from "mysql2/promise";
import { EventEmitter } from "events";
import { Socket } from "net";
import { Readable } from "stream";
import { readRows } from "../../lib/rowStream";

export const connectToMysql = async (
  uri: string,
  options: mysql.ConnectionOptions = {},
): Promise<mysql.Connection> => {
  const connection = await mysql.createConnection({ uri, ...options });
  // A connection dropped while idle emits "error", which ends the process when nothing listens.
  // The next query on it still rejects, so the caller handles the failure.
  connection.on("error", (error: Error) =>
    console.error("MySQL connection lost:", error.message),
  );
  return connection;
};

export const verifyConnection = async (uri: string) => {
  let connection: mysql.Connection | null = null;
  try {
    connection = await connectToMysql(uri);
    await connection.query("SELECT 1");
    return true;
  } catch (error) {
    console.error("Connection verification failed:", error);
    return false;
  } finally {
    if (connection) await connection.end();
  }
};

interface IStreamingConnection {
  connection: EventEmitter & {
    stream: Socket;
    query: (options: mysql.QueryOptions) => { stream: () => Readable };
  };
}

/** Yields the rows of a query as the server sends them, without buffering the whole result. */
export async function* streamRows<TRow>(
  connection: mysql.Connection,
  options: mysql.QueryOptions,
): AsyncGenerator<TRow> {
  // Rejects up front on a closed connection, where a streamed query would never report it.
  await connection.ping();
  const { connection: core } = connection as unknown as IStreamingConnection;
  yield* readRows<TRow>(() => core.query(options).stream(), core);
}

/**
 * Closes a connection whose rows were not read to the end. destroy() alone only half-closes the
 * socket, so the server would keep the query and its table locks until its write timeout.
 */
export const abandonConnection = (connection: mysql.Connection): void => {
  connection.destroy();
  (connection as unknown as IStreamingConnection).connection.stream.destroy();
};

export const isFatalError = (error: unknown): boolean =>
  Boolean((error as { fatal?: boolean }).fatal);

/** Makes every read on this connection see the database as it was when this ran. */
export const startSnapshot = async (connection: mysql.Connection): Promise<void> => {
  await connection.query("SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ");
  await connection.query("START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY");
  await connection.query("SAVEPOINT read_table");
};

/**
 * Lets the source alter the tables read so far. Without this, an ALTER TABLE there waits until the
 * whole copy ends, and every query on that table waits behind it. mysqldump does the same.
 */
export const releaseTables = (connection: mysql.Connection) =>
  connection.query("ROLLBACK TO SAVEPOINT read_table");
