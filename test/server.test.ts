import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MapSocketClient } from "../src/client.ts";
import { VERSION, createServer } from "../src/server.ts";
import { tools } from "../src/tools.ts";

type Call = { method: string; url: URL; headers: Record<string, string>; body: unknown };

/** A fake API: records requests and answers with `respond`. */
function fakeApi(respond: (c: Call) => { status?: number; body?: unknown } = () => ({ body: { ok: true } })) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const call: Call = {
      method: init?.method ?? "GET",
      url: new URL(String(input)),
      headers: init?.headers as Record<string, string>,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const r = respond(call);
    const status = r.status ?? 200;
    return new Response(status === 204 ? null : JSON.stringify(r.body ?? {}), { status, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

async function connect(key: string, opts: { readOnly?: boolean; respond?: Parameters<typeof fakeApi>[0] } = {}) {
  const api = fakeApi(opts.respond);
  const server = createServer({ client: new MapSocketClient(key, "https://api.example.test/", api.fetchImpl), readOnly: opts.readOnly });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    return { text: r.content[0]!.text, isError: !!r.isError };
  };
  return { client, call, calls: api.calls };
}

describe("tool list", () => {
  test("a secret key gets every tool", async () => {
    const { client } = await connect("sk_live_x");
    const names = (await client.listTools()).tools.map((t) => t.name);
    assert.equal(names.length, tools.length);
    assert.equal(new Set(names).size, names.length, "names are unique");
  });

  test("a publishable key gets only the tools it can call", async () => {
    const { client } = await connect("pk_live_x");
    const names = (await client.listTools()).tools.map((t) => t.name);
    assert.ok(names.includes("track_location") && names.includes("get_location_context"));
    assert.ok(!names.includes("list_geofences") && !names.includes("delete_user"));
  });

  test("read-only mode leaves out every tool that writes", async () => {
    const { client } = await connect("sk_live_x", { readOnly: true });
    const listed = (await client.listTools()).tools;
    assert.ok(listed.length > 0);
    for (const t of listed) assert.equal(t.annotations?.readOnlyHint, true, `${t.name} is read-only`);
    assert.ok(!listed.some((t) => t.name === "track_location"));
  });

  test("every tool sets all three hints; every tool that writes is marked destructive", async () => {
    const { client } = await connect("sk_live_x");
    const writes = new Map(tools.map((t) => [t.name, t.writes]));
    for (const t of (await client.listTools()).tools) {
      assert.equal(t.annotations?.readOnlyHint, !writes.get(t.name), t.name);
      assert.equal(t.annotations?.destructiveHint, writes.get(t.name), t.name);
      assert.equal(t.annotations?.openWorldHint, false, t.name);
    }
  });

  test("the server, package.json and the MCP Registry entry agree on the version", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    assert.equal(VERSION, pkg.version);
    const registry = JSON.parse(readFileSync(new URL("../server.json", import.meta.url), "utf8")) as { version: string; description: string; packages: { version: string }[] };
    assert.deepEqual([registry.version, registry.packages[0]!.version], [pkg.version, pkg.version]);
    assert.ok(registry.description.length <= 100);
  });
});

describe("requests", () => {
  test("the key goes in the Authorization header, never the URL", async () => {
    const { call, calls } = await connect("sk_live_secret");
    await call("get_location_context", { latitude: 35.658, longitude: 139.7016 });
    const c = calls[0]!;
    assert.equal(c.url.toString(), "https://api.example.test/v1/context?coordinates=35.658%2C139.7016");
    assert.equal(c.headers.Authorization, "sk_live_secret");
    assert.ok(!c.url.toString().includes("secret"));
  });

  test("path segments are escaped", async () => {
    const { call, calls } = await connect("sk_live_x");
    await call("get_geofence", { tag: "store", externalId: "a/b c" });
    assert.equal(calls[0]!.url.pathname, "/v1/geofences/store/a%2Fb%20c");
  });

  test("list filters become query parameters, arrays comma-joined, metadata as metadata[key]", async () => {
    const { call, calls } = await connect("sk_live_x");
    await call("list_geofences", { tag: "store", metadata: { region: "west" }, limit: 5 });
    await call("list_trips", { status: ["started", "approaching"], delayed: true });
    assert.equal(calls[0]!.url.searchParams.get("metadata[region]"), "west");
    assert.equal(calls[0]!.url.searchParams.get("limit"), "5");
    assert.equal(calls[1]!.url.searchParams.get("status"), "started,approaching");
    assert.equal(calls[1]!.url.searchParams.get("delayed"), "true");
  });

  test("elevation joins locations with |", async () => {
    const { call, calls } = await connect("pk_live_x");
    await call("get_elevation", { locations: [{ latitude: 1, longitude: 2 }, { latitude: 3, longitude: 4 }] });
    assert.equal(calls[0]!.url.searchParams.get("locations"), "1,2|3,4");
  });

  test("upsert_geofence posts the body as given", async () => {
    const { call, calls } = await connect("sk_live_x", { respond: () => ({ status: 201, body: { geofence: { tag: "store" } } }) });
    const r = await call("upsert_geofence", { type: "circle", tag: "store", externalId: "1", center: { type: "Point", coordinates: [139.7, 35.6] }, radius: 100 });
    assert.equal(calls[0]!.method, "POST");
    assert.deepEqual((calls[0]!.body as { center: unknown }).center, { type: "Point", coordinates: [139.7, 35.6] });
    assert.deepEqual(JSON.parse(r.text), { geofence: { tag: "store" } });
  });

  test("update_trip sends the id in the path, the rest in the body", async () => {
    const { call, calls } = await connect("pk_live_x");
    await call("update_trip", { id: "trip-1", status: "completed" });
    assert.equal(calls[0]!.method, "PATCH");
    assert.equal(calls[0]!.url.pathname, "/v1/trips/trip-1");
    assert.deepEqual(calls[0]!.body, { status: "completed" });
  });

  test("a 204 delete reports success", async () => {
    const { call } = await connect("sk_live_x", { respond: () => ({ status: 204 }) });
    const r = await call("delete_geofence", { tag: "store", externalId: "1" });
    assert.equal(r.isError, false);
    assert.deepEqual(JSON.parse(r.text), { deleted: true });
  });

  test("import needs exactly one of featureCollection and csv", async () => {
    const { call, calls } = await connect("sk_live_x");
    assert.equal((await call("import_geofences", {})).isError, true);
    await call("import_geofences", { csv: "type,tag,externalId,coordinates,radius\ncircle,s,1,\"35,139\",100" });
    assert.ok((calls[0]!.body as { csv: string }).csv.startsWith("type,tag"));
  });
});

describe("errors", () => {
  test("API errors come back as tool errors with the code and message", async () => {
    const { call } = await connect("sk_live_x", {
      respond: () => ({ status: 404, body: { error: { code: "not_found", message: "Geofence not found" } } }),
    });
    const r = await call("get_geofence", { tag: "store", externalId: "nope" });
    assert.equal(r.isError, true);
    assert.match(r.text, /404 not_found: Geofence not found/);
  });

  test("invalid arguments are rejected before any request", async () => {
    const { client, calls } = await connect("sk_live_x");
    const r = (await client.callTool({ name: "get_location_context", arguments: { latitude: 200, longitude: 0 } })) as { isError?: boolean };
    assert.equal(r.isError, true);
    assert.equal(calls.length, 0);
  });
});
