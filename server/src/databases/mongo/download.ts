import archiver from "archiver";
import { BSON, Collection, MongoClient } from "mongodb";
import { appendJsonRows, finalizeArchive } from "../../lib/archive";
import { connectToMongo, createSelection, EXACT_VALUES, getDatabaseNames } from "./connection";
import { logError } from "../../lib/logError";

/** Yields documents as canonical Extended JSON, which mongoimport reads back with every type intact. */
async function* readExtendedJson(collection: Collection): AsyncGenerator<unknown> {
  for await (const document of collection.find({}, EXACT_VALUES)) {
    yield BSON.EJSON.serialize(document, { relaxed: false });
  }
}

export const runDownload = async (
  sourceUri: string,
  archive: archiver.Archiver,
  selectedObjects?: string[]
) => {
  let client: MongoClient | null = null;

  try {
    client = await connectToMongo(sourceUri);
    const isSelected = createSelection(selectedObjects);
    let exportedCollections = 0;

    for (const dbName of await getDatabaseNames(client, sourceUri)) {
      const db = client.db(dbName);
      for (const { name } of await db.listCollections().toArray()) {
        if (!isSelected(dbName, name)) continue;
        exportedCollections++;
        // The database is part of the path because names can repeat across databases.
        appendJsonRows(archive, `${dbName}/${name}.json`, readExtendedJson(db.collection(name)));
      }
    }

    if (selectedObjects?.length && exportedCollections === 0) {
      throw new Error(
        "None of the selected collections exist in the source database. Re-open the selection and choose collections from this source."
      );
    }

    await finalizeArchive(archive);
  } catch (e) {
    logError("Download error", e);
    // Don't destroy archive here - let the adapter handle it
    throw e;
  } finally {
    if (client) {
      try {
        await client.close();
      } catch (closeError) {
        logError("Error closing client", closeError);
      }
    }
  }
};
