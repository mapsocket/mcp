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
      "Which geofences, place, country and state a coordinate is in. Stateless: tracks no user and fires no events.",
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
      "Record a location for a user, as an app would. Updates the user, may produce geofence, place, region, beacon and trip events, and sends the project's webhooks for them. Returns the user and the events.",
    access: "publishable",
    writes: true,
    annotations: write,
    input: {
      userId,
      latitude,
      longitude,
      accuracy: z.number().min(0).optional().describe("Horizontal accuracy in meters"),
      stopped: z.boolean().optional().describe("The user isn't moving; needed for stop-detection entries and place visits"),
      foreground: z.boolean().optional(),
      deviceId: z.string().max(128).optional(),
      deviceType: z.enum(["iOS", "Android", "Web", "Other"]).optional(),
      description: z.string().max(256).optional(),
      metadata: z.record(z.string(), z.unknown()).optional().describe("Up to 32 keys"),
      recordedAt: isoTime.optional().describe("When the fix was taken; default now"),
    },
    run: (api, a) => api.request("POST", "/v1/track", { body: a }),
  },
  {
    name: "create_trip",
    title: "Start a trip",
    description:
      "Start a trip for a user, optionally to a destination geofence. Cancels the user's previous active trip; reusing an externalId restarts that trip. ETAs come from routing when configured. " +
      "externalProjectId + externalTaskId (optional, set both) link it to your own project and task; a pair that another active trip has fails with 409 task_taken.",
    access: "publishable",
    writes: true,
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
    },
    run: (api, a) => api.request("POST", "/v1/trips", { body: a }),
  },
  {
    name: "update_trip",
    title: "Update a trip",
    description: "Change a trip's status (e.g. completed or canceled) or its destination, mode or schedule. id is the trip id or externalId.",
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
      "The project's hosted datasets: name, geometry type, typed columns, feature count, size and bounds. Tilesets made from them in the dashboard serve live vector tiles.",
    access: "secret",
    writes: false,
    annotations: read,
    input: {},
    run: (api) => api.request("GET", "/v1/datasets"),
  },
  {
    name: "get_features",
    title: "Read features from a dataset",
    description:
      "One feature by id, or a page of a dataset's features as a GeoJSON FeatureCollection, optionally only those whose bounding box overlaps a bbox. Pass the result's nextCursor as cursor for the next page; it's null on the last one.",
    access: "secret",
    writes: false,
    annotations: read,
    input: {
      dataset,
      id: featureId.optional().describe("Just this feature"),
      bbox: z
        .tuple([longitude, latitude, longitude, latitude])
        .optional()
        .describe("[west, south, east, north] in degrees, west ≤ east and south ≤ north"),
      limit: limit(1000, 100),
      cursor: z.string().max(64).optional().describe("nextCursor from the previous page"),
    },
    run: (api, { dataset, id, bbox, limit, cursor }) =>
      id !== undefined
        ? api.request("GET", featuresPath(dataset, `/${seg(String(id))}`))
        : api.request("GET", featuresPath(dataset), { query: { bbox, limit, cursor } }),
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
];

/** The tools a key can use: a publishable key gets only publishable tools; read-only mode drops tools that write. */
export function availableTools(keyKind: "secret" | "publishable" | "unknown", readOnly: boolean): ToolDef[] {
  return tools.filter((t) => (keyKind === "publishable" ? t.access === "publishable" : true) && !(readOnly && t.writes));
}
