import { BSONSerializeOptions, MongoClient } from "mongodb";

const SYSTEM_DATABASES = ["admin", "local", "config"];

/**
 * Keeps BSON types that the driver would otherwise turn into plain JavaScript values, where a
 * double such as 1.0 or a small 64-bit integer comes back out as a 32-bit integer.
 */
export const EXACT_VALUES: BSONSerializeOptions = { promoteValues: false, bsonRegExp: true };

export const connectToMongo = async (uri: string) => {
  const client = new MongoClient(uri);
  await client.connect();
  return client;
};

export const getDatabaseName = (uri: string): string => {
  try {
    const url = new URL(uri);
    return url.pathname.replace(/^\//, "").split("?")[0];
  } catch {
    // The URL parser rejects connection strings that list several hosts.
    const parts = uri.split("/");
    return parts.length > 3 ? parts[3].split("?")[0] : "";
  }
};

/** The database named in the URI, or every user database when it names none. */
export const getDatabaseNames = async (client: MongoClient, uri: string): Promise<string[]> => {
  const name = getDatabaseName(uri);
  if (name) return [name];
  const { databases } = await client.db("admin").admin().listDatabases();
  return databases.map((database) => database.name).filter((n) => !SYSTEM_DATABASES.includes(n));
};

/**
 * Collection names are only unique within a database, and a job can span several, so a qualified
 * "db.collection" entry has to match too.
 */
export const createSelection = (selectedObjects?: string[]) => {
  const selected = selectedObjects?.length ? new Set(selectedObjects) : null;
  return (database: string, collection: string): boolean =>
    !collection.startsWith("system.") &&
    (!selected || selected.has(`${database}.${collection}`) || selected.has(collection));
};

export const verifyConnection = async (uri: string) => {
  let client: MongoClient | null = null;
  try {
    client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
    await client.connect();
    await client.db().command({ ping: 1 });
    return true;
  } catch (error) {
    console.error("Connection verification failed:", error);
    return false;
  } finally {
    if (client) await client.close();
  }
};
