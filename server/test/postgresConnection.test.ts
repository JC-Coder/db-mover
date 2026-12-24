import "./env";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createPostgresClient } from "../src/databases/postgres/connection";

const tlsFor = (query: string) =>
  (createPostgresClient(`postgresql://u:p@db.example.com/app${query}`) as unknown as { ssl: unknown }).ssl;

test("sslmode=require encrypts without verifying the certificate, like psql", () => {
  assert.deepEqual(tlsFor("?sslmode=require"), { rejectUnauthorized: false });
});

test("sslmode=verify-full still verifies the certificate", () => {
  assert.deepEqual(tlsFor("?sslmode=verify-full"), {});
});

test("a connection string without sslmode is unchanged", () => {
  assert.equal(tlsFor(""), false);
});
