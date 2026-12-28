import { Client, ClientConfig } from "pg";
import { logError } from "../../lib/logError";

export const quoteIdentifier = (name: string): string => `"${name.replace(/"/g, '""')}"`;

/**
 * pg verifies the certificate for `sslmode=require`, while libpq (psql, pg_dump) only encrypts.
 * Providers with self-signed certificates hand out `require` URLs that would otherwise fail here.
 */
const withLibpqTlsMode = (uri: string): string =>
  /[?&]sslmode=require(&|$)/.test(uri) ? `${uri}&uselibpqcompat=true` : uri;

export const createPostgresClient = (uri: string, config: ClientConfig = {}): Client => {
  const client = new Client({
    connectionString: withLibpqTlsMode(uri),
    connectionTimeoutMillis: 30000,
    ...config,
  });
  // A dropped connection emits "error", which ends the whole process when nothing listens.
  // The running query still rejects, so the caller handles the failure.
  client.on("error", (error) => logError("PostgreSQL connection lost", error));
  return client;
};

export const connectToPostgres = async (uri: string) => {
  const client = createPostgresClient(uri);
  await client.connect();
  return client;
};

export const verifyConnection = async (uri: string) => {
  const client = createPostgresClient(uri, { connectionTimeoutMillis: 10000 });
  try {
    await client.connect();
    await client.query("SELECT 1");
  } finally {
    await client.end();
  }
};
