/**
 * Which edition of the server is running, and what the customer-cloud edition
 * leaves out.
 *
 * `CAPTAIN_EDITION=byoc` selects the customer-cloud edition: the server runs
 * beside the Captain API inside the customer's cluster, in API-key mode.
 * Anything else, including unset, is the hosted product, and nothing in this
 * file changes it.
 *
 * The lists below MIRROR the API's own refusal list, so a tool the server
 * shows is never one the API refuses. The source of truth is in the `captain`
 * repository:
 *   api/app/platform/edition.py        CUT_FEATURES (ids and names, error text)
 *   api/app/platform/edition_guard.py  _PATH_RULES, _CUT_PREFIXES, _PII_FIELDS,
 *                                      _TRANSLATION_FIELDS, _FILE_FIELDS,
 *                                      VIDEO_EXTENSIONS, AUDIO_EXTENSIONS
 * A change there needs the same change here (scripts/byoc/test-edition.mjs
 * pins the copy).
 */

import { readFileSync } from "node:fs";

export const BYOC = "byoc";
export const HOSTED = "hosted";

/**
 * The edition written into the image (an EDITION file beside dist/, made by the
 * Dockerfile's `byoc` target). It wins over the environment, so the
 * customer-cloud image cannot be switched back to the hosted server, and to
 * Captain's public API, by a setting.
 */
const BAKED_EDITION = (() => {
  try {
    return readFileSync(new URL("../EDITION", import.meta.url), "utf8").trim().toLowerCase();
  } catch {
    return "";
  }
})();

export function edition(): typeof BYOC | typeof HOSTED {
  if (BAKED_EDITION === BYOC) return BYOC;
  return (process.env.CAPTAIN_EDITION || "").trim().toLowerCase() === BYOC ? BYOC : HOSTED;
}

export function isByoc(): boolean {
  return edition() === BYOC;
}

/** edition.py CUT_FEATURES: stable id, customer-facing name. */
export const CUT_FEATURES: Record<string, string> = {
  pii_masking: "PII masking",
  audio_video: "Audio and video indexing",
  youtube: "YouTube sources",
  social_video: "Social video sources",
  web_pages: "Web page sources",
  connectors: "Sign-in connector sources",
  webhooks: "Webhooks",
  query_translation: "Query translation",
  billing: "Billing and plans",
  side_products: "This API",
};

/** Same sentence the API returns in its FEATURE_NOT_OFFERED error. */
export function notOfferedMessage(feature: string, detail = ""): string {
  const message = `${CUT_FEATURES[feature] ?? feature} is not offered in this edition of Captain.`;
  return detail ? `${message} ${detail}` : message;
}

/**
 * edition_guard.py _PATH_RULES and _CUT_PREFIXES, as they apply to the paths
 * this server calls (always under /v2 or /v3).
 */
const PATH_RULES: Array<[RegExp, string]> = [
  [/\/index\/youtube(\/|$)/, "youtube"],
  [/\/index\/(instagram|tiktok)(\/|$)/, "social_video"],
  [/\/index\/url(\/|$)/, "web_pages"],
  [/\/index\/(gdrive|sharepoint|onedrive|dropbox|confluence)(\/|$)/, "connectors"],
  [/\/jobs\/[^/]+\/pii(\/|$)/, "pii_masking"],
  [/^\/v2\/webhooks(\/|$)/, "webhooks"],
  [/^\/v2\/(odyssey|datasets|convert)(\/|$)/, "side_products"],
  [/^\/(v1|agent|otel|feedback|oauth|\.well-known|mcp-app)(\/|$)/, "side_products"],
];

/** The cut feature a request path belongs to, or null. `path` starts with "/" and has no query string. */
export function cutFeatureForPath(path: string): string | null {
  for (const [pattern, feature] of PATH_RULES) if (pattern.test(path)) return feature;
  return null;
}

/**
 * Tools that do not exist in this edition, with the cut feature each belongs
 * to. Every one calls a path the API refuses (PATH_RULES above), except the
 * wizard, which calls Captain's public documentation and feedback hosts.
 */
export const HIDDEN_TOOLS: Record<string, string> = {
  captain_index_youtube: "youtube",
  captain_index_instagram: "social_video",
  captain_index_tiktok: "social_video",
  captain_index_url: "web_pages",
  captain_index_gdrive: "connectors",
  captain_index_sharepoint: "connectors",
  captain_index_onedrive: "connectors",
  captain_index_dropbox: "connectors",
  captain_index_confluence: "connectors",
  captain_get_pii_report: "pii_masking",
  captain_delete_pii_report: "pii_masking",
  captain_webhook_setup: "webhooks",
  captain_webhook_events: "webhooks",
  captain_wizard: "side_products",
};

// edition_guard.py: `mask_pii` plus _PII_FIELDS, and _TRANSLATION_FIELDS.
const PII_FIELDS = ["pii_engine", "pii_fallback", "pii_fields", "pii_instructions"];
const TRANSLATION_FIELDS = ["translate", "translate_query", "translation", "query_language", "target_language"];
// edition_guard.py _FILE_FIELDS: fields that carry one file's name or key.
const FILE_FIELDS = ["file_key", "key", "file_name", "filename", "file_uri", "path", "object_name", "blob_name", "file_path"];
const MEDIA_EXTENSIONS = new Set([
  ".mp4", ".mov", ".avi", ".mkv", ".webm", ".flv", ".wmv",
  ".mp3", ".wav", ".aac", ".flac", ".m4a", ".ogg", ".wma",
]);
const MEDIA_DETAIL = "Documents, spreadsheets, text, JSON and images can be indexed.";

/**
 * Parameters removed from every tool that has them. `transcription_language`
 * only means something for audio and video, which this edition does not index.
 */
export const STRIPPED_PARAMS: Record<string, string> = {
  mask_pii: "pii_masking",
  ...Object.fromEntries(PII_FIELDS.map((f) => [f, "pii_masking"])),
  ...Object.fromEntries(TRANSLATION_FIELDS.map((f) => [f, "query_translation"])),
  transcription_language: "audio_video",
};

/**
 * Parameters removed from one tool because they make the server itself read a
 * file from somewhere other than the Captain API: a URL it would download, or
 * a path on its own disk. This edition talks to the API and nothing else.
 */
export const STRIPPED_TOOL_PARAMS: Record<string, string[]> = {
  captain_index_file: ["urls", "paths"],
  captain_parse_upload: ["path"],
  captain_parse_document: ["path"],
  captain_parse_spreadsheet: ["path"],
};

function isMediaName(name: unknown): boolean {
  if (typeof name !== "string" || !name) return false;
  const base = name.split("?", 1)[0].toLowerCase();
  const dot = base.lastIndexOf(".");
  return dot > base.lastIndexOf("/") && MEDIA_EXTENSIONS.has(base.slice(dot));
}

const isSet = (v: unknown, empty: unknown[]): boolean =>
  !(v === undefined || v === null || empty.includes(v)
    || (Array.isArray(v) && v.length === 0)
    || (typeof v === "object" && Object.keys(v as object).length === 0));

function truthy(v: unknown): boolean {
  return typeof v === "string" ? ["1", "true", "yes", "on"].includes(v.trim().toLowerCase()) : Boolean(v);
}

/**
 * Why a tool call cannot be served in this edition, or null when it can. The
 * hosted HTTP server checks this BEFORE the call is dispatched: a stripped
 * parameter is no longer in the tool's schema, so without this check it would
 * be dropped silently and the call would run without it.
 */
export function refusalForCall(tool: string, args: Record<string, unknown> | undefined): string | null {
  const hidden = HIDDEN_TOOLS[tool];
  if (hidden) return `${tool} is not available. ${notOfferedMessage(hidden)}`;
  const a = args ?? {};
  // Same rules as edition_guard.check_fields: `mask_pii: false` is fine.
  if (truthy(a.mask_pii)) return notOfferedMessage("pii_masking", "Remove mask_pii from the request.");
  for (const f of PII_FIELDS) {
    if (isSet(a[f], [""])) return notOfferedMessage("pii_masking", `Remove ${f} from the request.`);
  }
  for (const f of TRANSLATION_FIELDS) {
    if (isSet(a[f], ["", false])) return notOfferedMessage("query_translation", `Remove ${f} from the request.`);
  }
  for (const f of STRIPPED_TOOL_PARAMS[tool] ?? []) {
    if (isSet(a[f], [""])) {
      return `\`${f}\` is not available in this edition of Captain: the server reads files only through the Captain API. ` +
        "Send the file inline, or index it from a bucket.";
    }
  }
  const names: unknown[] = FILE_FIELDS.map((f) => a[f]);
  if (Array.isArray(a.files)) for (const f of a.files) names.push((f as { name?: unknown } | null)?.name);
  if (names.some(isMediaName)) return notOfferedMessage("audio_video", MEDIA_DETAIL);
  return null;
}

// ── Tool wording ────────────────────────────────────────────────────────────

/** Exact rewrites of hosted wording that names a cut feature. Applied first. */
const REWRITES: Array<[string | RegExp, string]> = [
  ["Searches across text documents, images, video, and audio.", "Searches across text documents and images."],
  [", credits billed, YouTube mode fallbacks, and the PII report pointer when the job masked PII", ""],
  ["JSON, YAML, images, audio, and video.", "JSON, YAML and images."],
  [/Provide files one of three ways:[\s\S]*?or `files` \(inline base64\)\./, "Provide files as `files` (inline base64)."],
  ["For public web pages prefer captain_index_url; for cloud storage use the provider tools.", "For cloud storage use the provider tools."],
  ["; `original`, the original file of a document that is itself an image; or the `confluence://.../attachments/...` identity of a picture attached to a Confluence page document.",
    "; or `original`, the original file of a document that is itself an image."],
  ["Links to an original or an attachment last 15 minutes at most, and at most 25 attachment ids are signed per call.", "Links to an original last 15 minutes at most."],
  ["for a document indexed with PII masking, or for files", "for files"],
  ["(`fig_1_...`), `original`, or Confluence attachment identities, max 100 (25 attachment ids)", "(`fig_1_...`) or `original`, max 100"],
  ["'advanced' extracts tables, figures and charts and bills advanced pages; 'basic' (default) bills basic pages.",
    "'advanced' extracts tables, figures and charts; 'basic' (default) is the standard tier."],
  ["(not run, not billed)", "(not run)"],
  ["error counts), billing, and per-case", "error counts) and per-case"],
  ["Kept 24 hours, reusable, not billed.", "Kept 24 hours, reusable."],
  ["Vectors are branched rather than re-embedded, so no indexing credits are used.",
    "Vectors are copied as they are, not embedded again, so a larger collection takes longer to copy."],
  ["Stop a running parse job (a cancelled job is not billed), or", "Stop a running parse job, or"],
  ["otherwise basic; each file bills at the tier it used.", "otherwise basic."],
  ["prefer `path` or `input`", "prefer `input`"],
  ["The parse tools upload `path` / `content_base64` themselves", "The parse tools upload `content_base64` themselves"],
  ["Upload one local file (up to 100 MB)", "Upload one file (up to 100 MB)"],
  // The install reads its Cloud Storage buckets with its own identity (workload
  // identity): a key file is optional here (KEY_OPTIONAL_TOOLS).
  ["Requires a GCS service account JSON key with read access.",
    "Reads the bucket with the install's own identity. A service account JSON key is needed only for a bucket that identity cannot read."],
  ["Authenticates with a service-account JSON key (roles/storage.objectViewer on the bucket); the key is stored securely and never returned.",
    "Reads the bucket with the install's own identity (it needs roles/storage.objectViewer on the bucket). A service-account JSON key is optional; when given, it is stored securely and never returned."],
];

const HIDDEN_NAMES = Object.keys(HIDDEN_TOOLS).join("|");
/** Wording that points at a cut feature. A sentence that still matches after the rewrites is dropped. */
export const CUT_WORDING = new RegExp(
  "\\b(pii|mask(ed|ing|s)?|youtube|instagram|tiktok|audio|video|transcription|translat\\w*|credits?|"
  + "bill(ed|s|ing)?|charged|oauth|google drive|gdrive|sharepoint|onedrive|dropbox|confluence|"
  + `web ?pages?|webhooks?|${HIDDEN_NAMES})\\b`,
  "i",
);
/** The sync event subscription is real-time sync, which this edition has. Only job webhooks are cut. */
const WEBHOOK_WORDING_ALLOWED = new Set(["captain_subscribe_sync_webhook"]);
const CUT_WORDING_NO_WEBHOOK = new RegExp(CUT_WORDING.source.replace("webhooks?|", ""), "i");

export function cutWordingFor(tool: string): RegExp {
  return WEBHOOK_WORDING_ALLOWED.has(tool) ? CUT_WORDING_NO_WEBHOOK : CUT_WORDING;
}

/** Hosted wording, minus everything about a cut feature. */
export function editionText(tool: string, text: string): string {
  let out = text;
  for (const [from, to] of REWRITES) out = out.replace(from, to);
  const cut = cutWordingFor(tool);
  if (!cut.test(out)) return out;
  // Keep each sentence with the whitespace after it, so kept text is unchanged.
  const sentences = out.match(/[^.!?]+(?:[.!?]+(?=\s|$)|[.!?]+|$)\s*/g) ?? [out];
  return sentences.filter((s) => !cut.test(s)).join("").trim();
}

/**
 * Make an McpServer register only this edition's tools: hidden tools are
 * skipped and stripped parameters leave the schemas. Call before any
 * register*Tools, and rewordToolList after them.
 */
/**
 * Tools whose Cloud Storage key is optional in this edition. The install's API
 * reads a bucket with its own identity when the request has no key
 * (POST .../index/gcs* and .../sync/gcs in the API's workload_identity.py), so
 * requiring one here would refuse a call the API accepts.
 */
export const KEY_OPTIONAL_TOOLS: Record<string, string> = {
  captain_index_gcs: "service_account_json",
  captain_create_gcs_sync: "service_account_json",
};
const KEY_OPTIONAL_DESCRIPTION =
  "Optional. Left out, the bucket is read with the install's own identity. A Google service account JSON key "
  + "(stringified), only for a bucket that identity cannot read.";

export function applyByocEdition(server: { registerTool: any }): void {
  const original = server.registerTool.bind(server);
  server.registerTool = (
    name: string,
    config: { inputSchema?: Record<string, unknown> } & Record<string, unknown>,
    cb: unknown,
  ) => {
    if (HIDDEN_TOOLS[name]) return undefined;
    const dropped = new Set([...Object.keys(STRIPPED_PARAMS), ...(STRIPPED_TOOL_PARAMS[name] ?? [])]);
    const inputSchema: Record<string, any> = Object.fromEntries(
      Object.entries(config.inputSchema ?? {}).filter(([key]) => !dropped.has(key)));
    const keyField = KEY_OPTIONAL_TOOLS[name];
    if (keyField && inputSchema[keyField]) inputSchema[keyField] = inputSchema[keyField].optional().describe(KEY_OPTIONAL_DESCRIPTION);
    return original(name, { ...config, inputSchema }, cb);
  };
}

function rewordDeep(tool: string, node: unknown): void {
  if (!node || typeof node !== "object") return;
  const o = node as Record<string, unknown>;
  if (typeof o.description === "string") {
    const text = editionText(tool, o.description);
    if (text) o.description = text;
    else delete o.description;
  }
  for (const [key, value] of Object.entries(o)) if (key !== "description") rewordDeep(tool, value);
}

/**
 * Reword the advertised tool list for this edition: titles, descriptions and
 * every parameter description at any depth. Done on the list as it is sent, so
 * it also reaches descriptions nested inside a parameter. Call after every
 * tool is registered.
 */
export function rewordToolList(server: { server: unknown }): void {
  // The SDK keeps one handler per method and has no hook around tools/list,
  // so this wraps the stored one. If the SDK moves it, fail at start, loudly.
  const handlers = (server.server as { _requestHandlers?: Map<string, (...a: any[]) => Promise<any>> })._requestHandlers;
  const list = handlers?.get("tools/list");
  if (!handlers || !list) throw new Error("captain-mcp: cannot reword the tool list for this edition (MCP SDK internals changed).");
  handlers.set("tools/list", async (...args: any[]) => {
    const result = await list(...args);
    for (const tool of (result?.tools ?? []) as Array<Record<string, any>>) {
      if (typeof tool.title === "string") tool.title = editionText(tool.name, tool.title);
      if (typeof tool.annotations?.title === "string") tool.annotations.title = editionText(tool.name, tool.annotations.title);
      if (typeof tool.description === "string") tool.description = editionText(tool.name, tool.description);
      rewordDeep(tool.name, tool.inputSchema);
    }
    return result;
  });
}

// ── The one host this edition talks to ──────────────────────────────────────

/**
 * Base URL of the Captain API in this edition, from CAPTAIN_API_URL (the name
 * the install's chart sets) or CAPTAIN_API_HOST. There is no default: Captain's
 * public address is never a fallback inside a customer's cluster.
 */
export function byocApiUrl(): string {
  const raw = (process.env.CAPTAIN_API_URL || process.env.CAPTAIN_API_HOST || "").trim().replace(/\/+$/, "");
  if (!raw) throw new Error("CAPTAIN_API_URL is required when CAPTAIN_EDITION=byoc (the address of the Captain API in this install).");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("CAPTAIN_API_URL is not a valid URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("CAPTAIN_API_URL must start with http:// or https://.");
  return raw;
}

/** The same path and query on the configured API, whatever host the link named. */
export function onApiOrigin(link: string): string {
  const u = new URL(link);
  return `${new URL(byocApiUrl()).origin}${u.pathname}${u.search}`;
}

let guardInstalled = false;
/**
 * Refuse every outbound request that is not to the configured API. Covers all
 * of this server's network use: it has no HTTP client other than fetch.
 */
export function installEgressGuard(): void {
  if (guardInstalled) return;
  guardInstalled = true;
  const allowed = new URL(byocApiUrl()).origin;
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((input: any, init?: any) => {
    let origin = "";
    try {
      origin = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url).origin;
    } catch { /* not a URL: refused below */ }
    if (origin !== allowed) {
      return Promise.reject(new Error("Request refused: this edition of Captain only calls the Captain API in this install."));
    }
    return realFetch(input, init);
  }) as typeof fetch;
}
