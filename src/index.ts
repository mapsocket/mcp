#!/usr/bin/env node
/**
 * MapSocket MCP server over stdio.
 *
 *   MAPSOCKET_API_KEY    required: a project API key. sk_… unlocks every tool; pk_… only the lookups, tracking and trips.
 *   MAPSOCKET_API_URL    optional: default https://api.mapsocket.com (point it at your own deployment or http://localhost:8787)
 *   MAPSOCKET_READ_ONLY  optional: "true" leaves out every tool that changes data or sends webhooks
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { MapSocketClient } from "./client.ts";
import { VERSION, createServer } from "./server.ts";

const key = process.env.MAPSOCKET_API_KEY?.trim();
if (!key) {
  console.error("mapsocket-mcp: set MAPSOCKET_API_KEY to a MapSocket project API key (create one in the dashboard under API keys).");
  process.exit(1);
}
const readOnly = /^(1|true|yes)$/i.test(process.env.MAPSOCKET_READ_ONLY ?? "");
const client = new MapSocketClient(key, process.env.MAPSOCKET_API_URL || undefined, fetch, `mapsocket-mcp/${VERSION}`);

const server = createServer({ client, readOnly });
await server.connect(new StdioServerTransport());
// stdout carries the protocol; logs go to stderr.
console.error(`mapsocket-mcp ${VERSION}: ${client.keyKind} key, ${client.baseUrl}${readOnly ? ", read-only" : ""}`);
