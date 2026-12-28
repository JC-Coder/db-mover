import "./env";
import { randomUUID } from "crypto";
import { Db, MongoClient } from "mongodb";
import { runCopyMigration } from "../src/databases/mongo/migration";
import { createJob, Job } from "../src/lib/jobManager";

const SOURCE_SERVER = process.env.TEST_MONGO_SOURCE_URL || "mongodb://127.0.0.1:27027";
const TARGET_SERVER = process.env.TEST_MONGO_TARGET_URL || "mongodb://127.0.0.1:27028";

export interface IMongoDatabasePair {
  source: Db;
  target: Db;
  sourceUri: string;
  copy: (selectedObjects?: string[], onStart?: (job: Job) => void) => Promise<Job>;
}

/** Documents as raw BSON, so that types and field order are part of the comparison. */
export const readRaw = async (db: Db, collection: string): Promise<string[]> => {
  const documents = await db.collection(collection).find({}, { raw: true }).toArray();
  return documents.map((document) => (document as unknown as Buffer).toString("hex")).sort();
};

/** Ends every open cursor on the database, as a failover or restart would. */
export const killCursors = async (db: Db): Promise<number> => {
  const operations = await db.client
    .db("admin")
    .aggregate([
      { $currentOp: { allUsers: true, idleCursors: true } },
      { $match: { type: "idleCursor", ns: { $regex: `^${db.databaseName}\\.` } } },
    ])
    .toArray();
  for (const { ns, cursor } of operations) {
    const collection = ns.slice(db.databaseName.length + 1);
    await db.command({ killCursors: collection, cursors: [cursor.cursorId] });
  }
  return operations.length;
};

/** Runs `use` against a fresh, isolated source and target database, then drops both. */
export const withMongoDatabasePair = async (
  use: (pair: IMongoDatabasePair) => Promise<void>,
): Promise<void> => {
  const name = `dbmover_test_${randomUUID().replace(/-/g, "")}`;
  const sourceClient = await MongoClient.connect(SOURCE_SERVER);
  const targetClient = await MongoClient.connect(TARGET_SERVER);
  const source = sourceClient.db(name);
  const target = targetClient.db(name);
  const sourceUri = `${SOURCE_SERVER}/${name}`;
  try {
    await use({
      source,
      target,
      sourceUri,
      copy: async (selectedObjects, onStart) => {
        const job = createJob("copy", "mongodb");
        onStart?.(job);
        await runCopyMigration(job.id, sourceUri, `${TARGET_SERVER}/${name}`, selectedObjects);
        return job;
      },
    });
  } finally {
    await source.dropDatabase();
    await target.dropDatabase();
    await sourceClient.close();
    await targetClient.close();
  }
};
