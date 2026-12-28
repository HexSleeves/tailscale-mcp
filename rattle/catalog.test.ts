import { test } from "bun:test";
import assert from "node:assert/strict";
import { catalogJson } from "../scripts/rattle-catalog.js";
import catalog from "./src/catalog.json";

test("Rattle discovery matches the TypeScript server's public MCP catalog", async () => {
  assert.deepEqual(catalog, JSON.parse(await catalogJson()));
});
