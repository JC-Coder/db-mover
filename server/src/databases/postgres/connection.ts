import { Client, ClientConfig } from "pg";

export const quoteIdentifier = (name: string): string => `"${name.replace(/"/g, '""')}"`;

/**
 * pg verifies the certificate for `sslmode=require`, while libpq (psql, pg_dump) only encrypts.
 * Providers with self-signed certificates hand out `require` URLs that would otherwise fail here.
 */
const withLibpqTlsMode = (uri: string): string =>
  /[?&]sslmode=require(&|$)/.test(uri) ? `${uri}&uselibpqcompat=true` : uri;

export const createPostgresClient = (uri: string, config: ClientConfig = {}): Client => {
  const client = new Client({ connectionString: withLibpqTlsMode(uri), ...config });
  // A dropped connection emits "error", which ends the whole process when nothing listens.
  // The running query still rejects, so the caller handles the failure.
  client.on("error", (error) => console.error("PostgreSQL connection lost:", error.message));
  return client;
};

export const connectToPostgres = async (uri: string) => {
  const client = createPostgresClient(uri);
  await client.connect();
  return client;
};

export const verifyConnection = async (uri: string) => {
  let client: Client | null = null;
  try {
    client = createPostgresClient(uri, { connectionTimeoutMillis: 5000 });
    await client.connect();
    await client.query("SELECT 1");
    return true;
  } catch (error) {
    console.error("Connection verification failed:", error);
    return false;
  } finally {
    if (client) await client.end();
  }
};
