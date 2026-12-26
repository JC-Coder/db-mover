import { ServiceAccount } from "firebase-admin";
import { deleteApp } from "firebase-admin/app";
import { unlessAborted } from "../../lib/abort";
import { initializer } from "./helper";

const TIMEOUT_MS = 15000;
const PROBE_PATH = "dbmover-connection-check";

/**
 * The SDK never settles a read from a Realtime Database that does not exist, it only retries.
 * Over plain HTTP the server says so, and it does that before asking who we are.
 */
export const assertDatabaseExists = async (url: string): Promise<void> => {
  if (process.env.FIREBASE_DATABASE_EMULATOR_HOST) return;
  const response = await fetch(new URL(`/${PROBE_PATH}.json`, url), { signal: AbortSignal.timeout(TIMEOUT_MS) }).catch(
    // fetch only says "fetch failed" and keeps the reason in the cause.
    (error: Error) => Promise.reject((error as { cause?: unknown }).cause ?? error),
  );
  await response.body?.cancel();
  if (response.status === 404) throw new Error(`Realtime Database not found at "${new URL(url).host}"`);
};

export const verifyConnection = async (uri: string, credential: ServiceAccount, type = "rtdb"): Promise<void> => {
  const mode = type === "firestore" ? "firestore" : "rtdb";
  if (mode === "rtdb") await assertDatabaseExists(uri);

  const client = initializer({ url: uri, type: mode, credential, name: `verify-${Date.now()}` });
  const read = async (): Promise<void> => {
    if (mode === "firestore") {
      await client.firestore?.listCollections();
      return;
    }
    // A rejected key is only logged by the SDK, which then keeps retrying.
    if (!process.env.FIREBASE_DATABASE_EMULATOR_HOST) await client.app.options.credential?.getAccessToken();
    await client.database?.ref(PROBE_PATH).once("value");
  };

  try {
    await unlessAborted(read(), AbortSignal.timeout(TIMEOUT_MS));
  } finally {
    await client.firestore?.terminate().catch(() => undefined);
    await deleteApp(client.app).catch(() => undefined);
  }
};
