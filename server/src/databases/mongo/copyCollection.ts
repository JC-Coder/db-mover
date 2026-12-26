import { Collection, Db, Document, MongoBulkWriteError, MongoServerError } from "mongodb";
import { EXACT_VALUES } from "./connection";

const BATCH_SIZE = 1000;
const UNAUTHORIZED = 13;
const DUPLICATE_KEY = 11000;

export interface ICollectionInfo {
  name: string;
  type?: string;
  options?: Document;
}

export interface ICopyResult {
  copied: number;
  alreadyPresent: number;
  rejected: number;
  reason?: string;
}

/** Creates a collection or view with the source's settings. Returns false if the name is taken. */
export const createWithSettings = async (target: Db, info: ICollectionInfo): Promise<boolean> => {
  const exists = await target.listCollections({ name: info.name }, { nameOnly: true }).hasNext();
  if (exists) return false;
  await target.command({ create: info.name, ...info.options });
  return true;
};

const isDuplicateId = (code: number, message = ""): boolean =>
  code === DUPLICATE_KEY && /index: _id_(\s|$)|dup key: \{ _id: /.test(message);

const insertBatch = async (
  target: Collection,
  documents: Document[],
  bypassDocumentValidation: boolean,
  result: ICopyResult,
): Promise<void> => {
  try {
    const { insertedCount } = await target.insertMany(documents, {
      ordered: false,
      bypassDocumentValidation,
    });
    result.copied += insertedCount;
  } catch (error) {
    if (!(error instanceof MongoBulkWriteError)) throw error;
    const writeErrors = [error.writeErrors].flat();
    if (writeErrors.length === 0) throw error;
    result.copied += error.insertedCount;
    for (const { code, errmsg } of writeErrors) {
      if (isDuplicateId(code, errmsg)) {
        result.alreadyPresent += 1;
      } else {
        result.rejected += 1;
        result.reason ??= errmsg;
      }
    }
  }
};

/** Copies every document, counting the ones the target did not store instead of hiding them. */
export const copyDocuments = async (
  source: Collection,
  target: Collection,
  bypassValidation: boolean,
  onProgress: (copied: number) => void,
  signal?: AbortSignal,
): Promise<ICopyResult> => {
  const result: ICopyResult = { copied: 0, alreadyPresent: 0, rejected: 0 };
  const cursor = source.find({}, { ...EXACT_VALUES, batchSize: BATCH_SIZE });
  let bypass = bypassValidation;
  try {
    while (await cursor.hasNext()) {
      signal?.throwIfAborted();
      // One server reply at a time, which MongoDB caps at 16 MB however large the documents are.
      const documents = cursor.readBufferedDocuments();
      try {
        await insertBatch(target, documents, bypass, result);
      } catch (error) {
        // The plain readWrite role may not bypass validation, so only then apply the rule.
        if (!bypass || !(error instanceof MongoServerError) || error.code !== UNAUTHORIZED) throw error;
        bypass = false;
        await insertBatch(target, documents, bypass, result);
      }
      onProgress(result.copied);
    }
  } finally {
    await cursor.close();
  }
  if (bypassValidation && !bypass && result.rejected > 0) {
    result.reason += ". To copy documents that break the collection's own validation rule, give the target user the dbAdmin role";
  }
  return result;
};

/** Creates the source's indexes, and returns a message for each one the target refused. */
export const copyIndexes = async (source: Collection, target: Db): Promise<string[]> => {
  const failures: string[] = [];
  for (const { ns: _ns, ...index } of await source.listIndexes(EXACT_VALUES).toArray()) {
    if (index.name === "_id_" || index.clustered) continue;
    try {
      await target.command({ createIndexes: source.collectionName, indexes: [index] });
    } catch (error) {
      if (!(error instanceof MongoServerError)) throw error;
      failures.push(`${index.name}: ${error.message}`);
    }
  }
  return failures;
};
