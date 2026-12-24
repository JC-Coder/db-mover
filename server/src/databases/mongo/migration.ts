import { MongoClient, MongoError, MongoServerError } from "mongodb";
import { addLog, updateJob } from "../../lib/jobManager";
import {
  connectToMongo,
  createSelection,
  EXACT_VALUES,
  getDatabaseName,
  getDatabaseNames,
} from "./connection";
import {
  copyDocuments,
  copyIndexes,
  createWithSettings,
  ICollectionInfo,
} from "./copyCollection";

interface IPlannedCollection {
  database: string;
  info: ICollectionInfo;
}

const isView = ({ info }: IPlannedCollection): boolean => info.type === "view";

const planCollections = async (
  client: MongoClient,
  databases: string[],
  selectedObjects?: string[],
): Promise<IPlannedCollection[]> => {
  const isSelected = createSelection(selectedObjects);
  const planned: IPlannedCollection[] = [];
  for (const database of databases) {
    const collections: ICollectionInfo[] = await client
      .db(database)
      .listCollections({}, EXACT_VALUES)
      .toArray();
    for (const info of collections) {
      if (isSelected(database, info.name)) planned.push({ database, info });
    }
  }
  return planned;
};

export const runCopyMigration = async (
  jobId: string,
  sourceUri: string,
  targetUri: string,
  selectedObjects?: string[]
) => {
  let sourceClient: MongoClient | null = null;
  let targetClient: MongoClient | null = null;

  try {
    updateJob(jobId, { status: "running", progress: 0 });
    addLog(jobId, "Starting migration...");

    addLog(jobId, "Connecting to source database...");
    sourceClient = await connectToMongo(sourceUri);
    addLog(jobId, "Connected to source.");

    addLog(jobId, "Connecting to target database...");
    targetClient = await connectToMongo(targetUri);
    addLog(jobId, "Connected to target.");

    if (!getDatabaseName(sourceUri)) {
      addLog(jobId, "No source database specified. Listing all user databases...");
    }
    const databases = await getDatabaseNames(sourceClient, sourceUri);
    addLog(jobId, `Found ${databases.length} databases to migrate: ${databases.join(", ")}`);

    const isSelective = Boolean(selectedObjects?.length);
    if (isSelective) {
      addLog(jobId, `Selective migration enabled (${selectedObjects?.length} collections selected)`);
    }

    const planned = await planCollections(sourceClient, databases, selectedObjects);
    if (isSelective && planned.length === 0) {
      // An explicit selection that matches nothing means the selection is stale
      // (usually saved against a different source). Completing here would report
      // success for a migration that moved no data at all.
      throw new Error(
        "None of the selected collections exist in the source database. Re-open the selection and choose collections from this source."
      );
    }

    const targetDatabaseName = getDatabaseName(targetUri);
    const collectionErrors: string[] = [];
    let documentsCopied = 0;
    let collectionsProcessed = 0;

    const copyCollection = async ({ database, info }: IPlannedCollection): Promise<void> => {
      const label = `${database}.${info.name}`;
      const source = sourceClient!.db(database).collection(info.name);
      const targetDb = targetClient!.db(targetDatabaseName || database);
      addLog(jobId, `Processing [${label}] -> [${targetDb.databaseName}.${info.name}]`);

      const isCreated = await createWithSettings(targetDb, info);
      if (!isCreated) {
        addLog(jobId, `Notice: ${info.name} already exists on the target, so its settings were kept.`);
      }

      const result = await copyDocuments(
        source,
        targetDb.collection(info.name),
        // Documents can be older than the rule on their own collection. A rule that was
        // already on the target is respected.
        isCreated && Boolean(info.options?.validator),
        (copied) =>
          updateJob(jobId, {
            stats: { collections: collectionsProcessed, documents: documentsCopied + copied },
          }),
      );
      documentsCopied += result.copied;
      addLog(jobId, `Copied ${result.copied} documents from ${label}`);
      if (result.alreadyPresent > 0) {
        addLog(
          jobId,
          `Warning: ${result.alreadyPresent} documents from ${info.name} were not copied because the target already has documents with the same _id.`
        );
      }

      for (const failure of await copyIndexes(source, targetDb)) {
        addLog(jobId, `Warning: Could not create an index on ${info.name}. ${failure}`);
      }

      if (result.rejected > 0) {
        throw new Error(
          `${result.rejected} documents were rejected by the target (${result.reason})`
        );
      }
    };

    const copyView = async ({ database, info }: IPlannedCollection): Promise<void> => {
      const targetDb = targetClient!.db(targetDatabaseName || database);
      if (!(await createWithSettings(targetDb, info))) {
        addLog(jobId, `Warning: ${info.name} already exists on the target, so the view was not copied.`);
        return;
      }
      addLog(jobId, `Created view: ${database}.${info.name}`);
      const viewOn = info.options?.viewOn;
      if (!planned.some((other) => other.database === database && other.info.name === viewOn)) {
        addLog(jobId, `Warning: View ${info.name} reads from ${viewOn}, which is not part of this copy.`);
      }
    };

    const collectionsThenViews = [
      ...planned.filter((item) => !isView(item)),
      ...planned.filter(isView),
    ];
    for (const item of collectionsThenViews) {
      const label = `${item.database}.${item.info.name}`;
      try {
        await (isView(item) ? copyView(item) : copyCollection(item));
        addLog(jobId, `Finished: ${label}`);
      } catch (error: unknown) {
        // Anything but a refusal by the server, such as a lost connection, would fail
        // every remaining collection too.
        if (error instanceof MongoError && !(error instanceof MongoServerError)) throw error;
        const errorMessage = error instanceof Error ? error.message : String(error);
        addLog(jobId, `Error processing ${label}: ${errorMessage}`);
        collectionErrors.push(`${item.info.name}: ${errorMessage}`);
      }
      collectionsProcessed++;
      updateJob(jobId, {
        progress: (collectionsProcessed / planned.length) * 100,
        stats: { collections: collectionsProcessed, documents: documentsCopied },
      });
    }

    if (collectionErrors.length > 0) {
      throw new Error(
        `MongoDB migration finished with ${collectionErrors.length} collection errors: ${collectionErrors.join(" | ")}`
      );
    }

    addLog(jobId, "Migration completed successfully!");
    updateJob(jobId, { status: "completed", progress: 100 });
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    console.error("Migration failed:", error);
    addLog(jobId, `Error: ${errorMessage}`);
    updateJob(jobId, { status: "failed", error: errorMessage });
  } finally {
    if (sourceClient) await sourceClient.close();
    if (targetClient) await targetClient.close();
  }
};
