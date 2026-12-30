import { z } from "zod";
import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { type MapSocketClient, geofencePath, seg } from "./client.ts";

/* ---------------- shared argument schemas ---------------- */

const latitude = z.number().min(-90).max(90).describe("Latitude in degrees (WGS84)");
const longitude = z.number().min(-180).max(180).describe("Longitude in degrees (WGS84)");
const tag = z.string().min(1).max(64).regex(/^[A-Za-z0-9_.:-]+$/).describe("Geofence group, e.g. \"store\". Letters, digits, _ . : -");
const externalId = z.string().min(1).max(128).describe("Your own id for the object, unique within its tag");
const externalProjectId = z.string().min(1).max(128).describe("Your own project id (set together with externalTaskId)");
const externalTaskId = z.string().min(1).max(128).describe("Your own task id; each project + task pair can have one geofence");
const userId = z.string().min(1).max(128).describe("Your id for the tracked user or device");
const limit = (max: number, def: number) => z.number().int().min(1).max(max).optional().describe(`Max results (default ${def}, max ${max})`);
const isoTime = z.string().datetime({ offset: true });
// Required: with a silent default, an assistant that leaves it out reports a 1 km search as the distance it was asked for.
const radius = (max: number) => z.number().min(1).max(max).describe(`Search radius in meters, so 2 km is 2000 (max ${max}). If the user gave no distance, use 1000`);
/** A nearby search: the result says which radius was searched. */
const searchNear = async (api: MapSocketClient, path: string, { latitude, longitude, radius, ...query }: any) => ({
  radius,
  ...((await api.request("GET", path, { query: { near: coordinates(latitude, longitude), radius, ...query } })) as object),
});
const travelMode = z.enum(["foot", "bike", "car", "truck", "motorbike"]);
const metadata = z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).describe("Up to 16 keys with string, number or boolean values");
const point = z.object({ type: z.literal("Point"), coordinates: z.tuple([z.number(), z.number()]).describe("[longitude, latitude]") });
const polygonish = z
  .object({ type: z.enum(["Polygon", "MultiPolygon"]), coordinates: z.array(z.any()) })
  .describe("GeoJSON Polygon or MultiPolygon, coordinates in [longitude, latitude] order");
const operatingHours = z
  .record(z.string(), z.array(z.tuple([z.string(), z.string()])))
  .describe(
    'Opening times by day (sun, mon, tue, wed, thu, fri, sat), each a list of [open, close] like [["09:00","17:00"]] or [["9:00 AM","3:00 PM"]]. ' +
      '["00:00","24:00"] is all day; a close earlier than the open runs past midnight; unlisted days are closed. null = always open.',
  );

const coordinates = (lat: number, lng: number) => `${lat},${lng}`;

// Hosted datasets (apps/api/src/datasets): names as the API checks them, ids as `new_external_id` accepts them.
const dataset = z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/).describe("Dataset name: lowercase letters, digits and _");
const featureId = z
  .union([z.string().min(1).max(128).refine((v) => v !== "." && v !== "..", "not . or .."), z.number().int()])
  .describe("Your id for the feature, unique in the dataset: a string of 1 to 128 characters, or an integer");
const featuresPath = (name: string, suffix = "") => `/v1/datasets/${seg(name)}/features${suffix}`;
const datasetPath = (name: string, suffix = "") => `/v1/datasets/${seg(name)}${suffix}`;
const column = z.string().regex(/^[a-z][a-z0-9_]{0,62}$/).describe("Column name: lowercase letters, digits and _, starting with a letter");
const columnType = z.enum(["text", "integer", "number", "boolean", "timestamp"]);
const bbox = z
  .tuple([longitude, latitude, longitude, latitude])
  .describe("[west, south, east, north] in degrees, west ≤ east and south ≤ north");
const filterValue = z.union([z.string(), z.number(), z.boolean()]);
const featureFilter = z.object({
  column: z.string().min(1).max(63).describe("A column of the dataset"),
  op: z.enum(["eq", "ne", "lt", "lte", "gt", "gte", "in", "prefix", "contains", "isnull", "notnull"]),
  value: z
    .union([filterValue, z.array(filterValue).min(1).max(100)])
    .optional()
    .describe("Typed like the column (timestamps as ISO 8601). A list for in (at most 100). None for isnull and notnull"),
});
const featureQuery = {
  bbox: bbox.optional().describe("Only features whose bounding box overlaps [west, south, east, north]"),
  filter: z
    .array(featureFilter)
    .max(10)
    .optional()
    .describe(
      "Up to 10 conditions on declared columns, all of which must hold. lt/lte/gt/gte don't apply to booleans; prefix and contains are case-insensitive, text only; ne also matches features with no value",
    ),
  properties: z.array(z.string().min(1).max(63)).max(50).optional().describe("Return only these columns ([] for none)"),
};
/** `column:op[:value]`, with an `in` list's commas and backslashes escaped as the API reads them. */
function filterText(f: z.infer<typeof featureFilter>): string {
  const head = `${f.column}:${f.op}`;
  if (f.op === "isnull" || f.op === "notnull") {
    if (f.value !== undefined) throw new Error(`${f.op} takes no value`);
    return head;
  }
  if (f.value === undefined) throw new Error(`${f.op} needs a value`);
  if (f.op === "in") {
    const list = Array.isArray(f.value) ? f.value : [f.value];
    return `${head}:${list.map((v) => String(v).replace(/\\/g, "\\\\").replace(/,/g, "\\,")).join(",")}`;
  }
  if (Array.isArray(f.value)) throw new Error(`only in takes a list`);
  return `${head}:${String(f.value)}`;
}
/** A query string that can repeat a key (`filter`), or "" when there's nothing to send. */
function queryString(a: { bbox?: number[]; filter?: z.infer<typeof featureFilter>[]; properties?: string[] }, extra: Record<string, unknown> = {}): string {
  const q = new URLSearchParams();
  if (a.bbox) q.set("bbox", a.bbox.join(","));
  for (const f of a.filter ?? []) q.append("filter", filterText(f));
  if (a.properties) q.set("properties", a.properties.join(","));
  for (const [k, v] of Object.entries(extra)) if (v !== undefined && v !== null) q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : "";
}
const geometry = z
  .object({ type: z.string(), coordinates: z.array(z.any()) })
  .describe("GeoJSON geometry in WGS84, [longitude, latitude] order, of the dataset's geometry type");

// Hosted tilesets (routes/tilesets.rs, lib/schemas.rs HOSTED_LAYER_INPUT).
const tilesetName = z
  .string()
  .min(2)
  .max(48)
  .regex(/^[a-z][a-z0-9_-]*$/)
  .describe("Tileset name: lowercase letters, digits, - and _, starting with a letter");
const zoom = z.number().int().min(0).max(24);
const hostedLayer = z.object({
  dataset: z.string().min(1).max(63).describe("A hosted dataset's name"),
  properties: z.array(z.string()).optional().describe("Columns to put in the tiles. Left out: the dataset's columns as they are now; [] for none"),
  minZoom: zoom.optional(),
  maxZoom: zoom.optional(),
  simplifyTolerance: z.number().min(0).optional(),
  derivedPoints: z
    .array(z.enum(["centroid", "point_on_surface"]))
    .optional()
    .describe("Polygon datasets only: extra point layers, {dataset}_centroids and {dataset}_labels"),
});
const tilesetPath = (name: string, suffix = "") => `/v1/tilesets/${seg(name)}${suffix}`;
const buildId = z.string().min(1).max(64).describe("A build's id, from list_tileset_builds or the tileset's build");

// Georeferenced maps (routes/georef.rs, lib/georef_fit.rs UPDATE_GEOREF_INPUT).
const georefId = z.string().min(1).max(64).describe("The map's id");
const georefPath = (id: string, suffix = "") => `/v1/georef/maps/${seg(id)}${suffix}`;

// A location fix as /v1/track and /v1/fraud/check take it (lib/schemas.rs track_fields).
const beaconSighting = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ibeacon"), uuid: z.string().min(1).max(64), major: z.union([z.string(), z.number()]), minor: z.union([z.string(), z.number()]) }),
  z.object({ type: z.literal("eddystone"), uid: z.string().min(1).max(64), instance: z.string().min(1).max(64) }),
]);
const fix = {
  latitude,
  longitude,
  accuracy: z.number().min(0).optional().describe("Horizontal accuracy in meters"),
  stopped: z.boolean().optional().describe("The user isn't moving; needed for stop-detection entries and place visits"),
  foreground: z.boolean().optional(),
  deviceId: z.string().max(128).optional(),
  deviceType: z.enum(["iOS", "Android", "Web", "Other"]).optional(),
  deviceOS: z.string().max(64).optional(),
  deviceMake: z.string().max(64).optional(),
  deviceModel: z.string().max(64).optional(),
  description: z.string().max(256).optional(),
  metadata: z.record(z.string(), z.unknown()).optional().describe("Up to 32 keys"),
  mocked: z.boolean().optional().describe("The device reports a mock location provider"),
  speed: z.number().optional().describe("Speed the OS reported, m/s; negative means unknown"),
  course: z.number().optional().describe("Course the OS reported, degrees from north; negative means unknown"),
  emulator: z.boolean().optional().describe("The app detected an emulator or simulator"),
  rooted: z.boolean().optional().describe("The app detected a rooted or jailbroken device"),
  webdriver: z.boolean().optional().describe("Web: the browser is driven by automation"),
  timeZone: z.string().max(64).optional().describe("The device's IANA time zone, e.g. Europe/Lisbon"),
  ip: z.string().max(45).optional().describe("Secret key only: the end user's IPv4 or IPv6 address, for the network fraud signals. Not stored"),
  beacons: z.array(beaconSighting).max(50).optional().describe("Beacons the device sees now"),
  recordedAt: isoTime.optional().describe("When the fix was taken; default now"),
};

/* ---------------- tool definitions ---------------- */

export type Access = "publishable" | "secret";

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  /** Which key is needed: publishable tools also work with a secret key. */
  access: Access;
  /** Changes data (or fires webhooks). Hidden in read-only mode. */
  writes: boolean;
  /** Inputs only a secret key may send: left out of the tool for a publishable key, which the API would refuse. */
  secretInputs?: string[];
  annotations: ToolAnnotations;
  input: z.ZodRawShape;
  run: (api: MapSocketClient, args: any) => Promise<unknown>;
}

// Every tool sets all three hints explicitly. "Destructive" includes overwriting, canceling and blocking, and sends that
// can't be taken back (webhooks). Nothing is open-world: each tool only reaches the key's own project and fixed catalogs.
const read = { readOnlyHint: true, destructiveHint: false, openWorldHint: false } satisfies ToolAnnotations;
const write = { readOnlyHint: false, destructiveHint: true, openWorldHint: false } satisfies ToolAnnotations;
const idempotentWrite = { ...write, idempotentHint: true } satisfies ToolAnnotations;

export const tools: ToolDef[] = [
  /* ---- location lookups (publishable key) ---- */
  {
    name: "get_location_context",
    title: "Context for a location",
    description:
      "Which geofences, place, country and state a coordinate is in. place is a point of interest (the project's own, or OpenStreetMap in loaded areas), not a city, and is often null. state exists only in US, CA, AU, BR, CN, IN, ID, RU and ZA. Stateless: tracks no user and fires no events.",
    access: "publishable",
    writes: false,
    annotations: read,
    input: { latitude, longitude },
    run: (api, a) => api.request("GET", "/v1/context", { query: { coordinates: coordinates(a.latitude, a.longitude) } }),
  },
  {
    name: "check_points",
    title: "Check points against geofences",
    description:
      "Which enabled geofences each of up to 1000 points falls in, in input order. Stateless: no users, no events. Optionally only geofences with one tag.",
    access: "publishable",
    writes: false,
    annotations: read,
    input: {
      points: z.array(z.object({ latitude, longitude, id: z.string().max(128).optional().describe("Echoed back to match results") })).min(1).max(1000),
      tag: tag.optional(),
    },
    run: (api, a) => api.request("POST", "/v1/geofences/check", { body: { points: a.points, tag: a.tag } }),
  },
  {
    name: "check_geofence",
    title: "Check one geofence",
    description: "Whether a coordinate is inside one geofence, and the distance to it in meters. Works even if the geofence is disabled.",
    access: "publishable",
    writes: false,
    annotations: read,
    input: { tag, externalId, latitude, longitude },
    run: (api, a) =>
      api.request("GET", geofencePath(a.tag, a.externalId, "/check"), { query: { coordinates: coordinates(a.latitude, a.longitude) } }),
  },
  {
    name: "search_geofences",
    title: "Find geofences near a point",
    description: "Geofences within a radius of a coordinate, nearest first, with their distance in meters.",
    access: "publishable",
    writes: false,
    annotations: read,
    input: { latitude, longitude, radius: radius(50_000), tags: z.array(tag).optional().describe("Only these tags"), limit: limit(100, 50) },
    run: (api, a) => searchNear(api, "/v1/search/geofences", a),
  },
  {
    name: "search_places",
    title: "Find places near a point",
    description:
      "Points of interest within a radius, nearest first: this project's own places, plus OpenStreetMap places in areas that have been loaded in the MapSocket dashboard. An empty result can mean the area isn't loaded. Filter by chain slugs (e.g. starbucks) or categories (e.g. food-beverage, shop, airport).",
    access: "publishable",
    writes: false,
    annotations: read,
    input: {
      latitude,
      longitude,
      radius: radius(10_000),
      chains: z.array(z.string()).optional(),
      categories: z.array(z.string()).optional(),
      limit: limit(100, 10),
    },
    run: (api, a) => searchNear(api, "/v1/search/places", a),
  },
  {
    name: "get_elevation",
    title: "Elevation at points",
    description: "Ground elevation for up to 100 coordinates, in meters or feet. null where there's no data.",
    access: "publishable",
    writes: false,
    annotations: read,
    input: { locations: z.array(z.object({ latitude, longitude })).min(1).max(100), units: z.enum(["m", "ft"]).optional() },
    run: (api, a) =>
      api.request("GET", "/v1/elevation", {
        query: { locations: a.locations.map((p: { latitude: number; longitude: number }) => coordinates(p.latitude, p.longitude)).join("|"), units: a.units },
      }),
  },
  {
    name: "get_elevation_profile",
    title: "Elevation along a path",
    description:
      "Ground elevation sampled evenly along a path (2 to 1000 positions, or an encoded polyline): up to 100 samples, each with its distance from the start, plus the length, minimum, maximum, ascent and descent. " +
      "Distances are meters; units sets the elevations. null where there's no data. Give samples or spacing (meters between samples), not both; default 100 samples.",
    access: "publishable",
    writes: false,
    annotations: read,
    input: {
      line: z.array(z.tuple([longitude, latitude])).min(2).max(1000).optional().describe("The path as [longitude, latitude] positions"),
      polyline: z.string().min(1).max(20_000).optional().describe("Instead of line: an encoded polyline (Google's encoding)"),
      precision: z.number().int().min(5).max(6).optional().describe("The polyline's precision, 5 (default) or 6"),
      samples: z.number().int().min(2).max(100).optional(),
      spacing: z.number().min(1).optional().describe("Meters between samples, plus one at the end; at most 100 samples"),
      units: z.enum(["m", "ft"]).optional(),
    },
    run: (api, { line, ...a }) => {
      if (!line === !a.polyline) throw new Error("Give either line or polyline.");
      if (a.samples !== undefined && a.spacing !== undefined) throw new Error("Give samples or spacing, not both.");
      return api.request("POST", "/v1/elevation/profile", { body: { ...a, line: line && { type: "LineString", coordinates: line } } });
    },
  },
  {
    name: "get_tilejson",
    title: "TileJSON for a tile source",
    description:
      "The TileJSON (layers, fields, bounds, zoom range, tile URL template) of one of the project's live vector tile sources. Use it to see what data a source has or to configure a map.",
    access: "publishable",
    writes: false,
    annotations: read,
    input: {
      projectPath: z
        .string()
        .min(1)
        .regex(/^[a-z0-9-]+(\/[a-z0-9-]+)?$/)
        .describe("The project's path in tile URLs: \"username/project\" as in /t/{username}/{project}/{sourceName} (an older project slug also works)"),
      sourceName: z.string().min(1).describe("The tile source's name"),
    },
    run: (api, a) =>
      // The name is followed by ".json", so even "." or ".." can't become a path step.
      api.request("GET", `/t/${(a.projectPath as string).split("/").map(seg).join("/")}/${encodeURIComponent(a.sourceName)}.json`),
  },

  /* ---- tracking and trips (publishable key, but they write) ---- */
  {
    name: "track_location",
    title: "Track a user's location",
    description:
      "Record a location for a user, as an app would. Updates the user, may produce geofence, place, region, beacon and trip events, and sends the project's webhooks for them. Returns the user and the events. " +
      "The device fields (mocked, speed, course, emulator, rooted, webdriver, timeZone) feed the fraud checks; beacons, when sent, produce beacon entries and exits.",
    access: "publishable",
    writes: true,
    secretInputs: ["ip"],
    annotations: write,
    input: { userId, ...fix },
    run: (api, a) => api.request("POST", "/v1/track", { body: a }),
  },
  {
    name: "create_trip",
    title: "Start a trip",
    description:
      "Start a trip for a user, to a destination geofence or, with a secret key, through 1 to 25 stops in order (the last is the destination). Cancels the user's previous active trip; reusing an externalId restarts that trip. ETAs come from routing when configured. " +
      "externalProjectId + externalTaskId (secret key, set both) link it to your own project and task; a pair that another active trip has fails with 409 task_taken.",
    access: "publishable",
    writes: true,
    secretInputs: ["stops", "externalProjectId", "externalTaskId"],
    annotations: write,
    input: {
      externalId,
      userId,
      mode: travelMode.optional().describe("Travel mode (default car)"),
      destinationGeofenceTag: tag.optional(),
      destinationGeofenceExternalId: z.string().min(1).max(128).optional(),
      approachingThreshold: z.number().int().min(1).max(120).optional().describe("ETA in minutes at which the trip becomes approaching"),
      scheduledArrivalAt: isoTime.optional(),
      metadata: z.record(z.string(), z.unknown()).optional(),
      externalProjectId: externalProjectId.optional(),
      externalTaskId: z.string().min(1).max(128).optional().describe("Your own task id; a project + task pair can have one active trip"),
      stops: z
        .array(
          z.object({
            geofenceTag: tag.optional(),
            geofenceExternalId: z.string().min(1).max(128).optional(),
            location: point.optional().describe("Instead of a geofence, a point"),
            radius: z.number().min(1).max(10_000).optional().describe("With location: meters around it that count as arrived (default 100)"),
            externalId: z.string().min(1).max(128).optional().describe("Your own id for the stop"),
            metadata: z.record(z.string(), z.unknown()).optional().describe("Up to 32 keys"),
          }),
        )
        .min(1)
        .max(25)
        .optional()
        .describe("Instead of a destination geofence: each stop is a geofence (geofenceTag + geofenceExternalId) or a location"),
    },
    run: (api, a) => api.request("POST", "/v1/trips", { body: a }),
  },
  {
    name: "update_trip",
    title: "Update a trip",
    description:
      "Change a trip's status (e.g. completed or canceled) or its destination, mode or schedule. id is the trip id or externalId. " +
      "A trip with stops keeps its destination, and only a secret key can set it arrived (that skips the stops still ahead).",
    access: "publishable",
    writes: true,
    annotations: write,
    input: {
      id: z.string().min(1).describe("Trip id or externalId"),
      status: z.enum(["started", "approaching", "arrived", "completed", "canceled"]),
      mode: travelMode.optional(),
      destinationGeofenceTag: tag.optional(),
      destinationGeofenceExternalId: z.string().min(1).max(128).optional(),
      approachingThreshold: z.number().int().min(1).max(120).optional(),
      scheduledArrivalAt: isoTime.nullable().optional(),
      metadata: z.record(z.string(), z.unknown()).optional(),
    },
    run: (api, { id, ...body }) => api.request("PATCH", `/v1/trips/${seg(id)}`, { body }),
  },

  /* ---- geofences (secret key) ---- */
  {
    name: "list_geofences",
    title: "List geofences",
    description:
      "The project's geofences, most recently updated first. Filter by tag, externalId, your project and task ids, a text search, metadata or dates.",
    access: "secret",
    writes: false,
    annotations: read,
    input: {
      tag: tag.optional(),
      externalId: externalId.optional(),
      externalProjectId: externalProjectId.optional(),
      externalTaskId: externalTaskId.optional(),
      q: z.string().optional().describe("Text search in description and externalId"),
      metadata: z.record(z.string(), z.string()).optional().describe("Exact metadata matches, e.g. { region: \"west\" }"),
      createdAfter: isoTime.optional(),
      createdBefore: isoTime.optional(),
      updatedAfter: isoTime.optional(),
      updatedBefore: isoTime.optional(),
      limit: limit(1000, 100),
    },
    run: (api, { metadata, ...a }) => {
      const query: Record<string, string> = { ...a };
      for (const [k, v] of Object.entries((metadata ?? {}) as Record<string, string>)) query[`metadata[${k}]`] = v;
      return api.request("GET", "/v1/geofences", { query });
    },
  },
  {
    name: "get_geofence",
    title: "Get a geofence",
    description: "One geofence by tag and externalId, with its geometry and settings.",
    access: "secret",
    writes: false,
    annotations: read,
    input: { tag, externalId },
    run: (api, a) => api.request("GET", geofencePath(a.tag, a.externalId)),
  },
  {
    name: "list_geofence_users",
    title: "Users inside a geofence",
    description: "The tracked users currently inside one geofence.",
    access: "secret",
    writes: false,
    annotations: read,
    input: { tag, externalId, limit: limit(1000, 100) },
    run: (api, a) => api.request("GET", geofencePath(a.tag, a.externalId, "/users"), { query: { limit: a.limit } }),
  },
  {
    name: "upsert_geofence",
    title: "Create or replace a geofence",
    description:
      "Create a geofence, or fully replace the one with the same tag and externalId. " +
      "circle: center (or address) + radius in meters. polygon: geometry. isochrone: center (or address) + minutes (1–60) + mode, the area reachable in that travel time. " +
      "Operating hours are read in the time zone at the geofence's location unless timezone is set. " +
      "externalProjectId + externalTaskId (optional, set both) link it to your own project and task; a pair another geofence already has fails with 409 task_taken.",
    access: "secret",
    writes: true,
    annotations: idempotentWrite,
    input: {
      type: z.enum(["circle", "polygon", "isochrone"]),
      tag,
      externalId,
      externalProjectId: externalProjectId.nullable().optional(),
      externalTaskId: externalTaskId.nullable().optional(),
      center: point.optional().describe("Circle or isochrone center"),
      address: z.string().min(3).max(256).optional().describe("Instead of center, an address to geocode"),
      radius: z.number().min(10).max(100_000).optional().describe("Circle radius in meters"),
      geometry: polygonish.optional().describe("Polygon geofence shape"),
      minutes: z.number().int().min(1).max(60).optional().describe("Isochrone travel time"),
      mode: travelMode.optional().describe("Isochrone travel mode (default car)"),
      description: z.string().max(256).optional(),
      metadata: metadata.optional(),
      enabled: z.boolean().optional(),
      dwellThresholdMinutes: z.number().int().min(1).max(1440).nullable().optional().describe("Minutes inside before a dwell event"),
      userIds: z.array(z.string().min(1).max(128)).max(1000).optional().describe("Only these users trigger events; empty = everyone"),
      ip: z.array(z.string()).max(100).optional().describe("Only requests from these IPs, wildcards (8.8.8.*) or CIDR ranges"),
      stopDetection: z.boolean().nullable().optional().describe("Entry needs the user stopped; null = project default"),
      operatingHours: operatingHours.nullable().optional(),
      timezone: z.string().max(64).nullable().optional().describe("IANA zone to override the location's zone"),
      disableAfter: isoTime.nullable().optional(),
      deleteAfter: isoTime.nullable().optional(),
    },
    run: (api, a) => api.request("POST", "/v1/geofences", { body: a }),
  },
  {
    name: "import_geofences",
    title: "Import geofences",
    description:
      "Create or replace many geofences at once from a GeoJSON FeatureCollection (polygons become polygon geofences, points become circles using a radius property, default 100 m) " +
      "or from CSV text (columns: type, tag, externalId, externalProjectId, externalTaskId, description, coordinates or address, radius, mode, enabled, metadata.{key}, operatingHours.{day}, timezone, …; " +
      "coordinates are longitude first, \"139.70,35.66\" for a center or a JSON ring array for a polygon; for isochrones radius is minutes). " +
      "All-or-nothing: any invalid row fails the whole import. Give featureCollection or csv, not both.",
    access: "secret",
    writes: true,
    annotations: idempotentWrite,
    input: {
      featureCollection: z
        .object({ type: z.literal("FeatureCollection"), features: z.array(z.any()).min(1).max(10_000) })
        .optional(),
      csv: z.string().min(1).optional(),
      tag: tag.optional().describe("GeoJSON: tag for every feature"),
      tagProperty: z.string().optional().describe("GeoJSON: property holding each feature's tag"),
      externalIdProperty: z.string().optional().describe("GeoJSON: property holding each feature's externalId"),
      descriptionProperty: z.string().optional(),
    },
    run: (api, { csv, featureCollection, ...rest }) => {
      if (!!csv === !!featureCollection) throw new Error("Give either featureCollection or csv.");
      return api.request("POST", "/v1/geofences/import", { body: csv ? { csv } : { featureCollection, ...rest } });
    },
  },
  {
    name: "delete_geofence",
    title: "Delete a geofence",
    description: "Permanently delete one geofence. Users inside it get an exit event.",
    access: "secret",
    writes: true,
    annotations: idempotentWrite,
    input: { tag, externalId },
    run: async (api, a) => (await api.request("DELETE", geofencePath(a.tag, a.externalId))) ?? { deleted: true },
  },
  {
    name: "refresh_isochrones",
    title: "Recompute isochrone geofences",
    description:
      "Recompute isochrone geofences' polygons from their stored center, minutes and mode, with the routing engine. Only the polygon changes, and no events are sent. " +
      "With tag and externalId, that one geofence. Otherwise up to limit (1 to 25) isochrones in id order, optionally one tag and only those computed before computedBefore; pass the result's next as after to continue. " +
      "Each recompute counts as an API call; at most 1000 per project per hour.",
    access: "secret",
    writes: true,
    annotations: write,
    input: {
      tag: tag.optional(),
      externalId: externalId.optional().describe("With tag: recompute just this geofence"),
      after: z.string().uuid().optional().describe("The next value of the previous call"),
      computedBefore: isoTime.optional().describe("Only polygons computed before this time (or never recorded)"),
      limit: z.number().int().min(1).max(25).optional().describe("Max isochrones (default 25)"),
    },
    run: (api, { tag, externalId, ...rest }) => {
      if (externalId === undefined) return api.request("POST", "/v1/geofences/refresh-isochrones", { body: { tag, ...rest } });
      if (tag === undefined) throw new Error("externalId needs its tag.");
      if (Object.values(rest).some((v) => v !== undefined)) throw new Error("after, computedBefore and limit are for a bulk recompute, not one geofence.");
      return api.request("POST", geofencePath(tag, externalId, "/refresh"));
    },
  },

  /* ---- users ---- */
  {
    name: "list_users",
    title: "List tracked users",
    description: "Tracked users with their last location, most recently seen first.",
    access: "secret",
    writes: false,
    annotations: read,
    input: { q: z.string().optional().describe("Search in userId and description"), updatedAfter: isoTime.optional(), updatedBefore: isoTime.optional(), limit: limit(1000, 100) },
    run: (api, a) => api.request("GET", "/v1/users", { query: a }),
  },
  {
    name: "search_users",
    title: "Find users near a point",
    description: "Tracked users whose last location is within a radius of a coordinate (default: seen in the last 7 days).",
    access: "secret",
    writes: false,
    annotations: read,
    input: { latitude, longitude, radius: radius(50_000), updatedAfter: isoTime.optional(), limit: limit(100, 50) },
    run: (api, a) => searchNear(api, "/v1/search/users", a),
  },
  {
    name: "get_user",
    title: "Get a tracked user",
    description: "One tracked user: last location, current geofences, place, region, trip and fraud state.",
    access: "secret",
    writes: false,
    annotations: read,
    input: { userId },
    run: (api, a) => api.request("GET", `/v1/users/${seg(a.userId)}`),
  },
  {
    name: "delete_user",
    title: "Delete a tracked user",
    description: "Permanently delete a tracked user together with their events and trips.",
    access: "secret",
    writes: true,
    annotations: idempotentWrite,
    input: { userId },
    run: async (api, a) => (await api.request("DELETE", `/v1/users/${seg(a.userId)}`)) ?? { deleted: true },
  },

  /* ---- events ---- */
  {
    name: "list_events",
    title: "List events",
    description:
      "Location events, newest first: user.entered_geofence, user.exited_geofence, user.dwelled_in_geofence, place, region, beacon and trip events. Filter by type, user, geofence, trip, verification or date.",
    access: "secret",
    writes: false,
    annotations: read,
    input: {
      types: z.array(z.string()).optional().describe("Event types, e.g. [\"user.entered_geofence\"]"),
      userId: userId.optional(),
      geofenceTag: tag.optional(),
      geofenceExternalId: z.string().optional(),
      externalProjectId: z.string().optional().describe("Events at a geofence or on a trip with your project id"),
      externalTaskId: z.string().optional().describe("Events at a geofence or on a trip with your task id"),
      tripId: z.string().optional(),
      verification: z.enum(["accepted", "rejected", "unverified"]).optional(),
      createdAfter: isoTime.optional(),
      createdBefore: isoTime.optional(),
      limit: limit(1000, 100),
    },
    run: (api, a) => api.request("GET", "/v1/events", { query: a }),
  },
  {
    name: "get_event",
    title: "Get an event",
    description: "One event by id.",
    access: "secret",
    writes: false,
    annotations: read,
    input: { id: z.string().min(1) },
    run: (api, a) => api.request("GET", `/v1/events/${seg(a.id)}`),
  },
  {
    name: "verify_event",
    title: "Verify an event",
    description: "Mark an event as accepted, rejected or unverified (e.g. after checking a geofence entry was real).",
    access: "secret",
    writes: true,
    annotations: idempotentWrite,
    input: { id: z.string().min(1), verification: z.enum(["accepted", "rejected", "unverified"]) },
    run: (api, a) => api.request("POST", `/v1/events/${seg(a.id)}/verification`, { body: { verification: a.verification } }),
  },
  {
    name: "delete_event",
    title: "Delete an event",
    description: "Permanently delete one event.",
    access: "secret",
    writes: true,
    annotations: idempotentWrite,
    input: { id: z.string().min(1) },
    run: async (api, a) => (await api.request("DELETE", `/v1/events/${seg(a.id)}`)) ?? { deleted: true },
  },

  /* ---- trips ---- */
  {
    name: "list_trips",
    title: "List trips",
    description: "Trips, filtered by status, user, destination, delay or date.",
    access: "secret",
    writes: false,
    annotations: read,
    input: {
      status: z.array(z.enum(["started", "approaching", "arrived", "expired", "completed", "canceled"])).optional(),
      userId: userId.optional(),
      externalId: z.string().optional(),
      externalProjectId: z.string().optional().describe("Trips with your project id"),
      externalTaskId: z.string().optional().describe("Trips with your task id"),
      destinationGeofenceTag: tag.optional(),
      destinationGeofenceExternalId: z.string().optional(),
      delayed: z.boolean().optional().describe("Only trips running late against scheduledArrivalAt"),
      createdAfter: isoTime.optional(),
      createdBefore: isoTime.optional(),
      limit: limit(1000, 500),
    },
    run: (api, a) => api.request("GET", "/v1/trips", { query: { ...a, delayed: a.delayed ? "true" : undefined } }),
  },
  {
    name: "get_trip",
    title: "Get a trip",
    description: "One trip by id or externalId, with its status, ETA and delay.",
    access: "secret",
    writes: false,
    annotations: read,
    input: { id: z.string().min(1).describe("Trip id or externalId") },
    run: (api, a) => api.request("GET", `/v1/trips/${seg(a.id)}`),
  },
  {
    name: "skip_trip_stop",
    title: "Skip a trip stop",
    description:
      "Mark a pending or approaching stop of an active trip with stops as skipped; skipping the current stop makes the next one current. The last stop can't be skipped (complete or cancel the trip instead). Sends user.updated_trip.",
    access: "secret",
    writes: true,
    annotations: write,
    input: {
      id: z.string().min(1).describe("Trip id or externalId"),
      index: z.number().int().min(0).max(24).describe("The stop's index, from 0"),
    },
    run: (api, a) => api.request("POST", `/v1/trips/${seg(a.id)}/stops/${a.index}/skip`),
  },
  {
    name: "delete_trip",
    title: "Delete a trip",
    description: "Permanently delete a trip.",
    access: "secret",
    writes: true,
    annotations: idempotentWrite,
    input: { id: z.string().min(1).describe("Trip id or externalId") },
    run: async (api, a) => (await api.request("DELETE", `/v1/trips/${seg(a.id)}`)) ?? { deleted: true },
  },

  /* ---- places ---- */
  {
    name: "list_places",
    title: "List custom places",
    description: "This project's own places (not OpenStreetMap ones).",
    access: "secret",
    writes: false,
    annotations: read,
    input: { limit: limit(1000, 100) },
    run: (api, a) => api.request("GET", "/v1/places", { query: a }),
  },
  {
    name: "upsert_place",
    title: "Create or replace a custom place",
    description: "Add a place to the project, as a point or a polygon footprint. Replaces the place with the same externalId.",
    access: "secret",
    writes: true,
    annotations: idempotentWrite,
    input: {
      name: z.string().min(1).max(256),
      geometry: z.union([point, polygonish]),
      categories: z.array(z.string().regex(/^[a-z0-9_-]+$/)).max(10).optional(),
      chain: z.object({ slug: z.string().regex(/^[a-z0-9_-]+$/).max(64), name: z.string().min(1).max(128) }).nullable().optional(),
      externalId: externalId.optional(),
      metadata: z.record(z.string(), z.unknown()).optional(),
    },
    run: (api, a) => api.request("POST", "/v1/places", { body: a }),
  },
  {
    name: "delete_place",
    title: "Delete a custom place",
    description: "Permanently delete one of the project's places, by id or externalId.",
    access: "secret",
    writes: true,
    annotations: idempotentWrite,
    input: { id: z.string().min(1).describe("Place id or externalId") },
    run: async (api, a) => (await api.request("DELETE", `/v1/places/${seg(a.id)}`)) ?? { deleted: true },
  },

  /* ---- beacons ---- */
  {
    name: "list_beacons",
    title: "List beacons",
    description: "The project's iBeacon and Eddystone beacons.",
    access: "secret",
    writes: false,
    annotations: read,
    input: { tag: tag.optional(), externalId: externalId.optional(), limit: limit(1000, 100) },
    run: (api, a) => api.request("GET", "/v1/beacons", { query: a }),
  },
  {
    name: "get_beacon",
    title: "Get a beacon",
    description: "One beacon by tag and externalId.",
    access: "secret",
    writes: false,
    annotations: read,
    input: { tag, externalId },
    run: (api, a) => api.request("GET", `/v1/beacons/${seg(a.tag)}/${seg(a.externalId)}`),
  },
  {
    name: "upsert_beacon",
    title: "Create or replace a beacon",
    description: "Register an iBeacon (uuid, major, minor) or Eddystone (uid, instance) beacon. Replaces the one with the same tag and externalId.",
    access: "secret",
    writes: true,
    annotations: idempotentWrite,
    input: {
      type: z.enum(["ibeacon", "eddystone"]),
      tag,
      externalId,
      uuid: z.string().uuid().optional().describe("iBeacon proximity UUID"),
      major: z.union([z.string(), z.number()]).optional(),
      minor: z.union([z.string(), z.number()]).optional(),
      uid: z.string().regex(/^[0-9a-fA-F]{20}$/).optional().describe("Eddystone namespace, 20 hex characters"),
      instance: z.string().regex(/^[0-9a-fA-F]{12}$/).optional().describe("Eddystone instance, 12 hex characters"),
      description: z.string().max(256).optional(),
      metadata: metadata.optional(),
      enabled: z.boolean().optional(),
      location: point.nullable().optional().describe("Where the beacon is installed"),
    },
    run: (api, a) => api.request("POST", "/v1/beacons", { body: a }),
  },
  {
    name: "delete_beacon",
    title: "Delete a beacon",
    description: "Permanently delete one beacon.",
    access: "secret",
    writes: true,
    annotations: idempotentWrite,
    input: { tag, externalId },
    run: async (api, a) =>
      (await api.request("DELETE", `/v1/beacons/${seg(a.tag)}/${seg(a.externalId)}`)) ?? { deleted: true },
  },

  /* ---- hosted datasets ---- */
  {
    name: "list_datasets",
    title: "List hosted datasets",
    description:
      "The project's hosted datasets, or one by name: geometry type, typed columns, feature count, size, bounds, and whether its own live vector tiles are on (tiles, tilesStatus and their URLs). Tilesets made from them serve live vector tiles too.",
    access: "secret",
    writes: false,
    annotations: read,
    input: { name: dataset.optional().describe("Just this dataset") },
    run: (api, a) => (a.name === undefined ? api.request("GET", "/v1/datasets") : api.request("GET", datasetPath(a.name))),
  },
  {
    name: "get_features",
    title: "Read features from a dataset",
    description:
      "One feature by id, or a page of a dataset's features as a GeoJSON FeatureCollection, optionally only those in a bbox and matching filters, with only some properties. " +
      "Pass the result's nextCursor as cursor for the next page; it's null on the last one. count adds the number of matches (it stops past 100,000: countCapped); with count, limit 0 returns only the count.",
    access: "secret",
    writes: false,
    annotations: read,
    input: {
      dataset,
      id: featureId.optional().describe("Just this feature"),
      ...featureQuery,
      limit: z.number().int().min(0).max(1000).optional().describe("Max results (default 100, max 1000; 0 only with count)"),
      cursor: z.string().max(64).optional().describe("nextCursor from the previous page"),
      count: z.boolean().optional().describe("Also count every match, whatever the cursor"),
    },
    run: (api, { dataset, id, limit, cursor, count, ...q }) => {
      if (id === undefined) return api.request("GET", featuresPath(dataset) + queryString(q, { limit, cursor, count: count || undefined }));
      if (Object.values(q).some((v) => v !== undefined) || limit !== undefined || cursor !== undefined || count)
        throw new Error("id reads one feature: leave out bbox, filter, properties, limit, cursor and count.");
      return api.request("GET", featuresPath(dataset, `/${seg(String(id))}`));
    },
  },
  {
    name: "export_dataset",
    title: "Export a dataset",
    description:
      "The whole dataset, or what bbox and filters match, as one GeoJSON FeatureCollection (up to 2 MB here; use get_features to page through more). Counts as one API call.",
    access: "secret",
    writes: false,
    annotations: read,
    input: { dataset, ...featureQuery },
    run: (api, { dataset, ...q }) => api.request("GET", datasetPath(dataset, "/export") + queryString(q), { maxBytes: 2_000_000 }),
  },
  {
    name: "get_dataset_imports",
    title: "Dataset imports",
    description: "A dataset's file imports, newest first (the last 50), or one by id: status (queued, running, done or failed), its message, rows read and written.",
    access: "secret",
    writes: false,
    annotations: read,
    input: { dataset, id: z.string().uuid().optional().describe("Just this import") },
    run: (api, a) => api.request("GET", datasetPath(a.dataset, a.id === undefined ? "/imports" : `/imports/${seg(a.id)}`)),
  },
  {
    name: "create_dataset",
    title: "Create a hosted dataset",
    description:
      "Create an empty dataset: a table for the project's own features with typed columns (at most 50). geometryType fixes the kind of geometry; left out, any kind. " +
      "tiles: true serves the dataset's own live vector tiles, which show every column and feature id to any key of the project, publishable keys in web pages included; it's off by default, and a tileset can serve only some columns instead.",
    access: "secret",
    writes: true,
    annotations: write,
    input: {
      name: dataset,
      description: z.string().max(500).optional(),
      geometryType: z.enum(["Point", "LineString", "Polygon"]).optional(),
      columns: z.array(z.object({ name: column, type: columnType })).max(50).optional(),
      tiles: z.boolean().optional(),
    },
    run: (api, a) => api.request("POST", "/v1/datasets", { body: a }),
  },
  {
    name: "update_dataset",
    title: "Rename or describe a dataset, or turn its tiles on or off",
    description:
      "Change a dataset's name or description, or turn its own live vector tiles on or off (when on, they show every column and feature id to any key of the project). A dataset a tileset uses can't be renamed (409 dataset_in_use).",
    access: "secret",
    writes: true,
    annotations: idempotentWrite,
    input: {
      dataset,
      name: dataset.optional().describe("A new name"),
      description: z.string().max(500).nullable().optional().describe("null clears it"),
      tiles: z.boolean().optional(),
    },
    run: (api, { dataset, ...body }) => api.request("PATCH", datasetPath(dataset), { body }),
  },
  {
    name: "delete_dataset",
    title: "Delete a hosted dataset",
    description: "Permanently delete a dataset and every feature in it. A dataset a tileset uses can't be deleted (409 dataset_in_use).",
    access: "secret",
    writes: true,
    annotations: idempotentWrite,
    input: { dataset },
    run: async (api, a) => (await api.request("DELETE", datasetPath(a.dataset))) ?? { deleted: true },
  },
  {
    name: "change_dataset_column",
    title: "Add or remove a dataset column",
    description:
      "Add a typed column to a dataset (existing features get no value), or remove one and its values from every feature. A column a tileset shows can't be removed (409 dataset_in_use). Returns the dataset.",
    access: "secret",
    writes: true,
    annotations: write,
    input: {
      dataset,
      action: z.enum(["add", "remove"]),
      column,
      type: columnType.optional().describe("Needed to add"),
    },
    run: (api, a) => {
      if (a.action === "remove") return api.request("DELETE", datasetPath(a.dataset, `/columns/${seg(a.column)}`));
      if (!a.type) throw new Error("Adding a column needs its type.");
      return api.request("POST", datasetPath(a.dataset, "/columns"), { body: { name: a.column, type: a.type } });
    },
  },
  {
    name: "import_dataset_file",
    title: "Import a file into a dataset",
    description:
      "Load a GeoJSON, CSV, KML, GML or GPX file's text into a dataset (up to 5 MB here, less if the plan's import size is smaller). It runs in the background: this returns the queued import, and get_dataset_imports follows it. " +
      "A CSV needs longitude and latitude columns (lon, lng, longitude or x; lat, latitude or y). mode: append adds every feature as new; upsert adds or replaces by idProperty; replace makes the file the whole dataset. " +
      "A field that isn't a column fails the import, unless autoColumns adds it. Each feature written counts as a feature write.",
    access: "secret",
    writes: true,
    annotations: write,
    input: {
      dataset,
      filename: z
        .string()
        .max(255)
        .regex(/^[^/\\]*\.(geojson|json|csv|kml|gml|gpx)$/i)
        .describe("The file's name; its extension says what it is: .geojson, .json, .csv, .kml, .gml or .gpx"),
      content: z.string().min(1).max(5_000_000).describe("The file's text"),
      mode: z.enum(["append", "upsert", "replace"]).optional().describe("Default upsert with idProperty, append without"),
      idProperty: z.string().min(1).max(128).optional().describe("The field that holds each feature's id; needed for upsert"),
      autoColumns: z.boolean().optional().describe("Add a column, typed from its values, for each field the dataset doesn't have"),
      layer: z.string().min(1).max(255).optional().describe("Which layer, in a file that has several"),
    },
    run: (api, { dataset, content, filename, mode, idProperty, autoColumns, layer }) =>
      api.request("POST", datasetPath(dataset, "/import") + queryString({}, { filename, mode, idProperty, autoColumns: autoColumns || undefined, layer }), {
        body: content,
        contentType: "application/octet-stream",
      }),
  },
  {
    name: "upsert_features",
    title: "Add or replace features in a dataset",
    description:
      "Write up to 1000 GeoJSON features in one transaction: a feature whose id is in the dataset is replaced (properties it leaves out become null), one that isn't is added. " +
      "Properties must be the dataset's columns, with matching types (see list_datasets). Each feature counts as one feature write; the tiles that show it update.",
    access: "secret",
    writes: true,
    annotations: idempotentWrite,
    input: {
      dataset,
      features: z
        .array(
          z.object({
            type: z.literal("Feature"),
            id: featureId,
            geometry: z
              .object({ type: z.string(), coordinates: z.array(z.any()) })
              .describe("GeoJSON geometry in WGS84, [longitude, latitude] order, of the dataset's geometry type"),
            properties: z.record(z.string(), z.any()).nullable().optional().describe("Values for the dataset's columns"),
          }),
        )
        .min(1)
        .max(1000),
    },
    run: (api, a) => api.request("POST", featuresPath(a.dataset), { body: { upsert: a.features } }),
  },
  {
    name: "patch_features",
    title: "Change features in a dataset",
    description:
      "Change up to 1000 existing features in one transaction: the properties a patch names are set (null clears one) and the rest are kept; a geometry replaces the one there. " +
      "An id that isn't in the dataset fails the whole call (404). With one patch the result is the feature as it is now; with more, the counts. Each feature counts as one feature write.",
    access: "secret",
    writes: true,
    annotations: idempotentWrite,
    input: {
      dataset,
      patches: z
        .array(
          z.object({
            id: featureId,
            geometry: geometry.optional(),
            properties: z.record(z.string(), z.any()).optional().describe("Values for the dataset's columns; null clears one"),
          }),
        )
        .min(1)
        .max(1000),
    },
    run: (api, { dataset, patches }) => {
      if (patches.length > 1) return api.request("POST", featuresPath(dataset), { body: { patch: patches } });
      const { id, ...body } = patches[0];
      return api.request("PATCH", featuresPath(dataset, `/${seg(String(id))}`), { body });
    },
  },
  {
    name: "delete_features",
    title: "Delete features from a dataset",
    description: "Permanently delete up to 1000 features by id, in one transaction. Ids that aren't in the dataset are skipped.",
    access: "secret",
    writes: true,
    annotations: idempotentWrite,
    input: { dataset, ids: z.array(featureId).min(1).max(1000) },
    run: (api, a) => api.request("POST", featuresPath(a.dataset), { body: { delete: a.ids } }),
  },

  /* ---- fraud ---- */
  {
    name: "block_users",
    title: "Block users",
    description:
      "Block up to 500 users, optionally for a limited time. Their locations still update but fail the fraud check (user.fraud.blocked); with the project setting \"No events on failed checks\" they also produce no events.",
    access: "secret",
    writes: true,
    annotations: idempotentWrite,
    input: {
      items: z
        .array(z.object({ userId, durationMs: z.number().int().positive().optional().describe("Block length; omit for indefinitely"), description: z.string().max(256).optional() }))
        .min(1)
        .max(500),
    },
    run: (api, a) => api.request("POST", "/v1/fraud/block", { body: a }),
  },
  {
    name: "unblock_users",
    title: "Unblock users",
    description: "Lift the block on up to 500 users.",
    access: "secret",
    writes: true,
    annotations: idempotentWrite,
    input: { items: z.array(z.object({ userId })).min(1).max(500) },
    run: (api, a) => api.request("POST", "/v1/fraud/unblock", { body: a }),
  },
  {
    name: "check_fraud",
    title: "Fraud-check a location",
    description:
      "Score a location fix as /v1/track would, without storing anything or sending events: passed, score, level, signals and failure reasons, whether the user is blocked, and what the project's rules would do. " +
      "With userId the fix is compared with that user's history. Paid plans only (402 plan_limit on the Sandbox); counts as one API call.",
    access: "secret",
    writes: false,
    annotations: read,
    input: { userId: userId.optional(), ...fix },
    run: (api, a) => api.request("POST", "/v1/fraud/check", { body: a }),
  },
  {
    name: "list_fraud_signals",
    title: "List fraud signals",
    description: "Fraud signals that fired on tracked locations, newest first, optionally for one user or one signal code, since a time. Pass the last signal's id as before for the next page.",
    access: "secret",
    writes: false,
    annotations: read,
    input: {
      userId: userId.optional(),
      code: z.string().min(1).max(64).optional().describe("A signal code, e.g. fraud_jumped_single_device or fraud_ip_datacenter"),
      since: isoTime.optional(),
      before: z.string().uuid().optional().describe("The id of the last signal on the previous page"),
      limit: limit(100, 50),
    },
    run: (api, a) => api.request("GET", "/v1/fraud/signals", { query: a }),
  },
  {
    name: "get_fraud_user",
    title: "A user's fraud state",
    description: "One tracked user's fraud state, as get_user shows it, and their latest 50 fraud signals.",
    access: "secret",
    writes: false,
    annotations: read,
    input: { userId },
    run: (api, a) => api.request("GET", `/v1/fraud/users/${seg(a.userId)}`),
  },

  /* ---- hosted tilesets ---- */
  {
    name: "list_tilesets",
    title: "List hosted tilesets",
    description:
      "The project's tilesets over hosted datasets, oldest first, or one by name: layers, zooms, status, and the TileJSON and tile URLs (they take a publishable key). " +
      "With pre-built tiles, tilesMode is built, build is the open or last build, and builtAt and builtBytes describe the file served. Tilesets over your own database are managed in the dashboard and aren't listed.",
    access: "secret",
    writes: false,
    annotations: read,
    input: { name: tilesetName.optional().describe("Just this tileset") },
    run: (api, a) => (a.name === undefined ? api.request("GET", "/v1/tilesets") : api.request("GET", tilesetPath(a.name))),
  },
  {
    name: "create_tileset",
    title: "Create a hosted tileset",
    description:
      "Make a tileset of live vector tiles from 1 to 20 hosted datasets, one layer each, and start it. If the start fails the tileset is kept: deployError and its status say why, and deploy_tileset tries again. " +
      "The plan sets how many tilesets and layers are allowed (402 plan_limit).",
    access: "secret",
    writes: true,
    annotations: write,
    input: {
      name: tilesetName,
      minZoom: zoom.optional().describe("Default 0"),
      maxZoom: zoom.optional().describe("Default 14"),
      layers: z.array(hostedLayer).min(1).max(20),
      attribution: z.string().max(500).optional(),
      description: z.string().max(500).optional(),
    },
    run: (api, a) => api.request("POST", "/v1/tilesets", { body: a }),
  },
  {
    name: "update_tileset",
    title: "Change a hosted tileset",
    description:
      "Change a tileset's zooms, layers (the whole list), attribution or description. New layers restart it; if that can't happen yet the change is saved and the answer is 503 worker_unavailable (deploy_tileset retries). " +
      "tiles: built turns pre-built tiles on (the whole tileset built into a file and served from it, still following every write; on demand until the first build is in), within the plan's built tilesets (402 plan_limit, and nothing in the call is saved); on_demand turns them off.",
    access: "secret",
    writes: true,
    annotations: idempotentWrite,
    input: {
      name: tilesetName,
      minZoom: zoom.optional(),
      maxZoom: zoom.optional(),
      layers: z.array(hostedLayer).min(1).max(20).optional(),
      attribution: z.string().max(500).nullable().optional().describe("null clears it"),
      description: z.string().max(500).nullable().optional().describe("null clears it"),
      tiles: z
        .enum(["built", "on_demand"])
        .optional()
        .describe("built: pre-built tiles on (counts against the plan's built tilesets); on_demand: off, open builds canceled"),
    },
    run: (api, { name, ...body }) => api.request("PATCH", tilesetPath(name), { body }),
  },
  {
    name: "deploy_tileset",
    title: "Start a hosted tileset again",
    description: "Start a tileset again: after a failed start, a pause, or a 503 on a change.",
    access: "secret",
    writes: true,
    annotations: idempotentWrite,
    input: { name: tilesetName },
    run: (api, a) => api.request("POST", tilesetPath(a.name, "/deploy")),
  },
  {
    name: "delete_tileset",
    title: "Delete a hosted tileset",
    description: "Permanently delete a tileset and stop it. The datasets it used stay.",
    access: "secret",
    writes: true,
    annotations: idempotentWrite,
    input: { name: tilesetName },
    run: async (api, a) => (await api.request("DELETE", tilesetPath(a.name))) ?? { deleted: true },
  },
  {
    name: "build_tileset",
    title: "Build a tileset's pre-built tiles now",
    description:
      "Build a tileset with pre-built tiles on (update_tileset tiles: built) again now. Returns the build queued, or the open one if there is one. A build counts against the plan's builds a month once it starts. " +
      "Errors: 400 not_built (pre-built tiles off), 409 not_running (paused or failed: deploy_tileset first), 402 plan_limit, 429 build_backoff after two failed builds in a row (it says when to try again).",
    access: "secret",
    writes: true,
    annotations: write,
    input: { name: tilesetName },
    run: (api, a) => api.request("POST", tilesetPath(a.name, "/build")),
  },
  {
    name: "list_tileset_builds",
    title: "List a tileset's builds",
    description:
      "A tileset's last 20 builds, newest first: reason (first, manual, definition, stale, compact), status (queued, running, built, swapping, done, failed, canceled), rows, tiles, bytes, error and times.",
    access: "secret",
    writes: false,
    annotations: read,
    input: { name: tilesetName },
    run: (api, a) => api.request("GET", tilesetPath(a.name, "/builds")),
  },
  {
    name: "cancel_tileset_build",
    title: "Cancel a tileset build",
    description: "Cancel an open build of a tileset. A build that already ended is returned as it is; the tileset keeps serving what it served.",
    access: "secret",
    writes: true,
    annotations: idempotentWrite,
    input: { name: tilesetName, buildId },
    run: (api, a) => api.request("DELETE", tilesetPath(a.name, `/builds/${seg(a.buildId)}`)),
  },

  /* ---- georeferenced maps ---- */
  {
    name: "list_georef_maps",
    title: "List georeferenced maps",
    description:
      "The project's georeferenced map images, newest change first, or one by id: status (draft, processing, ready or failed), control points, transform and fit (residuals in meters), and once published the bounds, tile URLs (they take a publishable key) and downloadUrl (the GeoTIFF; it takes the secret key). Images are uploaded in the dashboard or with the API, not here.",
    access: "secret",
    writes: false,
    annotations: read,
    input: { id: georefId.optional().describe("Just this map") },
    run: (api, a) => (a.id === undefined ? api.request("GET", "/v1/georef/maps") : api.request("GET", georefPath(a.id))),
  },
  {
    name: "update_georef_map",
    title: "Change a georeferenced map",
    description:
      "Set a map's name, control points (the whole list), transform, resampling or crop. Points pair a pixel of the full-resolution image (origin top-left) with a [longitude, latitude]. " +
      "polynomial1 needs at least 3 enabled points, polynomial2 6, tps 3. Publish again to apply the change to the tiles.",
    access: "secret",
    writes: true,
    annotations: idempotentWrite,
    input: {
      id: georefId,
      name: z.string().min(1).max(120).optional(),
      gcps: z
        .array(
          z.object({
            id: z.string().min(1).max(64),
            pixel: z.tuple([z.number().min(0), z.number().min(0)]).describe("[x, y] in image pixels"),
            lngLat: z.tuple([z.number().min(-180).max(180), z.number().min(-85.05).max(85.05)]).describe("[longitude, latitude]"),
            enabled: z.boolean().optional(),
          }),
        )
        .max(500)
        .optional()
        .describe("Ground control points; ids unique, inside the image"),
      transform: z.enum(["polynomial1", "polynomial2", "tps"]).optional().describe("polynomial1 is affine, tps a thin-plate spline"),
      resampling: z.enum(["near", "bilinear", "cubic", "lanczos"]).optional(),
      cropPixels: z
        .array(z.tuple([z.number(), z.number()]))
        .min(3)
        .max(200)
        .nullable()
        .optional()
        .describe("A polygon in image pixels that hides the margin; null clears it"),
    },
    run: (api, { id, ...body }) => api.request("PATCH", georefPath(id), { body }),
  },
  {
    name: "publish_georef_map",
    title: "Publish a georeferenced map",
    description:
      "Warp and tile the map as it was last saved. It runs in the background: status is processing, then ready (with bounds and tile URLs) or failed (statusMessage says why); list_georef_maps with its id shows which. Fails with too few enabled points for the transform, or while it's already processing. Republishing replaces the tiles.",
    access: "secret",
    writes: true,
    annotations: write,
    input: { id: georefId },
    run: (api, a) => api.request("POST", georefPath(a.id, "/publish")),
  },
  {
    name: "delete_georef_map",
    title: "Delete a georeferenced map",
    description: "Permanently delete a map with its image, GeoTIFF and tiles.",
    access: "secret",
    writes: true,
    annotations: idempotentWrite,
    input: { id: georefId },
    run: async (api, a) => (await api.request("DELETE", georefPath(a.id))) ?? { deleted: true },
  },
];

/**
 * The tools a key can use: a publishable key gets only publishable tools, without their secret-key inputs; read-only
 * mode drops tools that write.
 */
export function availableTools(keyKind: "secret" | "publishable" | "unknown", readOnly: boolean): ToolDef[] {
  return tools
    .filter((t) => (keyKind === "publishable" ? t.access === "publishable" : true) && !(readOnly && t.writes))
    .map((t) => (keyKind === "publishable" && t.secretInputs ? forPublishable(t) : t));
}

function forPublishable(t: ToolDef): ToolDef {
  const input = Object.fromEntries(Object.entries(t.input).filter(([k]) => !t.secretInputs!.includes(k)));
  return { ...t, input };
}
