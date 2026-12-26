import "./env";
import assert from "node:assert/strict";
import net, { AddressInfo } from "node:net";
import tls from "node:tls";
import { test } from "node:test";
import { getDatabaseAdapter, DatabaseType } from "../src/databases";
import { isPrivateAddress, withPublicNetworkOnly } from "../src/lib/privateNetwork";

const PRIVATE = [
  "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254",
  "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255", "168.63.129.16",
  "::1", "::", "fe80::1", "fe80::1%en0", "fd00:ec2::254", "ff02::1", "::ffff:127.0.0.1", "::ffff:a00:1",
  "64:ff9b::7f00:1", "2002:7f00:1::",
];
const PUBLIC = ["8.8.8.8", "172.15.0.1", "172.32.0.1", "100.128.0.1", "192.167.1.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"];

test("tells private addresses from public ones", () => {
  assert.deepEqual(PRIVATE.filter((address) => !isPrivateAddress(address)), []);
  assert.deepEqual(PUBLIC.filter(isPrivateAddress), []);
});

const outcome = (socket: net.Socket): Promise<string> =>
  new Promise((resolve) => {
    socket.once("connect", () => resolve("connected"));
    socket.once("error", (error) => resolve(error.message));
  }).then((result) => {
    socket.destroy();
    return result as string;
  });

test("refuses private targets however they are written", async () => {
  const server = net.createServer((socket) => socket.on("error", () => undefined)).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const attempts: Array<() => net.Socket> = [
      () => net.connect(port, "127.0.0.1"),
      () => net.connect({ port, host: "localhost" }),
      () => net.connect({ port }),
      () => net.connect({ port, host: "2130706433" }),
      () => net.connect({ port, host: "::ffff:127.0.0.1" }),
      () => new net.Socket().connect(port, "127.0.0.1"),
      () => new net.Socket().connect(port),
      () => net.connect("/var/run/docker.sock"),
      () => net.connect({ path: "/var/run/docker.sock" }),
      () => tls.connect({ port, host: "127.0.0.1" }),
    ];
    for (const attempt of attempts) {
      const result = await withPublicNetworkOnly(() => outcome(attempt()));
      assert.match(result, /private or local network/, attempt.toString());
    }
    assert.equal(await outcome(net.connect(port, "127.0.0.1")), "connected");
  } finally {
    server.close();
  }
});

test("still refuses after the job has moved on to timers and promises", async () => {
  const result = await withPublicNetworkOnly(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    return outcome(net.connect(80, "10.0.0.1"));
  });
  assert.match(result, /private or local network/);
});

const LOCAL_DATABASES: Array<[DatabaseType, string]> = [
  ["postgres", process.env.TEST_PG_SOURCE_URL || "postgresql://dbmover:dbmover@localhost:5442/source_db"],
  ["mysql", process.env.TEST_MYSQL_SOURCE_URL || "mysql://root:dbmover@127.0.0.1:3316"],
  ["mongodb", process.env.TEST_MONGO_SOURCE_URL || "mongodb://127.0.0.1:27027"],
  ["redis", process.env.TEST_REDIS_SOURCE_URL || "redis://127.0.0.1:6389"],
];

for (const [dbType, uri] of LOCAL_DATABASES) {
  test(`${dbType}: the driver cannot reach a private address`, async () => {
    const adapter = getDatabaseAdapter(dbType);
    await adapter.verifyConnection(uri);
    await assert.rejects(withPublicNetworkOnly(() => adapter.verifyConnection(uri)), /private or local network/);
  });
}
