import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { jsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/types.js";
import { ApiError, MapSocketClient } from "./client.ts";
import { type ToolDef, availableTools } from "./tools.ts";

export const VERSION = "0.3.0";

export interface ServerOptions {
  client: MapSocketClient;
  /** Leave out every tool that changes data or sends webhooks. */
  readOnly?: boolean;
  /** Offer exactly these tools instead of the ones the key allows, with instructions that match them. */
  toolset?: { tools: ToolDef[]; instructions: string };
  /** The SDK's default (Ajv) compiles code at runtime, which Cloudflare Workers forbid; the hosted server passes another. */
  jsonSchemaValidator?: jsonSchemaValidator;
}

/** Results are JSON text. Long lists are passed through as-is; the API already caps them with `limit`. */
function ok(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

function fail(e: unknown): CallToolResult {
  const text =
    e instanceof ApiError
      ? `MapSocket API error ${e.status || ""} ${e.code}: ${e.message}`.replace(/\s+/g, " ").trim() +
        (e.code === "secret_key_required" ? " This tool needs a secret key (sk_…)." : "")
      : `Error: ${(e as Error).message ?? String(e)}`;
  return { content: [{ type: "text", text }], isError: true };
}

export function createServer({ client, readOnly = false, toolset, jsonSchemaValidator }: ServerOptions): McpServer {
  const server = new McpServer(
    { name: "mapsocket", title: "MapSocket", version: VERSION },
    {
      instructions:
        toolset?.instructions ??
        "MapSocket geofencing and location API for one project (the one the API key belongs to). " +
        "Coordinates are WGS84; tool arguments take latitude and longitude separately, while GeoJSON geometry uses [longitude, latitude]. " +
        "Geofences are identified by tag + externalId. Stateless lookups (get_location_context, check_points, check_geofence, search_*) never create users or events; " +
        "track_location, create_trip, update_trip and skip_trip_stop do, and they send the project's webhooks. check_fraud scores a fix without storing it. " +
        "Hosted datasets hold the project's own features: list_datasets, get_features and export_dataset read them; upsert_features, patch_features, delete_features and import_dataset_file change them, and their tiles follow. " +
        "Hosted tilesets serve chosen datasets as live vector tiles. Georeferenced maps are uploaded in the dashboard or with the API; these tools edit, publish and delete them.",
      jsonSchemaValidator,
    },
  );

  for (const tool of toolset?.tools ?? availableTools(client.keyKind, readOnly)) {
    server.registerTool(
      tool.name,
      { title: tool.title, description: tool.description, inputSchema: tool.input, annotations: { title: tool.title, ...tool.annotations } },
      async (args: unknown) => {
        try {
          return ok(await tool.run(client, args));
        } catch (e) {
          return fail(e);
        }
      },
    );
  }
  return server;
}
