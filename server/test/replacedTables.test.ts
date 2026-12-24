import { execute as executePostgres, withDatabasePair } from "./postgresHarness";
import { execute as executeMysql, withMysqlDatabasePair } from "./mysqlHarness";
import assert from "node:assert/strict";
import { test } from "node:test";
import { findReplacedTables } from "../src/services/replacedTables";

const TABLES = "CREATE TABLE users (id int); CREATE TABLE orders (id int); CREATE TABLE logs (id int);";
const REPLACED_NOTICE = "Notice: Replacing tables that already exist in the target: orders, users";

const pairs = [
  { dbType: "postgres", withPair: withDatabasePair, execute: executePostgres },
  { dbType: "mysql", withPair: withMysqlDatabasePair, execute: executeMysql },
] as const;

for (const { dbType, withPair, execute } of pairs) {
  test(`${dbType}: lists the target tables a copy would replace`, () =>
    withPair(TABLES, async ({ sourceUri, targetUri }) => {
      const connections = { dbType, sourceUri, targetUri };
      assert.deepEqual(await findReplacedTables(connections), []);
      await execute(targetUri, "CREATE TABLE users (id int); CREATE TABLE orders (id int); CREATE TABLE kept (id int);");
      assert.deepEqual(await findReplacedTables(connections), ["orders", "users"]);
      assert.deepEqual(await findReplacedTables({ ...connections, selectedObjects: ["users", "logs"] }), ["users"]);
    }));

  test(`${dbType}: nothing is replaced when the target database does not exist yet`, () =>
    withPair(TABLES, async ({ sourceUri, targetUri }) => {
      assert.deepEqual(await findReplacedTables({ dbType, sourceUri, targetUri: `${targetUri}_new` }), []);
      await assert.rejects(findReplacedTables({ dbType, sourceUri: `${sourceUri}_gone`, targetUri }));
    }));

  test(`${dbType}: the job log names the tables it replaces`, () =>
    withPair(TABLES, async ({ copy }) => {
      const first = await copy();
      assert.ok(!first.logs.some((line) => line.includes("Replacing")));
      const second = await copy(["users", "orders"]);
      assert.equal(second.status, "completed", second.error);
      assert.ok(second.logs.some((line) => line.includes(REPLACED_NOTICE)), second.logs.join("\n"));
    }));
}

test("postgres: a table with the same name in another schema is not replaced", () =>
  withDatabasePair(TABLES, async ({ sourceUri, targetUri }) => {
    await executePostgres(targetUri, "CREATE SCHEMA audit; CREATE TABLE audit.users (id int);");
    assert.deepEqual(await findReplacedTables({ dbType: "postgres", sourceUri, targetUri }), []);
  }));

test("refuses engines whose copies do not replace tables", () =>
  assert.rejects(
    findReplacedTables({ dbType: "redis", sourceUri: "redis://localhost", targetUri: "redis://localhost/1" }),
    /Unsupported database type/,
  ));
