import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import net, { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

const findFreePort = (): Promise<number> =>
  new Promise((resolve) => {
    const server = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });

export interface IResponse {
  status: number;
  body: Record<string, unknown>;
}

export interface ITestServer {
  url: string;
  /** Where exports are written. */
  directory: string;
  /** Everything the server has printed so far. */
  output: () => string;
  post: (route: string, body: object, headers?: Record<string, string>) => Promise<IResponse>;
}

/** Runs the real server away from the project folder, so that it never loads its .env file. */
export const withServer = async (
  use: (server: ITestServer) => Promise<void>,
  env: Record<string, string> = {},
): Promise<void> => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "dbmover-server-"));
  const port = await findFreePort();
  const child = spawn(
    process.execPath,
    ["--import", require.resolve("tsx"), path.join(__dirname, "../src/index.ts")],
    {
      cwd: directory,
      env: {
        PATH: process.env.PATH,
        PORT: String(port),
        DOWNLOAD_STORAGE_DIR: directory,
        DB_MOVER_CENTRAL_TELEMETRY_URL: "http://127.0.0.1:9/disabled",
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (output += chunk));
  const exited = new Promise((resolve) => child.once("exit", resolve));

  // fetch does not allow setting the Host header.
  const post: ITestServer["post"] = (route, body, headers = {}) =>
    new Promise((resolve, reject) => {
      const request = http.request(
        { port, host: "127.0.0.1", path: route, method: "POST", headers: { "Content-Type": "application/json", ...headers } },
        (response) => {
          let text = "";
          response.on("data", (chunk) => (text += chunk));
          response.on("end", () => resolve({ status: response.statusCode ?? 0, body: JSON.parse(text) }));
        },
      );
      request.on("error", reject);
      request.end(JSON.stringify(body));
    });

  try {
    const url = `http://127.0.0.1:${port}`;
    while (!(await fetch(`${url}/health`).then((response) => response.ok, () => false))) {
      if (child.exitCode !== null) throw new Error("The server did not start");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await use({ url, post, directory, output: () => output });
  } finally {
    child.kill("SIGKILL");
    await exited;
    await rm(directory, { recursive: true, force: true });
  }
};
