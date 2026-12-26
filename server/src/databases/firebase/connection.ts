import { ServiceAccount } from "firebase-admin";
import { deleteApp } from "firebase-admin/app";
import { unlessAborted } from "../../lib/abort";
import { createCredential, initializer } from "./helper";

const TIMEOUT_MS = 15000;
const PROBE_PATH = "dbmover-connection-check";

/**
 * The SDK never settles a read from a Realtime Database that does not exist or that the key cannot
 * open, it only retries. Over plain HTTP the server says so.
 */
export const assertDatabaseAccess = async (url: string, credential: ServiceAccount): Promise<void> => {
  if (process.env.FIREBASE_DATABASE_EMULATOR_HOST) return;
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  const { host } = new URL(url);
  const probe = async (headers?: Record<string, string>): Promise<number> => {
    const response = await fetch(new URL(`/${PROBE_PATH}.json`, url), { headers, signal }).catch(
      // fetch only says "fetch failed" and keeps the reason in the cause.
      (error: Error) => Promise.reject((error as { cause?: unknown }).cause ?? error),
    );
    await response.body?.cancel();
    return response.status;
  };

  if ((await probe()) === 404) throw new Error(`Realtime Database not found at "${host}"`);
  const { access_token } = await unlessAborted(createCredential(credential).getAccessToken(), signal);
  if ([401, 403].includes(await probe({ Authorization: `Bearer ${access_token}` }))) {
    throw new Error(`Permission denied: this key has no access to the Realtime Database at "${host}"`);
  }
};

export const verifyConnection = async (uri: string, credential: ServiceAccount, type = "rtdb"): Promise<void> => {
  const mode = type === "firestore" ? "firestore" : "rtdb";
  if (mode === "rtdb") await assertDatabaseAccess(uri, credential);

  const client = initializer({ url: uri, type: mode, credential, name: `verify-${Date.now()}` });
  const read = async (): Promise<void> => {
    if (mode === "firestore") {
      await client.firestore?.listCollections();
      return;
    }
    await client.database?.ref(PROBE_PATH).once("value");
  };

  try {
    await unlessAborted(read(), AbortSignal.timeout(TIMEOUT_MS));
  } finally {
    await client.firestore?.terminate().catch(() => undefined);
    await deleteApp(client.app).catch(() => undefined);
  }
};
