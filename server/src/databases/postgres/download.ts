import { Client, types } from 'pg';
import { createPostgresClient } from './connection';
import archiver from 'archiver';
import { appendJsonRows, finalizeArchive } from '../../lib/archive';
import { readRows } from '../../lib/rowStream';

const getDbName = (uri: string): string => {
  try {
    const url = new URL(uri);
    return url.pathname.replace(/^\//, '').split('?')[0];
  } catch (e) {
    const match = uri.match(/\/\/(?:[^@]+@)?[^\/]+\/([^?]+)/);
    return match ? match[1] : '';
  }
};

import QueryStream from "pg-query-stream";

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
    client = createPostgresClient(sourceUri, {
      types: { getTypeParser: getExportTypeParser as typeof types.getTypeParser },
    });
    await client.connect();
    await client.query("SET TIME ZONE 'UTC'");
    await client.query("SET datestyle = 'ISO'");
    // Fail when policies hide rows from this user, instead of exporting only the rest.
    await client.query("SET row_security = off");

    // Get list of tables
    const tablesResult = await client.query(`
      SELECT table_name 
      FROM information_schema.tables 
      WHERE table_schema = 'public' 
      AND table_type = 'BASE TABLE'
      ORDER BY table_name
    `);

    let tables = tablesResult.rows.map((row) => row.table_name as string);
    if (selectedObjects && selectedObjects.length > 0) {
      const selectedSet = new Set(selectedObjects);
      tables = tables.filter((t) => selectedSet.has(t));
      if (tables.length === 0) {
        throw new Error(
          "None of the selected tables exist in the source database. Re-open the selection and choose tables from this source."
        );
      }
    }

    for (const tableName of tables) {
      const connection = client;
      const rows = readRows(
        () => connection.query(new QueryStream(`SELECT * FROM "${tableName}"`)),
        connection
      );

      appendJsonRows(archive, `${tableName}.json`, rows);
    }

    await finalizeArchive(archive);
  } catch (e) {
    console.error('Download error:', e);
    // Don't destroy archive here - let the adapter handle it
    // Just ensure client is closed
    throw e;
  } finally {
    if (client) {
      try {
        await client.end();
      } catch (closeError) {
        // Ignore close errors
        console.warn('Error closing client:', closeError);
      }
    }
  }
};
