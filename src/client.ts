/** A small client for MapSocket's key-authenticated API (`/v1` and `/t`). */

export type Query = Record<string, string | number | boolean | string[] | undefined | null>;

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export type Fetch = typeof fetch;

export class MapSocketClient {
  readonly baseUrl: string;
  private readonly key: string;
  private readonly fetchImpl: Fetch;
  private readonly userAgent: string;

  constructor(key: string, baseUrl = "https://api.mapsocket.com", fetchImpl: Fetch = fetch, userAgent = "mapsocket-mcp") {
    this.key = key;
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.fetchImpl = fetchImpl;
    this.userAgent = userAgent;
  }

  /** The key's kind, from its prefix: `secret` keys can call everything, `publishable` keys only some endpoints. */
  get keyKind(): "secret" | "publishable" | "unknown" {
    if (this.key.startsWith("sk_")) return "secret";
    if (this.key.startsWith("pk_")) return "publishable";
    return "unknown";
  }

  url(path: string, query?: Query): string {
    const u = new URL(this.baseUrl + path);
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v === undefined || v === null || v === "") continue;
      u.searchParams.set(k, Array.isArray(v) ? v.join(",") : String(v));
    }
    return u.toString();
  }

  /**
   * Calls the API and returns the parsed JSON body (or null for 204). The key goes in the Authorization header,
   * never in the URL. Non-2xx responses throw ApiError with the API's `{ error: { code, message } }`.
   */
  async request(method: string, path: string, opts: { query?: Query; body?: unknown; contentType?: string } = {}): Promise<unknown> {
    const headers: Record<string, string> = { Authorization: this.key, Accept: "application/json", "User-Agent": this.userAgent };
    let body: string | undefined;
    if (opts.body !== undefined) {
      headers["Content-Type"] = opts.contentType ?? "application/json";
      body = typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body);
    }
    let res: Response;
    try {
      res = await this.fetchImpl(this.url(path, opts.query), { method, headers, body, signal: AbortSignal.timeout(60_000) });
    } catch (e) {
      throw new ApiError(0, "network_error", `Couldn't reach ${this.baseUrl}: ${(e as Error).message}`);
    }
    if (res.status === 204) return null;
    const text = await res.text();
    let json: unknown = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = text;
      }
    }
    if (!res.ok) {
      const err = (json as { error?: { code?: string; message?: string } } | null)?.error;
      throw new ApiError(res.status, err?.code ?? `http_${res.status}`, err?.message ?? (typeof json === "string" ? json.slice(0, 500) : res.statusText));
    }
    return json;
  }
}

/**
 * One escaped path segment. `.` and `..` are refused: URLs resolve them, escaped (`%2E%2E`) or not, so
 * `/v1/geofences/store/..` would be sent as `/v1/geofences/`, another endpoint.
 */
export function seg(value: string): string {
  if (value === "." || value === "..") throw new Error(`"${value}" can't be used as an id here: URLs read it as a path step`);
  return encodeURIComponent(value);
}

/** `/v1/geofences/{tag}/{externalId}` with both parts escaped. */
export const geofencePath = (tag: string, externalId: string, suffix = "") => `/v1/geofences/${seg(tag)}/${seg(externalId)}${suffix}`;
