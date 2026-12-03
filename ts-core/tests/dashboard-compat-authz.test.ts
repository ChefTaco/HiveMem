import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { signToken } from "../src/auth.js";
import { createHiveMemServer, dashboardRequiredScope } from "../src/server.js";
import { InMemoryHiveMemStore } from "../src/store.js";

const jwtSecret = "c".repeat(64);
const token = (sub: string, scope: string, role = "agent") => signToken(jwtSecret, { sub, role, scope, exp: Math.floor(Date.now() / 1000) + 600 });
const cookie = (value: string) => ({ cookie: "hivemem_dash=" + encodeURIComponent(value), "content-type": "application/json" });

async function withServer(run: (base: string) => Promise<void>): Promise<void> {
  const server = createHiveMemServer({ jwtSecret, store: new InMemoryHiveMemStore() });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try { await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`); }
  finally { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
}

test("compatibility routes without a /v1 twin still need a scope", async () => {
  await withServer(async (base) => {
    const narrow = cookie(token("fixture-narrow", "sessions:read"));
    const reader = cookie(token("fixture-reader", "memories:read"));
    const search = { method: "POST", body: JSON.stringify({ query: "anything" }) };
    assert.equal((await fetch(base + "/dashboard/api/search/explain", { ...search, headers: narrow })).status, 403);
    assert.equal((await fetch(base + "/dashboard/api/memory-options", { headers: narrow })).status, 403);
    assert.equal((await fetch(base + "/dashboard/api/command-palette", { headers: narrow })).status, 403);
    assert.equal((await fetch(base + "/dashboard/api/search/explain", { ...search, headers: reader })).status, 200);
    assert.equal((await fetch(base + "/dashboard/api/memory-options", { headers: reader })).status, 200);
    assert.equal((await fetch(base + "/dashboard/api/command-palette", { headers: reader })).status, 200);
  });
});

test("a compatibility route no scope covers is refused, never served unscoped", () => {
  assert.equal(dashboardRequiredScope("POST", "/dashboard/api/search/explain"), "memories:read");
  assert.equal(dashboardRequiredScope("DELETE", "/dashboard/api/memories/fixture-id"), "memories:write");
  assert.equal(dashboardRequiredScope("POST", "/dashboard/api/context/preview"), "context:read");
  assert.equal(dashboardRequiredScope("GET", "/dashboard/api/not-a-route"), null);
  assert.equal(dashboardRequiredScope("PUT", "/dashboard/api/search/explain"), null);
});

test("mutations through compatibility routes reach the audit export; reads do not", async () => {
  await withServer(async (base) => {
    const writer = cookie(token("fixture-writer", "memories:read memories:write"));
    const admin = { authorization: "Bearer " + token("fixture-admin", "admin:all", "admin") };
    const created = await fetch(base + "/dashboard/api/memories", { method: "POST", headers: writer,
      body: JSON.stringify({ content: "Fixture note written through the compatibility route.", type: "episodic", scope: "private" }) });
    assert.equal(created.status, 201);
    const id = (await created.json() as { id: string }).id;
    assert.equal((await fetch(base + "/dashboard/api/search/explain", { method: "POST", headers: writer, body: JSON.stringify({ query: "fixture" }) })).status, 200);
    assert.equal((await fetch(base + "/dashboard/api/context/preview", { method: "POST", headers: writer, body: JSON.stringify({ query: "fixture" }) })).status, 403);
    assert.equal((await fetch(base + "/dashboard/api/memories/" + id, { method: "DELETE", headers: writer })).status, 200);
    const page = await (await fetch(base + "/v1/audit/export", { headers: admin })).json() as { data: Array<{ action: string; actor: { id: string }; target?: { type: string; id?: string }; details: Record<string, unknown> }> };
    const own = page.data.filter((record) => record.actor.id === "fixture-writer" && record.details.native_kind === "api.mutation");
    assert.deepEqual(own.map((record) => [record.action, record.details.method, record.details.path, record.target?.id]), [
      ["memory.create", "POST", "/dashboard/api/memories", undefined],
      ["memory.delete", "DELETE", "/dashboard/api/memories/" + id, id],
    ]);
  });
});
