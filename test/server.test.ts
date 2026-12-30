import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MapSocketClient } from "../src/client.ts";
import { VERSION, createServer } from "../src/server.ts";
import { tools } from "../src/tools.ts";

type Call = { method: string; url: URL; headers: Record<string, string>; body: unknown };

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

/** A fake API: records requests and answers with `respond`. */
function fakeApi(respond: (c: Call) => { status?: number; body?: unknown } = () => ({ body: { ok: true } })) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const call: Call = {
      method: init?.method ?? "GET",
      url: new URL(String(input)),
      headers: init?.headers as Record<string, string>,
      body: typeof init?.body === "string" ? parse(init.body) : undefined,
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

  test("which tools read and which write", async () => {
    const reads = [
      "get_location_context", "check_points", "check_geofence", "search_geofences", "search_places", "get_elevation",
      "get_elevation_profile", "get_tilejson", "list_geofences", "get_geofence", "list_geofence_users", "list_users",
      "search_users", "get_user", "list_events", "get_event", "list_trips", "get_trip", "list_places", "list_beacons",
      "get_beacon", "list_datasets", "get_features", "export_dataset", "get_dataset_imports", "check_fraud",
      "list_fraud_signals", "get_fraud_user", "list_tilesets", "list_tileset_builds", "list_georef_maps",
    ];
    const writes = [
      "track_location", "create_trip", "update_trip", "upsert_geofence", "import_geofences", "delete_geofence",
      "refresh_isochrones", "delete_user", "verify_event", "delete_event", "skip_trip_stop", "delete_trip", "upsert_place",
      "delete_place", "upsert_beacon", "delete_beacon", "create_dataset", "update_dataset", "delete_dataset",
      "change_dataset_column", "import_dataset_file", "upsert_features", "patch_features", "delete_features",
      "block_users", "unblock_users", "create_tileset", "update_tileset", "deploy_tileset", "delete_tileset", "build_tileset",
      "cancel_tileset_build",
      "update_georef_map", "publish_georef_map", "delete_georef_map",
    ];
    assert.deepEqual(tools.filter((t) => !t.writes).map((t) => t.name).sort(), [...reads].sort());
    assert.deepEqual(tools.filter((t) => t.writes).map((t) => t.name).sort(), [...writes].sort());
    const ro = new Set((await (await connect("sk_live_x", { readOnly: true })).client.listTools()).tools.map((t) => t.name));
    assert.deepEqual([...ro].sort(), [...reads].sort(), "read-only mode lists every read and no write");
  });

  test("a publishable key doesn't see the inputs only a secret key may send", async () => {
    const props = async (key: string, name: string) =>
      Object.keys(((await (await connect(key)).client.listTools()).tools.find((t) => t.name === name)!.inputSchema.properties ?? {}) as object);
    for (const [name, secretOnly] of [["create_trip", ["stops", "externalProjectId", "externalTaskId"]], ["track_location", ["ip"]]] as const) {
      const pk = await props("pk_live_x", name);
      const sk = await props("sk_live_x", name);
      for (const k of secretOnly) {
        assert.ok(!pk.includes(k), `${name}.${k} is hidden from a publishable key`);
        assert.ok(sk.includes(k), `${name}.${k} is there for a secret key`);
      }
      assert.ok(pk.includes("userId"));
    }
    const { call, calls } = await connect("pk_live_x");
    await call("create_trip", { externalId: "t1", userId: "u1", stops: [{ location: { type: "Point", coordinates: [0, 0] } }] });
    assert.deepEqual(calls[0]!.body, { externalId: "t1", userId: "u1" }, "nor are they sent");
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

  test(". and .. are refused as ids before any request: URLs would resolve them into another endpoint", async () => {
    const { call, calls } = await connect("sk_live_x");
    const cases: [string, Record<string, unknown>][] = [];
    for (const dot of [".", ".."]) {
      cases.push(
        ["get_geofence", { tag: "store", externalId: dot }],
        ["get_geofence", { tag: dot, externalId: "1" }],
        ["delete_geofence", { tag: "store", externalId: dot }],
        ["check_geofence", { tag: dot, externalId: "1", latitude: 0, longitude: 0 }],
        ["list_geofence_users", { tag: "store", externalId: dot }],
        ["get_user", { userId: dot }],
        ["delete_user", { userId: dot }],
        ["get_event", { id: dot }],
        ["delete_event", { id: dot }],
        ["verify_event", { id: dot, verification: "accepted" }],
        ["get_trip", { id: dot }],
        ["update_trip", { id: dot, status: "completed" }],
        ["delete_trip", { id: dot }],
        ["delete_place", { id: dot }],
        ["delete_beacon", { tag: "door", externalId: dot }],
      );
    }
    for (const [name, args] of cases) {
      const r = await call(name, args);
      assert.ok(r.isError, `${name} ${JSON.stringify(args)}`);
      assert.match(r.text, /can't be used as an id here/, name);
    }
    assert.equal(calls.length, 0);
    await call("get_geofence", { tag: "store", externalId: "..x" });
    assert.equal(calls[0]!.url.pathname, "/v1/geofences/store/..x", "dots inside an id are fine");
    await call("get_tilejson", { projectPath: "acme", sourceName: ".." });
    assert.equal(calls[1]!.url.pathname, "/t/acme/...json", "a source name is followed by .json, so it's never a path step");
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

  test("a nearby search needs a radius, and its result says which one was used", async () => {
    const { call, calls } = await connect("sk_live_x", { respond: () => ({ body: { geofences: [] } }) });
    const at = { latitude: 39.769, longitude: -104.979 };
    for (const name of ["search_geofences", "search_places", "search_users"]) assert.ok((await call(name, at)).isError, name);
    assert.equal(calls.length, 0);
    const r = await call("search_geofences", { ...at, radius: 2000, tags: ["store", "depot"] });
    assert.deepEqual(JSON.parse(r.text), { radius: 2000, geofences: [] });
    assert.deepEqual(Object.fromEntries(calls[0]!.url.searchParams), { near: "39.769,-104.979", radius: "2000", tags: "store,depot" });
    assert.ok((await call("search_geofences", { ...at, radius: 50_001 })).isError, "the API allows 50 km at most");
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

  test("dataset tools: one feature or a page, batches of upserts and deletes", async () => {
    const { call, calls } = await connect("sk_live_x");
    await call("list_datasets", {});
    await call("get_features", { dataset: "stores", bbox: [2, 48, 5, 49], limit: 10, cursor: "1" });
    await call("get_features", { dataset: "stores", id: "a/b" });
    await call("get_features", { dataset: "stores", id: 17 });
    const feature = { type: "Feature", id: "store-17", geometry: { type: "Point", coordinates: [2.35, 48.86] }, properties: { status: "open" } };
    await call("upsert_features", { dataset: "stores", features: [feature] });
    await call("delete_features", { dataset: "stores", ids: ["store-9", 4] });
    assert.deepEqual(
      calls.map((c) => `${c.method} ${c.url.pathname}`),
      [
        "GET /v1/datasets",
        "GET /v1/datasets/stores/features",
        "GET /v1/datasets/stores/features/a%2Fb",
        "GET /v1/datasets/stores/features/17",
        "POST /v1/datasets/stores/features",
        "POST /v1/datasets/stores/features",
      ],
    );
    assert.deepEqual(Object.fromEntries(calls[1]!.url.searchParams), { bbox: "2,48,5,49", limit: "10", cursor: "1" });
    assert.deepEqual(calls[4]!.body, { upsert: [feature] });
    assert.deepEqual(calls[5]!.body, { delete: ["store-9", 4] });
  });

  test("dataset tools check names, ids and batch sizes before any request", async () => {
    const { call, calls } = await connect("sk_live_x");
    const point = (id: unknown) => ({ type: "Feature", id, geometry: { type: "Point", coordinates: [0, 0] } });
    assert.ok((await call("get_features", { dataset: "Bad Name" })).isError);
    assert.ok((await call("get_features", { dataset: "stores", bbox: [200, 0, 1, 1] })).isError);
    assert.ok((await call("upsert_features", { dataset: "stores", features: [point("..")] })).isError);
    assert.ok((await call("upsert_features", { dataset: "stores", features: [{ ...point("a"), id: undefined }] })).isError, "an id is required");
    assert.ok((await call("delete_features", { dataset: "stores", ids: Array.from({ length: 1001 }, (_, i) => i) })).isError);
    assert.equal(calls.length, 0);
  });

  test("dataset tools need a secret key, and the writes are hidden in read-only mode", async () => {
    const pk = (await (await connect("pk_live_x")).client.listTools()).tools.map((t) => t.name);
    assert.ok(!pk.some((n) => n.includes("dataset") || n.includes("features")));
    const ro = (await (await connect("sk_live_x", { readOnly: true })).client.listTools()).tools.map((t) => t.name);
    assert.ok(ro.includes("list_datasets") && ro.includes("get_features"));
    assert.ok(!ro.includes("upsert_features") && !ro.includes("delete_features"));
  });
});

describe("0.3.0 tools", () => {
  const route = (c: Call) => `${c.method} ${c.url.pathname}${c.url.search}`;

  test("elevation profile: a line becomes a GeoJSON LineString; one of line and polyline, at most one of samples and spacing", async () => {
    const { call, calls } = await connect("pk_live_x");
    await call("get_elevation_profile", { line: [[2.35, 48.86], [2.36, 48.87]], samples: 10, units: "ft" });
    assert.deepEqual(calls[0]!.body, { samples: 10, units: "ft", line: { type: "LineString", coordinates: [[2.35, 48.86], [2.36, 48.87]] } });
    assert.equal(route(calls[0]!), "POST /v1/elevation/profile");
    await call("get_elevation_profile", { polyline: "_p~iF~ps|U_ulLnnqC", precision: 5, spacing: 50 });
    assert.deepEqual(calls[1]!.body, { polyline: "_p~iF~ps|U_ulLnnqC", precision: 5, spacing: 50 });
    assert.ok((await call("get_elevation_profile", {})).isError);
    assert.ok((await call("get_elevation_profile", { polyline: "abc", line: [[0, 0], [1, 1]] })).isError);
    assert.ok((await call("get_elevation_profile", { polyline: "abc", samples: 5, spacing: 5 })).isError);
    assert.equal(calls.length, 2);
  });

  test("refresh_isochrones: one geofence with tag and externalId, else the bulk call", async () => {
    const { call, calls } = await connect("sk_live_x");
    await call("refresh_isochrones", { tag: "zone", externalId: "a/b" });
    await call("refresh_isochrones", { tag: "zone", limit: 5, after: "0b6f5f5e-0000-4000-8000-000000000000" });
    await call("refresh_isochrones", {});
    assert.deepEqual(calls.map(route), ["POST /v1/geofences/zone/a%2Fb/refresh", "POST /v1/geofences/refresh-isochrones", "POST /v1/geofences/refresh-isochrones"]);
    assert.equal(calls[0]!.body, undefined);
    assert.deepEqual(calls[1]!.body, { tag: "zone", after: "0b6f5f5e-0000-4000-8000-000000000000", limit: 5 });
    assert.deepEqual(calls[2]!.body, {});
    assert.ok((await call("refresh_isochrones", { externalId: "a" })).isError, "externalId needs its tag");
    assert.ok((await call("refresh_isochrones", { tag: "zone", externalId: "a", limit: 3 })).isError);
    assert.equal(calls.length, 3);
  });

  test("trips: stops with a secret key, skipping a stop", async () => {
    const { call, calls } = await connect("sk_live_x");
    const stops = [{ geofenceTag: "store", geofenceExternalId: "1" }, { location: { type: "Point", coordinates: [2.35, 48.86] }, radius: 50 }];
    await call("create_trip", { externalId: "t1", userId: "u1", stops, externalProjectId: "p", externalTaskId: "t" });
    await call("skip_trip_stop", { id: "t1", index: 0 });
    assert.deepEqual((calls[0]!.body as { stops: unknown }).stops, stops);
    assert.equal(route(calls[1]!), "POST /v1/trips/t1/stops/0/skip");
    assert.ok((await call("create_trip", { externalId: "t2", userId: "u1", stops: Array.from({ length: 26 }, () => stops[0]) })).isError, "25 stops at most");
  });

  test("track_location sends the device and fraud fields as given", async () => {
    const { call, calls } = await connect("sk_live_x");
    const fix = {
      userId: "u1", latitude: 1, longitude: 2, ip: "203.0.113.9", timeZone: "Europe/Lisbon", mocked: false, speed: 3.5, course: 90,
      deviceOS: "iOS 18", deviceMake: "Apple", deviceModel: "iPhone16,1", emulator: false, rooted: false, webdriver: false,
      beacons: [{ type: "ibeacon", uuid: "f7826da6-4fa2-4e98-8024-bc5b71e0893e", major: 1, minor: "2" }, { type: "eddystone", uid: "abc", instance: "def" }],
    };
    await call("track_location", fix);
    assert.deepEqual(calls[0]!.body, fix);
    assert.ok((await call("track_location", { ...fix, beacons: [{ type: "other" }] })).isError);
  });

  test("beacons, fraud: paths and queries", async () => {
    const { call, calls } = await connect("sk_live_x");
    await call("get_beacon", { tag: "door", externalId: "a b" });
    await call("check_fraud", { latitude: 1, longitude: 2, ip: "2001:db8::1" });
    await call("list_fraud_signals", { userId: "u1", code: "fraud_ip_tor", since: "2026-12-01T00:00:00Z", limit: 20 });
    await call("get_fraud_user", { userId: "u/1" });
    assert.deepEqual(calls.map(route), [
      "GET /v1/beacons/door/a%20b",
      "POST /v1/fraud/check",
      "GET /v1/fraud/signals?userId=u1&code=fraud_ip_tor&since=2026-12-01T00%3A00%3A00Z&limit=20",
      "GET /v1/fraud/users/u%2F1",
    ]);
    assert.deepEqual(calls[1]!.body, { latitude: 1, longitude: 2, ip: "2001:db8::1" });
    assert.ok((await call("list_fraud_signals", { limit: 101 })).isError, "100 at most");
  });

  test("datasets: one or all, create, update, delete, columns", async () => {
    const { call, calls } = await connect("sk_live_x", { respond: (c) => ({ status: c.method === "DELETE" && !c.url.pathname.includes("/columns/") ? 204 : 200, body: {} }) });
    await call("list_datasets", { name: "stores" });
    await call("create_dataset", { name: "stores", geometryType: "Point", columns: [{ name: "status", type: "text" }], tiles: true });
    await call("update_dataset", { dataset: "stores", name: "shops", description: null, tiles: false });
    const del = await call("delete_dataset", { dataset: "shops" });
    await call("change_dataset_column", { dataset: "shops", action: "add", column: "staff", type: "integer" });
    await call("change_dataset_column", { dataset: "shops", action: "remove", column: "staff" });
    assert.deepEqual(calls.map(route), [
      "GET /v1/datasets/stores",
      "POST /v1/datasets",
      "PATCH /v1/datasets/stores",
      "DELETE /v1/datasets/shops",
      "POST /v1/datasets/shops/columns",
      "DELETE /v1/datasets/shops/columns/staff",
    ]);
    assert.deepEqual(calls[1]!.body, { name: "stores", geometryType: "Point", columns: [{ name: "status", type: "text" }], tiles: true });
    assert.deepEqual(calls[2]!.body, { name: "shops", description: null, tiles: false });
    assert.deepEqual(JSON.parse(del.text), { deleted: true });
    assert.deepEqual(calls[4]!.body, { name: "staff", type: "integer" });
    assert.ok((await call("change_dataset_column", { dataset: "shops", action: "add", column: "x" })).isError, "adding needs a type");
    assert.ok((await call("create_dataset", { name: "stores", columns: [{ name: "_hidden", type: "text" }] })).isError);
    assert.equal(calls.length, 6);
  });

  test("feature filters, properties and count become the API's query; in lists are escaped", async () => {
    const { call, calls } = await connect("sk_live_x");
    await call("get_features", {
      dataset: "stores",
      bbox: [2, 48, 3, 49],
      filter: [
        { column: "status", op: "in", value: ["open", "a,b", "c\\d"] },
        { column: "opened", op: "gte", value: "2026-01-01T00:00:00Z" },
        { column: "closed", op: "isnull" },
        { column: "staff", op: "gt", value: 3 },
      ],
      properties: [],
      count: true,
      limit: 0,
    });
    const q = calls[0]!.url.searchParams;
    assert.deepEqual(q.getAll("filter"), ["status:in:open,a\\,b,c\\\\d", "opened:gte:2026-01-01T00:00:00Z", "closed:isnull", "staff:gt:3"]);
    assert.equal(q.get("bbox"), "2,48,3,49");
    assert.equal(q.get("properties"), "", "an empty list asks for no properties");
    assert.equal(q.get("count"), "true");
    assert.equal(q.get("limit"), "0");
    await call("get_features", { dataset: "stores", properties: ["status", "staff"] });
    assert.equal(calls[1]!.url.search, "?properties=status%2Cstaff");
    for (const bad of [
      { dataset: "stores", filter: [{ column: "a", op: "isnull", value: 1 }] },
      { dataset: "stores", filter: [{ column: "a", op: "eq" }] },
      { dataset: "stores", filter: [{ column: "a", op: "eq", value: [1, 2] }] },
      { dataset: "stores", filter: Array.from({ length: 11 }, () => ({ column: "a", op: "notnull" })) },
      { dataset: "stores", id: "1", count: true },
    ]) {
      assert.ok((await call("get_features", bad)).isError, JSON.stringify(bad));
    }
    assert.equal(calls.length, 2);
  });

  test("export_dataset passes the query and stops past 2 MB", async () => {
    const big = { type: "FeatureCollection", features: [{ type: "Feature", properties: { s: "x".repeat(2_100_000) } }] };
    const { call, calls } = await connect("sk_live_x", { respond: (c) => ({ body: c.url.search.includes("big") ? big : { type: "FeatureCollection", features: [] } }) });
    const small = await call("export_dataset", { dataset: "stores", filter: [{ column: "status", op: "eq", value: "open" }] });
    assert.deepEqual(JSON.parse(small.text), { type: "FeatureCollection", features: [] });
    assert.equal(route(calls[0]!), "GET /v1/datasets/stores/export?filter=status%3Aeq%3Aopen");
    const r = await call("export_dataset", { dataset: "stores", filter: [{ column: "kind", op: "eq", value: "big" }] });
    assert.ok(r.isError);
    assert.match(r.text, /result_too_large/);
  });

  test("import_dataset_file sends the file's text as the body, its name and options in the query", async () => {
    const { call, calls } = await connect("sk_live_x", { respond: () => ({ status: 202, body: { import: { status: "queued" } } }) });
    const csv = "name,lon,lat\nA,2.35,48.86";
    await call("import_dataset_file", { dataset: "stores", filename: "shops.csv", content: csv, mode: "upsert", idProperty: "name", autoColumns: true });
    assert.equal(route(calls[0]!), "POST /v1/datasets/stores/import?filename=shops.csv&mode=upsert&idProperty=name&autoColumns=true");
    assert.equal(calls[0]!.body, csv);
    assert.equal(calls[0]!.headers["Content-Type"], "application/octet-stream");
    await call("get_dataset_imports", { dataset: "stores" });
    await call("get_dataset_imports", { dataset: "stores", id: "cf205015-0621-40ef-b350-d2dffa8386ce" });
    assert.deepEqual(calls.slice(1).map(route), ["GET /v1/datasets/stores/imports", "GET /v1/datasets/stores/imports/cf205015-0621-40ef-b350-d2dffa8386ce"]);
    for (const filename of ["shops.gpkg", "shops", "../x.csv"]) {
      assert.ok((await call("import_dataset_file", { dataset: "stores", filename, content: "x" })).isError, filename);
    }
    assert.equal(calls.length, 3);
  });

  test("patch_features: one patch by its own route, more in a batch", async () => {
    const { call, calls } = await connect("sk_live_x");
    await call("patch_features", { dataset: "stores", patches: [{ id: "store-17", properties: { status: "closed", opened: null } }] });
    const two = [{ id: 1, geometry: { type: "Point", coordinates: [0, 0] } }, { id: "b", properties: { status: "open" } }];
    await call("patch_features", { dataset: "stores", patches: two });
    assert.deepEqual(calls.map(route), ["PATCH /v1/datasets/stores/features/store-17", "POST /v1/datasets/stores/features"]);
    assert.deepEqual(calls[0]!.body, { properties: { status: "closed", opened: null } });
    assert.deepEqual(calls[1]!.body, { patch: two });
  });

  test("tilesets and georeferenced maps: paths and bodies", async () => {
    const { call, calls } = await connect("sk_live_x", { respond: (c) => ({ status: c.method === "DELETE" ? 204 : 200, body: {} }) });
    const layers = [{ dataset: "stores", properties: ["status"], derivedPoints: ["centroid"] }];
    await call("list_tilesets", {});
    await call("list_tilesets", { name: "shops" });
    await call("create_tileset", { name: "shops", maxZoom: 16, layers });
    await call("update_tileset", { name: "shops", attribution: null, layers });
    await call("deploy_tileset", { name: "shops" });
    await call("delete_tileset", { name: "shops" });
    await call("update_tileset", { name: "shops", tiles: "built" });
    await call("build_tileset", { name: "shops" });
    await call("list_tileset_builds", { name: "shops" });
    await call("cancel_tileset_build", { name: "shops", buildId: "b/1" });
    await call("list_georef_maps", {});
    await call("list_georef_maps", { id: "m1" });
    const gcps = [{ id: "a", pixel: [10, 20], lngLat: [-9.13, 38.7] }];
    await call("update_georef_map", { id: "m1", gcps, transform: "polynomial1", cropPixels: null });
    await call("publish_georef_map", { id: "m1" });
    await call("delete_georef_map", { id: "m1" });
    assert.deepEqual(calls.map(route), [
      "GET /v1/tilesets",
      "GET /v1/tilesets/shops",
      "POST /v1/tilesets",
      "PATCH /v1/tilesets/shops",
      "POST /v1/tilesets/shops/deploy",
      "DELETE /v1/tilesets/shops",
      "PATCH /v1/tilesets/shops",
      "POST /v1/tilesets/shops/build",
      "GET /v1/tilesets/shops/builds",
      "DELETE /v1/tilesets/shops/builds/b%2F1",
      "GET /v1/georef/maps",
      "GET /v1/georef/maps/m1",
      "PATCH /v1/georef/maps/m1",
      "POST /v1/georef/maps/m1/publish",
      "DELETE /v1/georef/maps/m1",
    ]);
    assert.deepEqual(calls[2]!.body, { name: "shops", maxZoom: 16, layers });
    assert.deepEqual(calls[3]!.body, { attribution: null, layers });
    assert.deepEqual(calls[6]!.body, { tiles: "built" });
    assert.deepEqual(calls[12]!.body, { gcps, transform: "polynomial1", cropPixels: null });
    assert.ok((await call("create_tileset", { name: "Shops", layers })).isError, "names are lowercase");
    assert.ok((await call("create_tileset", { name: "shops", layers: [] })).isError, "at least one layer");
    assert.ok((await call("update_georef_map", { id: "m1", gcps: [{ id: "a", pixel: [-1, 0], lngLat: [0, 0] }] })).isError);
    assert.ok((await call("update_tileset", { name: "shops", tiles: "always" })).isError, "tiles is built or on_demand");
    assert.equal(calls.length, 15);
  });

  test("the new tools refuse . and .. in paths before any request", async () => {
    const { call, calls } = await connect("sk_live_x");
    for (const dot of [".", ".."]) {
      for (const [name, args] of [
        ["get_beacon", { tag: "door", externalId: dot }],
        ["get_fraud_user", { userId: dot }],
        ["skip_trip_stop", { id: dot, index: 0 }],
        ["refresh_isochrones", { tag: "zone", externalId: dot }],
        ["patch_features", { dataset: "stores", patches: [{ id: dot }] }],
        ["list_georef_maps", { id: dot }],
        ["update_georef_map", { id: dot, name: "x" }],
        ["publish_georef_map", { id: dot }],
        ["delete_georef_map", { id: dot }],
        ["cancel_tileset_build", { name: "shops", buildId: dot }],
      ] as [string, Record<string, unknown>][]) {
        assert.ok((await call(name, args)).isError, `${name} ${JSON.stringify(args)}`);
      }
    }
    assert.equal(calls.length, 0);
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
