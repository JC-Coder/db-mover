import { Client, types } from 'pg';
import QueryStream from 'pg-query-stream';
import archiver from 'archiver';
import { appendJsonRows, finalizeArchive } from '../../lib/archive';
import { readRows } from '../../lib/rowStream';
import { displayName, qualify } from './names';
import { readSkippedSchemas } from './skippedSchemas';
import { closeQuietly, openSource } from './source';
import { readsOwnRowsOnly, readTables, selectTables } from './tables';
import { logError } from "../../lib/logError";

const DATE_TYPES = new Set([1082, 1114, 1184]);
const DATE_ARRAY_TYPES = new Set([1182, 1115, 1185]);
const TEXT_ARRAY_TYPE = 1009;

const toIsoText = (value: string): string =>
  value.replace(
    /^(\d+-\d\d-\d\d) (\d\d:\d\d:\d\d(?:\.\d+)?)([+-]\d\d)?/,
    (_match, date: string, time: string, offset?: string) =>
      `${date}T${time}${offset ? `${offset}:00` : ""}`
  );

/** Keeps dates as text: a JS Date drops microseconds and cannot hold infinity. */
const getExportTypeParser = (oid: number, format?: "text" | "binary"): unknown => {
  if (DATE_TYPES.has(oid)) return toIsoText;
  if (DATE_ARRAY_TYPES.has(oid)) {
    const parseArray = types.getTypeParser(TEXT_ARRAY_TYPE as never) as (value: string) => Array<string | null>;
    return (value: string) =>
      parseArray(value).map((item) => (item === null ? null : toIsoText(item)));
  }
  return types.getTypeParser(oid, format as "text");
};

export const runDownload = async (
  sourceUri: string,
  archive: archiver.Archiver,
  selectedObjects?: string[]
) => {
  let client: Client | null = null;

  try {
    client = await openSource(sourceUri, null, {
      types: { getTypeParser: getExportTypeParser as typeof types.getTypeParser },
    });
    await client.query("SET LOCAL TIME ZONE 'UTC'");
    await client.query("SET LOCAL datestyle = 'ISO'");

    const skipped = await readSkippedSchemas(client);
    const tables = selectTables(await readTables(client, [...skipped.keys()]), selectedObjects);
    const exported = new Set(tables.map((table) => table.oid));

    for (const table of tables) {
      // The file of a partitioned table already holds the rows of its partitions.
      if (table.isPartition && table.parents.some((parent) => exported.has(parent))) continue;

      const connection = client;
      const only = readsOwnRowsOnly(table, exported) ? "ONLY " : "";
      const rows = readRows(
        () => connection.query(new QueryStream(`SELECT * FROM ${only}${qualify(table)}`)),
        connection
      );
      appendJsonRows(archive, `${displayName(table)}.json`, rows);
    }

    await finalizeArchive(archive);
  } catch (e) {
    logError("Download error", e);
    // Don't destroy archive here - let the adapter handle it
    // Just ensure client is closed
    throw e;
  } finally {
    await closeQuietly(client);
  }
};
