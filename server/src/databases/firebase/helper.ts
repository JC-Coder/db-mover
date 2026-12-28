import { cert, initializeApp, App, Credential, ServiceAccount } from "firebase-admin/app";
import { Database, getDatabase } from "firebase-admin/database";
import { Firestore, getFirestore } from "firebase-admin/firestore";

// rtdb: Realtime Database
// firestore: Firestore Database
export type FirebaseMode = "rtdb" | "firestore";

export interface IInitializeApp {
  app: App;
  database?: Database;
  firestore?: Firestore;
}

export interface IInitializerParams {
  type?: FirebaseMode; /* for rtdb */
  url?: string;
  credential: ServiceAccount;
  name: string;
}

export const createCredential = ({ projectId, clientEmail, privateKey }: ServiceAccount): Credential =>
  cert({ projectId, clientEmail, privateKey });

let appCount = 0;

export const initializer = ({ type, url, credential, name, }: IInitializerParams): IInitializeApp => {
  const app = initializeApp(
    {
      credential: createCredential(credential),
      ...(type === "rtdb" && {
        databaseURL: url,
      }),
    },
    // Firebase refuses a second app with the same name, and callers name theirs after the time.
    `${name}-${++appCount}`,
  );

  return {
    app,
    ...(type === "rtdb" && {
      database: getDatabase(app),
    }),
    ...(type === "firestore" && {
      firestore: getFirestore(app),
    }),
  };
};
