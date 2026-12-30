# MapSocket MCP server

A [Model Context Protocol](https://modelcontextprotocol.io) server for [MapSocket](https://mapsocket.com). It
lets an AI assistant (Claude, Cursor, VS Code and other MCP clients) work with one MapSocket project:
- manage geofences
- look up which geofences a point is in, and elevations along a path
- track users and run trips, with stops
- read events
- manage places and beacons
- check locations for fraud, and block users
- manage hosted datasets, their features and the tilesets made from them
- edit and publish georeferenced maps

It talks to the public API (`/v1` and `/t`) with a project API key.

## Hosted: https://mcp.mapsocket.com/mcp

Nothing to install. The same tools over Streamable HTTP:

- **Claude**: Settings → Connectors → Add custom connector, paste the URL, sign in to MapSocket and pick a project.
- **ChatGPT**: Settings → Apps & Connectors → Advanced → Developer mode, then Create with the URL and OAuth.
- **Groq, OpenAI and Anthropic APIs**: a remote MCP tool with `server_url` set to the URL and
  `headers: { "Authorization": "Bearer sk_live_…" }`.
- **Claude Code**: `claude mcp add --transport http mapsocket https://mcp.mapsocket.com/mcp`
- **Cursor and others**: `{ "url": "https://mcp.mapsocket.com/mcp", "headers": { "Authorization": "Bearer sk_live_…" } }`

**https://assistants.mapsocket.com/mcp** is a read-only version for assistant directories: geofences, places, beacons,
location checks and elevation, with no tracked users, events or trips. OAuth only.

OAuth connections are read-only unless you tick "Allow changes" when you connect. Key callers can add
`?read_only=true` to the URL.

## Local (stdio)

Create an API key in the dashboard under **API keys**:
- A **secret key** (`sk_…`) unlocks every tool.
- A **publishable key** (`pk_…`) only unlocks the lookups, tracking and trips.

### Claude Code

```sh
claude mcp add mapsocket --env MAPSOCKET_API_KEY=sk_live_… -- npx -y @mapsocket/mcp
```

### Claude Desktop, Cursor and other clients

Add this to the client's MCP config (`claude_desktop_config.json`, `.cursor/mcp.json`, …):

```json
{
  "mcpServers": {
    "mapsocket": {
      "command": "npx",
      "args": ["-y", "@mapsocket/mcp"],
      "env": { "MAPSOCKET_API_KEY": "sk_live_…" }
    }
  }
}
```

From a checkout of this package, run `npm install && npm run build`, then use
`"command": "node", "args": ["/path/to/mcp/dist/index.js"]` instead.

### Environment

| Variable | | |
|---|---|---|
| `MAPSOCKET_API_KEY` | required | Project API key, `sk_…` or `pk_…` |
| `MAPSOCKET_API_URL` | optional | Default `https://api.mapsocket.com`. Point it at your own deployment, or `http://localhost:8787` in development. |
| `MAPSOCKET_READ_ONLY` | optional | `true` leaves out every tool that changes data or sends webhooks |

The key is sent in the `Authorization` header and never in a URL. Keep it out of shared config files; most clients
can read `env` from your shell or a secrets store.

## Tools

Every tool is annotated: lookups are read-only, and every tool that changes data is marked destructive (it can
overwrite, cancel, block or delete, or send webhooks), so clients can ask before running it.

| Key | Tools |
|---|---|
| any key, read-only | `get_location_context`, `check_points`, `check_geofence`, `search_geofences`, `search_places`, `get_elevation`, `get_elevation_profile`, `get_tilejson` |
| any key, writes | `track_location`, `create_trip`, `update_trip`: these create users and events and send the project's webhooks |
| secret key, read-only | `list_geofences`, `get_geofence`, `list_geofence_users`, `list_users`, `search_users`, `get_user`, `list_events`, `get_event`, `list_trips`, `get_trip`, `list_places`, `list_beacons`, `get_beacon`, `check_fraud`, `list_fraud_signals`, `get_fraud_user`, `list_datasets`, `get_features`, `export_dataset`, `get_dataset_imports`, `list_tilesets`, `list_tileset_builds`, `list_georef_maps` |
| secret key, writes | `upsert_geofence`, `import_geofences`, `refresh_isochrones`, `verify_event`, `skip_trip_stop`, `upsert_place`, `upsert_beacon`, `block_users`, `unblock_users`, `create_dataset`, `update_dataset`, `change_dataset_column`, `import_dataset_file`, `upsert_features`, `patch_features`, `create_tileset`, `update_tileset`, `deploy_tileset`, `build_tileset`, `cancel_tileset_build`, `update_georef_map`, `publish_georef_map` |
| secret key, deletes | `delete_geofence`, `delete_user`, `delete_event`, `delete_trip`, `delete_place`, `delete_beacon`, `delete_dataset`, `delete_features`, `delete_tileset`, `delete_georef_map` |

With a publishable key, only that key's tools are listed, without the inputs only a secret key may send (`create_trip`'s
`stops`, `externalProjectId` and `externalTaskId`; `track_location`'s `ip`). In read-only mode, only the read-only rows
are. `check_fraud` stores nothing and sends no events, so it's read-only; it needs a paid plan.

Georeferenced map images are uploaded in the dashboard or with `POST /v1/georef/maps` (a multipart file of up to
200 MB), not through a tool.

Some things to ask:
- "Draw a 10-minute walking isochrone geofence around Shibuya station, tagged store."
- "Which of these 50 delivery addresses are inside a service-area geofence?"
- "Who entered the depot geofences yesterday?"
- "Import this GeoJSON as geofences tagged park."
- "Mark stores 12 and 17 closed in the stores dataset."
- "How many stores in the stores dataset are open, and which opened this year?"
- "Make a tileset of the stores and depots datasets, with stores from zoom 10."

## Changes

### 0.4.0
- New tools for pre-built tiles: `build_tileset`, `list_tileset_builds` and `cancel_tileset_build`; `update_tileset`
  takes `tiles` (`built` or `on_demand`), and `list_tilesets` describes `tilesMode`, `build`, `builtAt` and
  `builtBytes`.

### 0.3.0
- New tools: `get_elevation_profile`, `refresh_isochrones`, `skip_trip_stop`, `get_beacon`, `check_fraud`,
  `list_fraud_signals`, `get_fraud_user`; for hosted datasets `export_dataset`, `get_dataset_imports`, `create_dataset`,
  `update_dataset` (including its own tiles), `delete_dataset`, `change_dataset_column`, `import_dataset_file` and
  `patch_features`; for hosted tilesets `list_tilesets`, `create_tileset`, `update_tileset`, `deploy_tileset` and
  `delete_tileset`; for georeferenced maps `list_georef_maps`, `update_georef_map`, `publish_georef_map` and
  `delete_georef_map`.
- `create_trip` takes `stops` (secret key). With a publishable key it no longer offers `externalProjectId` and
  `externalTaskId`, which the API refuses from one.
- `track_location` takes the device fields the API reads (`deviceOS`, `deviceMake`, `deviceModel`, `mocked`, `speed`,
  `course`, `emulator`, `rooted`, `webdriver`, `timeZone`), `beacons`, and `ip` (secret key).
- `get_features` takes `filter`, `properties` and `count`. `list_datasets` takes a `name` to read one dataset.
- The directory version's ten tools (assistants.mapsocket.com) are unchanged.

### 0.2.0
- Hosted datasets: `list_datasets`, `get_features`, `upsert_features`, `delete_features`.

## Development

```sh
npm install
npm test             # tools against a fake API, over an in-memory MCP connection
npm run build        # dist/index.js
npx @modelcontextprotocol/inspector -e MAPSOCKET_API_KEY=sk_… node dist/index.js
```

Tool definitions live in `src/tools.ts`, one entry per tool. The API contract is the
[API reference](https://mapsocket.com/docs/api/).

## License

MIT
