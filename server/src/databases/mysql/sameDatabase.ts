import { randomUUID } from "crypto";
import mysql from "mysql2/promise";
import { turnsUp } from "../replica";
import { isFatalError } from "./connection";

const readIdentity = async (connection: mysql.Connection) => {
  const [rows] = await connection.query<mysql.RowDataPacket[]>(
    "SELECT DATABASE() AS name, @@lower_case_table_names AS foldsCase"
  );
  return { name: rows[0].name as string | null, foldsCase: Number(rows[0].foldsCase) !== 0 };
};

const isSameServerByLock = async (
  source: mysql.Connection,
  target: mysql.Connection
): Promise<boolean | null> => {
  const lock = `dbmover-${randomUUID()}`;
  try {
    const [taken] = await source.query<mysql.RowDataPacket[]>("SELECT GET_LOCK(?, 0) AS taken", [lock]);
    if (Number(taken[0].taken) !== 1) return null;
    try {
      const [holder] = await target.query<mysql.RowDataPacket[]>("SELECT IS_USED_LOCK(?) AS holder", [lock]);
      return holder[0].holder !== null;
    } finally {
      await source.query("SELECT RELEASE_LOCK(?)", [lock]);
    }
  } catch (error) {
    if (isFatalError(error)) throw error;
    return null;
  }
};

const isSameServerByUuid = async (
  source: mysql.Connection,
  target: mysql.Connection
): Promise<boolean> => {
  try {
    const read = async (connection: mysql.Connection) =>
      (await connection.query<mysql.RowDataPacket[]>("SELECT @@server_uuid AS id"))[0][0].id;
    return (await read(source)) === (await read(target));
  } catch (error) {
    if (isFatalError(error)) throw error;
    return false;
  }
};

const REPLICA_WAIT_MS = 5000;

/** Creates an empty table on the target and watches whether it turns up in the source. */
const isReplicaOf = async (source: mysql.Connection, target: mysql.Connection): Promise<boolean> => {
  const [rows] = await source.query<mysql.RowDataPacket[]>("SELECT @@global.read_only AS readOnly");
  if (Number(rows[0].readOnly) !== 1) return false;

  const probe = `dbmover_probe_${randomUUID().replace(/-/g, "")}`;
  await target.query(`CREATE TABLE ${probe} (id int)`);
  try {
    return await turnsUp(REPLICA_WAIT_MS, async () => {
      const [found] = await source.query<mysql.RowDataPacket[]>(`SHOW TABLES LIKE '${probe}'`);
      return found.length > 0;
    });
  } finally {
    await target.query(`DROP TABLE IF EXISTS ${probe}`);
  }
};

/**
 * Asks the servers instead of comparing addresses, since "localhost" and "127.0.0.1" reach the
 * same database: a lock taken through one connection shows up as held on the other only when both
 * talk to the same server. A read replica has locks of its own, but emptying the target would empty
 * the replica as well.
 */
export const isSameDatabase = async (
  source: mysql.Connection,
  target: mysql.Connection
): Promise<boolean> => {
  const [from, to] = await Promise.all([readIdentity(source), readIdentity(target)]);
  if (from.name === null || to.name === null) return false;
  const sameName = to.foldsCase
    ? from.name.toLowerCase() === to.name.toLowerCase()
    : from.name === to.name;
  if (!sameName) return false;
  const isSameServer =
    (await isSameServerByLock(source, target)) ?? (await isSameServerByUuid(source, target));
  return isSameServer || isReplicaOf(source, target);
};
