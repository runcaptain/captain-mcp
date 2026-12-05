import { z } from "zod";
import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getConfig, captainFetch, captainUploadFiles, textResult, jobStartedResponse, type ToolResult, type CaptainConfig } from "./captainClient.js";
import { RerankOptionsSchema } from "./chunkTools.js";
import { validateInlineFile, INLINE_BASE64_SOFT_LIMIT_BYTES } from "./inlineFileValidation.js";
import { processingTypeEnum, type ProcessingType } from "./processingType.js";
import { etaLine } from "./etaCountdown.js";

const log = (msg: string) => process.stderr.write(`[captain-mcp] ${msg}\n`);

const MIME_BY_EXT: Record<string, string> = {
  ".pdf": "application/pdf",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".doc": "application/msword",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".xls": "application/vnd.ms-excel",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".tiff": "image/tiff",
};

function mimeForPath(path: string): string {
  return MIME_BY_EXT[extname(path).toLowerCase()] || "application/octet-stream";
}

const metadataValue = z.union([z.string(), z.number(), z.boolean()]);

// Metadata per file for captain_index_file (POST /v2/collections/{c}/index/file,
// form field `file_metadata`). One entry per uploaded file, paired by POSITION:
// two files may share a filename, so a filename cannot be the key. The upload
// order is the order this tool appends files in: `files`, then `urls`, then
// `paths`.
export const fileMetadataField = z
  .array(z.record(z.union([z.string(), z.number(), z.boolean(), z.array(z.string())])).nullable())
  .optional()
  .describe(
    "Metadata per file: one entry per uploaded file, in upload order (`files` first, then `urls`, then `paths`). " +
    "Each file is indexed with custom_metadata plus its own entry; the entry wins on a shared key. " +
    "Use {} or null for a file that needs nothing of its own. Must have exactly one entry per file. " +
    "Keep a key's value type the same across files: a key can be filtered on with one type only."
  );

// The multipart value for `file_metadata`, or undefined when the caller sent
// none. A list that does not have one entry per file is refused here, with
// the counts, rather than uploading the files first: the API refuses it too,
// and it never guesses which file an entry belongs to.
export function fileMetadataFormValue(
  fileMetadata: Array<Record<string, unknown> | null> | undefined,
  fileCount: number,
): string | undefined {
  if (fileMetadata === undefined) return undefined;
  if (fileMetadata.length !== fileCount) {
    throw new Error(
      `file_metadata has ${fileMetadata.length} ${fileMetadata.length === 1 ? "entry" : "entries"} ` +
      `but ${fileCount} ${fileCount === 1 ? "file is" : "files are"} being uploaded. ` +
      "Send exactly one entry per file, in upload order (`files`, then `urls`, then `paths`); " +
      "use {} or null for a file that needs no metadata of its own.",
    );
  }
  return JSON.stringify(fileMetadata);
}

// Which document each uploaded file replaces, for captain_index_file (form
// field `replace_document_ids`). One entry per uploaded file, paired by
// POSITION like file_metadata: several documents in a collection can share a
// filename, so a filename cannot say which one. The upload order is the order
// this tool appends files in: `files`, then `urls`, then `paths`.
export const replaceDocumentIdsField = z
  .array(z.string().min(1).nullable())
  .optional()
  .describe(
    "Which document each file replaces: one entry per uploaded file, in upload order (`files` first, then `urls`, " +
    "then `paths`), the document_id to replace or null. Needs skip_existing=false. Use it when several documents " +
    "in the collection share a filename: replacing by filename is then refused with a 409 that lists their " +
    "document_ids. The document must have been uploaded with this tool's endpoint into this collection and have " +
    "the file's filename; it keeps its document_id and gets a new version_id. Must have exactly one entry per file."
  );

// The multipart value for `replace_document_ids`, or undefined when the caller
// sent none or named no document. A list that does not have one entry per
// file is refused here, with the counts, before anything is uploaded. Every
// other refusal (an unknown id, another filename, several documents with one
// name) is the API's, and its message reaches the caller unchanged.
export function replaceDocumentIdsFormValue(
  replaceDocumentIds: Array<string | null> | undefined,
  fileCount: number,
): string | undefined {
  if (replaceDocumentIds === undefined) return undefined;
  if (replaceDocumentIds.length !== fileCount) {
    throw new Error(
      `replace_document_ids has ${replaceDocumentIds.length} ${replaceDocumentIds.length === 1 ? "entry" : "entries"} ` +
      `but ${fileCount} ${fileCount === 1 ? "file is" : "files are"} being uploaded. ` +
      "Send exactly one entry per file, in upload order (`files`, then `urls`, then `paths`); " +
      "use null for a file that does not replace a document.",
    );
  }
  if (replaceDocumentIds.every((id) => id === null)) return undefined;
  return JSON.stringify(replaceDocumentIds);
}

/**
 * Request fields every bulk index endpoint shares (IndexS3Request and
 * friends). Spread into a tool's inputSchema and forwarded with
 * applyIndexOptions so a knob added to the API lands on every tool at once.
 */
export const indexOptionFields = {
  custom_metadata: z.record(metadataValue).optional().describe("Custom metadata attached to every indexed document (filterable in search)"),
  mask_pii: z.boolean().optional().describe("Mask detected PII (emails, names, SSNs, ...) in parsed text before embedding; a PII report is retained on the job (default false)"),
  pii_engine: z.enum(["kev", "jev", "presidio", "captain-jev", "captain-presidio"]).optional().describe(
    "Masking engine. 'kev' (default): Captain's Kev classifier model, runs on Captain's infrastructure, supports pii_fields and pii_instructions, and has no fallback, so a file Kev cannot mask fails to index. " +
    "'jev': TypeSafe's hosted Jev model, slightly more accurate, best-effort availability, supports pii_fields and pii_instructions, and may list fallbacks in pii_fallback. " +
    "'presidio': the legacy pattern engine, built-in categories only (pii_fields and pii_instructions are rejected), never used as a fallback. " +
    "The earlier names 'captain-jev' and 'captain-presidio' still work as before. Requires mask_pii"),
  pii_fallback: z.union([
    z.object({
      engines: z.array(z.enum(["jev-openrouter", "jev-ai-gateway", "kev"])).optional().describe("Ordered fallback engines, tried in turn when the one before cannot mask a file. No duplicates. Omitted or empty means no fallback"),
      retry_budget_seconds: z.number().int().min(0).max(300).optional().describe("Extra retry and wait time per engine for each piece of a file, 0 to 300 (default 60). 0 means one attempt per engine"),
    }).strict(),
    z.boolean(),
  ]).optional().describe(
    "Fallbacks for pii_engine 'jev' only, as an object, e.g. {\"engines\": [\"jev-ai-gateway\", \"kev\"], \"retry_budget_seconds\": 60}. " +
    "Omit it for no fallback. A boolean is accepted only with the earlier engine names 'captain-jev' and 'captain-presidio'"),
  pii_fields: z.array(z.object({
    name: z.string().regex(/^[A-Z][A-Z0-9_]{1,39}$/).describe("Tag, e.g. EMPLOYEE_ID (masked values become <EMPLOYEE_ID>)"),
    description: z.string().min(1).max(300).describe("What the category covers, in plain language"),
    examples: z.array(z.string().max(80)).max(10).optional().describe("Up to 10 sample values"),
  })).max(20).optional().describe("Customer-defined PII categories to mask in addition to the built-in ones (up to 20). Requires mask_pii; presidio and captain-presidio do not support it, and presidio rejects it with 422"),
  pii_instructions: z.string().max(1000).optional().describe("Plain-language guidance on what counts as personal data for this job, e.g. 'staff names may stay; patient names and bed numbers must be masked'. Requires mask_pii; presidio and captain-presidio do not support it, and presidio rejects it with 422"),
  max_files: z.number().int().min(1).optional().describe("Stop after this many files"),
  skip_existing: z.boolean().optional().describe("Skip files already indexed in the collection (default true)"),
  overwrite_existing: z.boolean().optional().describe("Re-index and replace files already in the collection (default false)"),
  transcription_language: z.string().optional().describe("Language code for audio/video transcription, e.g. 'en-US'"),
  parsing_script: z.string().optional().describe("JavaScript parsing script applied to each file (validate it first with captain_validate_parsing_script)"),
};
type PiiFallback =
  | { engines?: ("jev-openrouter" | "jev-ai-gateway" | "kev")[]; retry_budget_seconds?: number }
  | boolean;
/** Multipart form value for pii_fallback: booleans as "true"/"false", the object as a JSON string. */
export function piiFallbackFormValue(v: PiiFallback): string {
  return typeof v === "boolean" ? String(v) : JSON.stringify(v);
}
type IndexOptions = {
  custom_metadata?: Record<string, string | number | boolean>;
  mask_pii?: boolean;
  pii_engine?: "kev" | "jev" | "presidio" | "captain-jev" | "captain-presidio";
  pii_fallback?: PiiFallback;
  pii_fields?: { name: string; description: string; examples?: string[] }[];
  pii_instructions?: string;
  max_files?: number;
  skip_existing?: boolean;
  overwrite_existing?: boolean;
  transcription_language?: string;
  parsing_script?: string;
};
function applyIndexOptions(body: Record<string, unknown>, p: IndexOptions): void {
  for (const k of ["custom_metadata", "mask_pii", "pii_engine", "pii_fallback", "pii_fields", "pii_instructions", "max_files", "skip_existing", "overwrite_existing", "transcription_language", "parsing_script"] as const) {
    if (p[k] !== undefined) body[k] = p[k];
  }
}

export function registerCaptainTools(server: McpServer): void {
  // ── captain_search ──────────────────────────────────────────
  server.registerTool(
    "captain_search",
    {
      title: "Search a Captain collection",
      description:
        "Search a Captain collection with natural language. Searches across text documents, images, video, and audio. " +
        "Returns relevant ranked chunks with source citations and relevance scores.",
      inputSchema: {
        collection: z.string().describe("Collection name to search"),
        query: z.string().describe("Natural language search query"),
        top_k: z.number().int().min(1).max(100).optional().describe("Number of results to return, 1-100 (default 10)"),
        rerank: z.union([z.boolean(), RerankOptionsSchema]).optional()
          .describe("Rerank results (default true; required for multimodal collections). Object form tunes model / candidate_limit."),
        metadata_filter: z.record(z.any()).optional()
          .describe("Document-metadata filter, same operators as captain_search_v3 `filter` ($eq $ne $gt $gte $lt $lte $in $nin $and $or)"),
        semantic_ratio: z.number().min(0).max(1).optional()
          .describe("Keyword vs semantic balance: 0 = keyword only (fastest), 1 = semantic only, 0.5 default"),
        include_archived: z.boolean().optional().describe("Include chunks archived by a sync's 'archive' deletion policy (default false)"),
        include_bbox: z.boolean().optional().describe("Include layout / bounding-box data per result (default false)"),
      },
    },
    async (params): Promise<ToolResult> => {
      const config = getConfig();
      log(`Searching '${params.collection}' for: ${params.query}`);
      // v3. The v2 query surface is no longer supported, and v3 needs no
      // `inference` field: it has never produced a generated answer, so the
      // flag this tool used to send was already meaningless there.
      //
      // v3 names two of these differently: `limit` rather than `top_k`, and
      // `filter` rather than `metadata_filter`. The tool's own parameter
      // names are unchanged so existing callers keep working.
      const body: Record<string, unknown> = {
        query: params.query,
        limit: params.top_k ?? 10,
        rerank: params.rerank ?? true,
      };
      if (params.metadata_filter !== undefined) body.filter = params.metadata_filter;
      if (params.semantic_ratio !== undefined) body.semantic_ratio = params.semantic_ratio;
      // v3 groups these under `include`.
      const include: Record<string, boolean> = {};
      if (params.include_archived !== undefined) include.archived = params.include_archived;
      if (params.include_bbox !== undefined) include.regions = params.include_bbox;
      if (Object.keys(include).length) body.include = include;
      const data = await captainFetch(
        config,
        `collections/${encodeURIComponent(params.collection)}/query`,
        { version: "v3", method: "POST", body },
      );
      const results = data.search_results || data.results || [];
      const header = [
        data.query_id ? `query_id: ${data.query_id} (captain_get_query)` : null,
        data.execution_time_ms != null ? `took: ${data.execution_time_ms} ms` : null,
      ].filter(Boolean).join(" · ");
      if (results.length === 0) return textResult(`No results found.${header ? `\n${header}` : ""}`);
      const formatted = results
        .map((r: any, i: number) => {
          // v3 nests the source under `document`; v2 had it flat. Reading
          // only the flat keys printed "Unknown" for every v3 result and
          // dropped document_id from the id line, which is the handle a
          // caller needs for a follow-up fetch.
          const doc = r.document ?? {};
          const documentId = r.document_id ?? doc.id;
          const source = r.filename || doc.filename || r.uri || doc.source?.uri || documentId || "Unknown";
          const score = r.score?.toFixed(3) ?? "N/A";
          const rr = r.rerank_score != null ? `, rerank: ${Number(r.rerank_score).toFixed(3)}` : "";
          const content = r.content || r.text || r.chunk || "";
          const modality = r.modality || "text";
          const ids = [documentId ? `document_id: ${documentId}` : null, r.chunk_id ? `chunk_id: ${r.chunk_id}` : null]
            .filter(Boolean).join(", ");
          return `[${i + 1}] (${modality}, score: ${score}${rr}) ${source}${ids ? `\n${ids}` : ""}\n${content}`;
        })
        .join("\n\n---\n\n");
      return textResult(`Found ${results.length} results in '${params.collection}'${header ? ` · ${header}` : ""}:\n\n${formatted}`);
    }
  );

  // ── captain_list_collections ─────────────────────────────────
  server.registerTool(
    "captain_list_collections",
    {
      title: "List Captain collections",
      description: "List all available Captain collections for the configured organization.",
      inputSchema: {},
    },
    async (): Promise<ToolResult> => {
      const config = getConfig();
      const data = await captainFetch(config, "collections");
      const collections = data.collections || [];
      if (collections.length === 0) return textResult("No collections found.");
      const lines = collections.map(
        (c: any) =>
          `- ${c.collection_name} (${c.document_count ?? 0} files, id: ${c.collection_id ?? "?"}${c.created_at ? `, created ${c.created_at}` : ""})`
      );
      const total = data.total_count ?? collections.length;
      const more = total > collections.length ? ` (showing ${collections.length} of ${total})` : "";
      return textResult(`${total} collection(s)${more}:\n${lines.join("\n")}`);
    }
  );

  // ── captain_create_collection ──────────────────────────────
  server.registerTool(
    "captain_create_collection",
    {
      title: "Create a Captain collection",
      description: "Create a new Captain collection to store and search documents.",
      inputSchema: {
        collection: z.string().describe("Collection name (lowercase, hyphens allowed, e.g. 'my-docs')"),
        description: z.string().optional().describe("Human-readable description of the collection"),
        metadata: z.record(z.any()).optional().describe("Collection-level metadata"),
      },
    },
    async (params): Promise<ToolResult> => {
      const config = getConfig();
      log(`Creating collection '${params.collection}'`);
      const body: Record<string, unknown> = {};
      if (params.description !== undefined) body.description = params.description;
      if (params.metadata !== undefined) body.metadata = params.metadata;
      await captainFetch(config, `collections/${encodeURIComponent(params.collection)}`, { method: "PUT", body });
      return textResult(`Collection '${params.collection}' created successfully.`);
    }
  );

  // ── captain_delete_collection ────────────────────────────────
  server.registerTool(
    "captain_delete_collection",
    {
      title: "Delete a Captain collection",
      description: "Delete a Captain collection and all its indexed documents. This action is irreversible.",
      inputSchema: {
        collection: z.string().describe("Collection name to delete"),
      },
    },
    async (params): Promise<ToolResult> => {
      const config = getConfig();
      log(`Deleting collection '${params.collection}'`);
      await captainFetch(config, `collections/${encodeURIComponent(params.collection)}`, { method: "DELETE" });
      return textResult(`Collection '${params.collection}' deleted.`);
    }
  );

  // ── captain_change_environment ───────────────────────────────
  server.registerTool(
    "captain_change_environment",
    {
      title: "Move a Captain collection between environments",
      description:
        "Move a collection between environments (development, staging, production) without reindexing. " +
        "IMPORTANT: API keys are environment-scoped (cap_dev_ keys see development, cap_prod_ keys see production, cap_stage_ keys see staging), " +
        "so after a move the collection is only visible to keys for the new environment, including this MCP server's key. " +
        "Attached syncs do NOT follow the collection; recreate or repoint them after a move.",
      inputSchema: {
        collection: z.string().describe("Collection name to move"),
        new_environment: z.enum(["development", "staging", "production"]).describe("Target environment"),
      },
    },
    async (params): Promise<ToolResult> => {
      const config = getConfig();
      log(`Moving collection '${params.collection}' to ${params.new_environment}`);
      const data = await captainFetch(config, `collections/${encodeURIComponent(params.collection)}/environment`, {
        method: "PATCH",
        body: { new_environment: params.new_environment },
      });
      return textResult(
        `${data.message ?? `Collection '${params.collection}' moved to ${params.new_environment}.`}\n` +
          `Files moved: ${data.files_moved ?? "unknown"}\n` +
          `Previous environment: ${data.previous_environment ?? "unknown"}\n\n` +
          `Note: this key only sees '${data.previous_environment ?? "its own"}' environment collections, so the collection ` +
          `may no longer be visible here. Syncs attached to it do not follow automatically; recreate them in the new environment.`
      );
    }
  );

  // ── captain_copy_collection ──────────────────────────────────
  server.registerTool(
    "captain_copy_collection",
    {
      title: "Copy a Captain collection",
      description:
        "Copy a collection, including its documents and vectors, under a new name. " +
        "Vectors are branched rather than re-embedded, so no indexing credits are used. " +
        "The copy lands in the same organization and environment as the source.",
      inputSchema: {
        collection: z.string().describe("Source collection name"),
        target_name: z
          .string()
          .describe(
            "Name for the copy. Unique within the organization and environment; 3-63 chars, alphanumeric start/end, letters, numbers, hyphens, underscores."
          ),
        include_graph: z.boolean().optional().describe("Copy chunk relations and chunk metadata along with the documents (default true)"),
      },
    },
    async (params): Promise<ToolResult> => {
      const config = getConfig();
      log(`Copying collection '${params.collection}' to '${params.target_name}'`);
      const body: Record<string, unknown> = { target_name: params.target_name };
      if (params.include_graph !== undefined) body.include_graph = params.include_graph;
      const data = await captainFetch(config, `collections/${encodeURIComponent(params.collection)}/copy`, {
        method: "POST",
        body,
      });
      const lines = [
        data.message ?? `Copied '${params.collection}' to '${params.target_name}'.`,
        `Documents copied: ${data.documents_copied ?? "unknown"}`,
        `New collection ID: ${data.collection_id ?? "unknown"}`,
      ];
      if (data.relations_copied != null) lines.push(`Relations copied: ${data.relations_copied}`);
      if (data.chunk_metadata_copied != null) lines.push(`Chunk metadata copied: ${data.chunk_metadata_copied}`);
      if (data.relations_unresolved) lines.push(`Relations unresolved (target not remapped): ${data.relations_unresolved}`);
      return textResult(lines.join("\n"));
    }
  );

  // ── captain_compact_collection ───────────────────────────────
  server.registerTool(
    "captain_compact_collection",
    {
      title: "Compact a Captain collection",
      description:
        "Clone a collection under a new name, then rebuild the clone's vector-store namespace in the background so it " +
        "carries only the attribute names its rows still use. Use this to recover a collection whose namespace hit the " +
        "1,024 attribute-name cap: past that cap the collection accepts no new filterable custom_metadata keys, so " +
        "metadata writes persist but come back filterable: false and filtered queries fail. The clone reuses branched " +
        "vectors and is not re-embedded, like captain_copy_collection. The source collection is never changed. The " +
        "rewrite runs asynchronously: poll captain_get_compaction for the target until status is 'completed', then point " +
        "your application at the target.",
      inputSchema: {
        collection: z.string().describe("Source collection name to compact"),
        target_name: z
          .string()
          .describe(
            "Name for the compacted clone. Unique within the organization and environment; 3-63 chars, alphanumeric start/end, letters, numbers, hyphens, underscores."
          ),
      },
    },
    async (params): Promise<ToolResult> => {
      const config = getConfig();
      log(`Compacting collection '${params.collection}' into '${params.target_name}'`);
      const data = await captainFetch(config, `collections/${encodeURIComponent(params.collection)}/compact`, {
        method: "POST",
        body: { target_name: params.target_name },
      });
      const target = data.collection_name ?? params.target_name;
      const lines = [
        data.message ?? `Compacting '${params.collection}' into '${target}'.`,
        `Target collection: ${target}`,
        `New collection ID: ${data.collection_id ?? "unknown"}`,
        `Documents copied: ${data.documents_copied ?? "unknown"}`,
        ...compactionLines(data.compaction ?? {}),
        `Poll captain_get_compaction for '${target}' until status is 'completed', then point your application at it.`,
      ];
      return textResult(lines.join("\n"));
    }
  );

  // ── captain_get_compaction ───────────────────────────────────
  server.registerTool(
    "captain_get_compaction",
    {
      title: "Check Captain compaction progress",
      description:
        "Report the progress of the compaction that produced a collection (from captain_compact_collection). Returns " +
        "status (pending, running, completed, or failed), rows copied and rows seen, attribute-name counts before and " +
        "after, and shards written. Poll this until status is 'completed'.",
      inputSchema: {
        collection: z.string().describe("The compacted collection name (the target_name passed to captain_compact_collection)"),
      },
    },
    async (params): Promise<ToolResult> => {
      const config = getConfig();
      const data = await captainFetch(config, `collections/${encodeURIComponent(params.collection)}/compaction`);
      return textResult([`Compaction of '${params.collection}':`, ...compactionLines(data)].join("\n"));
    }
  );

  // ── captain_retry_compaction ─────────────────────────────────
  server.registerTool(
    "captain_retry_compaction",
    {
      title: "Retry a stopped Captain compaction",
      description:
        "Resume a compaction that stopped before it finished (a failed run, or one left running by an API restart). It " +
        "continues from the shards already written and upserts rows, so nothing duplicates. Returns the same progress " +
        "shape as captain_get_compaction.",
      inputSchema: {
        collection: z.string().describe("The compacted collection name (the target_name passed to captain_compact_collection)"),
      },
    },
    async (params): Promise<ToolResult> => {
      const config = getConfig();
      log(`Retrying compaction of '${params.collection}'`);
      const data = await captainFetch(config, `collections/${encodeURIComponent(params.collection)}/compaction/retry`, { method: "POST" });
      return textResult([`Compaction of '${params.collection}' resumed:`, ...compactionLines(data)].join("\n"));
    }
  );

  // ── captain_list_documents ───────────────────────────────────
  server.registerTool(
    "captain_list_documents",
    {
      title: "List documents in a Captain collection",
      description:
        "List documents in a Captain collection with file names, types, chunk counts and indexing status. " +
        "Filter by custom metadata (e.g. find the document carrying your own record id) and optionally return each document's custom_metadata.",
      inputSchema: {
        collection: z.string().describe("Collection name"),
        limit: z.number().int().min(1).max(1000).optional().describe("Max documents to return (default 100, max 1000)"),
        offset: z.number().int().min(0).optional().describe("Pagination offset (default 0)"),
        metadata_filter: z.record(z.any()).optional()
          .describe("Filter over custom_metadata, same grammar as the query filter, e.g. {\"payna_file_id\": \"abc\"} or {\"year\": {\"$gte\": 2024}}"),
        include_custom_metadata: z.boolean().optional().describe("Return each document's custom_metadata (default false)"),
      },
    },
    async (params): Promise<ToolResult> => {
      const config = getConfig();
      const qs = new URLSearchParams({ limit: String(params.limit ?? 100), offset: String(params.offset ?? 0) });
      if (params.metadata_filter !== undefined) qs.set("metadata_filter", JSON.stringify(params.metadata_filter));
      if (params.include_custom_metadata !== undefined) qs.set("include_custom_metadata", String(params.include_custom_metadata));
      const data = await captainFetch(config, `collections/${encodeURIComponent(params.collection)}/documents?${qs}`, { version: "v3" });
      const docs = data.documents || [];
      if (docs.length === 0) return textResult(`No documents in '${params.collection}'.`);
      const lines = docs.map((d: any) => {
        const status = d.indexing_status || d.status;
        const meta = d.custom_metadata && Object.keys(d.custom_metadata).length ? ` metadata: ${JSON.stringify(d.custom_metadata)}` : "";
        return `- ${d.filename || "Unknown"} (${d.chunk_count ?? 0} chunks${d.content_type ? `, ${d.content_type}` : ""}${status ? `, ${status}` : ""}, ID: ${d.document_id ?? "N/A"})${meta}`;
      });
      const total = data.total_count ?? docs.length;
      const more = total > docs.length ? ` (showing ${(params.offset ?? 0) + 1}-${(params.offset ?? 0) + docs.length})` : "";
      return textResult(`${total} document(s) in '${params.collection}'${more}:\n${lines.join("\n")}`);
    }
  );

  // ── captain_delete_document ──────────────────────────────────
  server.registerTool(
    "captain_delete_document",
    {
      title: "Delete a document from a Captain collection",
      description: "Delete a specific document from a Captain collection by its document ID.",
      inputSchema: {
        collection: z.string().describe("Collection name"),
        document_id: z.string().describe("Document ID to delete (from captain_list_documents)"),
      },
    },
    async (params): Promise<ToolResult> => {
      const config = getConfig();
      log(`Deleting document '${params.document_id}' from '${params.collection}'`);
      await captainFetch(config, `collections/${encodeURIComponent(params.collection)}/documents/${encodeURIComponent(params.document_id)}`, { method: "DELETE" });
      return textResult(`Document '${params.document_id}' deleted from '${params.collection}'.`);
    }
  );

  // ── captain_wipe_documents ───────────────────────────────────
  server.registerTool(
    "captain_wipe_documents",
    {
      title: "Wipe all documents in a Captain collection",
      description: "Delete ALL documents from a Captain collection, keeping the collection itself. Irreversible.",
      inputSchema: {
        collection: z.string().describe("Collection name to wipe"),
      },
    },
    async (params): Promise<ToolResult> => {
      const config = getConfig();
      log(`Wiping all documents from '${params.collection}'`);
      const data = await captainFetch(config, `collections/${encodeURIComponent(params.collection)}/documents`, { method: "DELETE" });
      return textResult(`Wiped ${data.documents_deleted ?? "all"} documents from '${params.collection}'. Collection still exists.`);
    }
  );

  // ── captain_job_status ──────────────────────────────────────
  server.registerTool(
    "captain_job_status",
    {
      title: "Check Captain indexing job status",
      description:
        "Check the status of a Captain indexing job: progress, stage, file counts, per-file results (paginated), " +
        "credits billed, YouTube mode fallbacks, the PII report pointer when the job masked PII, and while it runs an " +
        "estimate of the time left: about N seconds (it only counts down between checks), \"estimating\" before the job has listed its files, or \"taking longer than usual\" once it has run longer than nine in ten similar jobs. " +
        "Status 'processing' means video or audio files are still embedding after the pipeline finished; " +
        "check again in a few minutes (it becomes final within about 30 minutes). The status is the same on every " +
        "files page. The files list can be absent when per-file detail is temporarily unavailable; the status and " +
        "counts are still returned. To be notified instead of polling, create an endpoint with captain_webhook_setup.",
      inputSchema: {
        job_id: z.string().describe("Job ID returned by an indexing tool"),
        files_limit: z.number().int().min(1).max(500).optional().describe("Per-file entries to return (default 50, max 500)"),
        files_cursor: z.string().optional().describe("Cursor from a previous response's files page to fetch the next page of files"),
      },
    },
    async (params): Promise<ToolResult> => {
      const config = getConfig();
      const qs = new URLSearchParams();
      if (params.files_limit !== undefined) qs.set("files_limit", String(params.files_limit));
      if (params.files_cursor !== undefined) qs.set("files_cursor", params.files_cursor);
      const data = await captainFetch(config, `jobs/${encodeURIComponent(params.job_id)}${qs.toString() ? `?${qs}` : ""}`);
      const progress = data.progress;
      const lines = [`Job: ${params.job_id}`, `Status: ${data.status}`];
      if (data.collection_name) lines.push(`Collection: ${data.collection_name}`);
      if (data.job_type) lines.push(`Type: ${data.job_type}`);
      if (data.progress_message) lines.push(`Message: ${data.progress_message}`);
      if (progress && typeof progress === "object") {
        if (progress.current_stage) lines.push(`Stage: ${progress.current_stage}${progress.stage_description ? ` — ${progress.stage_description}` : ""}`);
        if (progress.files_total != null) {
          let f = `Files: ${progress.files_processed ?? 0}/${progress.files_total} processed`;
          if (progress.files_failed) f += `, ${progress.files_failed} failed`;
          if (progress.files_skipped) f += `, ${progress.files_skipped} skipped`;
          lines.push(f);
        }
      }
      const m = data.manifest;
      if (m && typeof m === "object") {
        lines.push(`Manifest: ${m.lines ?? 0} lines, ${m.accepted ?? 0} accepted, ${m.rejected ?? 0} rejected, ${m.unreachable ?? 0} unreachable`);
        for (const r of Array.isArray(m.rejected_sample) ? m.rejected_sample : []) lines.push(`  - line ${r.line ?? "?"}: ${r.reason}`);
        for (const r of Array.isArray(m.unreachable_sample) ? m.unreachable_sample : []) lines.push(`  - ${r.uri ?? "?"}: ${r.reason}`);
      }
      const ic = data.identity_conflicts;
      if (ic && typeof ic === "object" && ic.count) {
        lines.push(`Identity conflicts: ${ic.count} (already indexed with different content; not skipped, not indexed. Re-run with overwrite_existing: true to replace them)`);
        for (const r of Array.isArray(ic.sample) ? ic.sample : []) lines.push(`  - ${r.source_identity}${r.file_name ? ` (${r.file_name})` : ""}`);
      }
      // Estimating / about Ns (a countdown that never goes up) / taking longer than usual.
      const etaText = etaLine(config.apiKey, params.job_id, data);
      if (etaText) lines.push(etaText);
      const when = ["created_at", "started_at", "completed_at", "cancelled_at"].filter((k) => data[k]).map((k) => `${k.replace("_at", "")} ${data[k]}`);
      if (when.length) lines.push(`Timeline: ${when.join(", ")}`);
      if (data.error_code || data.error_message) lines.push(`Error: ${[data.error_code, data.error_message].filter(Boolean).join(" — ")}`);
      const b = data.billing;
      if (b && typeof b === "object") {
        const c = b.credits && typeof b.credits === "object" ? b.credits : {};
        const used = c.used ?? c.consumed ?? c.total ?? JSON.stringify(c);
        lines.push(`Credits: ${used} used${b.unlimited ? " (unlimited plan)" : c.remaining != null ? `, ${c.remaining} remaining of ${b.included_credits}` : ""}`);
        // used_basic/used_advanced are page counts; the rest are credits.
        const parts = [
          ["used_basic", "basic pages"],
          ["used_advanced", "advanced pages"],
          ["used_text", "credits for text"],
          ["used_sheet", "credits for spreadsheets"],
          ["used_image", "credits for images"],
          ["used_audio", "credits for audio"],
          ["used_video", "credits for video"],
        ]
          .filter(([k]) => typeof c[k] === "number" && c[k] > 0)
          .map(([k, label]) => `${c[k]} ${label}`);
        if (parts.length) lines.push(`  By type: ${parts.join(", ")}`);
      }
      if (Array.isArray(data.youtube) && data.youtube.length) {
        lines.push("YouTube:");
        for (const v of data.youtube) {
          lines.push(`  - ${v.video_id}: ${v.mode_used}${v.fell_back_from ? ` (fell back from ${v.fell_back_from})` : ""}${v.error ? ` — ${v.error}` : ""}`);
        }
      }
      // Instagram and TikTok jobs: the per-post and per-item outcome from
      // source_report. A post can be indexed while some of its items failed
      // (a silent carousel video in audio mode: no_audio_stream), so each
      // item that did not go to indexing is listed with its reason.
      const sr = data.source_report;
      if (sr && typeof sr === "object" && Array.isArray(sr.social_posts)) {
        lines.push(`Posts: ${sr.posts_seen ?? 0} seen, ${sr.posts_indexed ?? 0} indexed, ${sr.posts_skipped_unchanged ?? 0} skipped (unchanged), ${sr.posts_failed ?? 0} failed`);
        for (const p of sr.social_posts.slice(0, 50)) {
          const items = Array.isArray(p.items) ? p.items : [];
          const failed = items.filter((i: any) => i && i.status === "failed");
          lines.push(`  - ${p.post_id ?? p.url ?? "?"} [${p.status ?? "?"}]${p.mode_used ? ` ${p.mode_used}` : ""}${p.reason ? `: ${p.reason}` : ""}${items.length ? `, ${items.length - failed.length} of ${items.length} items indexed or queued` : ""}`);
          for (const i of failed) {
            lines.push(`      ${i.kind ?? "item"}${i.index != null ? ` ${i.index}` : ""} failed${i.reason ? `: ${i.reason}` : ""}`);
          }
        }
      }
      if (data.pii_report && typeof data.pii_report === "object") {
        lines.push(`PII report: ${data.pii_report.state}${data.pii_report.state === "retained" ? " (captain_get_pii_report)" : ""}`);
      }
      if (Array.isArray(data.files) && data.files.length) {
        const failed = data.files.filter((f: any) => f.status && /fail|error/i.test(String(f.status)));
        lines.push(`Files listed: ${data.files.length}${failed.length ? `, ${failed.length} failed` : ""}`);
        for (const f of data.files.slice(0, 50)) {
          lines.push(`  - ${f.uri ?? f.filename ?? "?"} [${f.status ?? "?"}]${f.document_id ? ` document_id: ${f.document_id}` : ""}${f.error_message ? ` — ${f.error_code ? `${f.error_code}: ` : ""}${f.error_message}` : ""}`);
        }
        const next = data.files_page?.next_cursor ?? data.files_page?.cursor;
        if (next) lines.push(`More files: pass files_cursor "${next}"`);
      }
      return textResult(lines.join("\n"));
    }
  );

  // ── captain_cancel_job ──────────────────────────────────────
  server.registerTool(
    "captain_cancel_job",
    {
      title: "Cancel a Captain indexing job",
      description: "Cancel a running Captain indexing job.",
      inputSchema: {
        job_id: z.string().describe("Job ID to cancel"),
      },
    },
    async (params): Promise<ToolResult> => {
      const config = getConfig();
      log(`Cancelling job '${params.job_id}'`);
      await captainFetch(config, `jobs/${encodeURIComponent(params.job_id)}`, { method: "DELETE" });
      return textResult(`Job '${params.job_id}' cancelled.`);
    }
  );

  // ── captain_index_url ───────────────────────────────────────
  server.registerTool(
    "captain_index_url",
    {
      title: "Index URL(s) into a Captain collection",
      description:
        "Index public URL(s) into a Captain collection. Supports documents (PDF, DOCX, etc.), " +
        "web pages (auto-scraped for text and images), images, video, and audio files.",
      inputSchema: {
        collection: z.string().describe("Collection name to index into"),
        urls: z.union([z.string(), z.array(z.string())]).describe("URL or array of URLs to index"),
        processing_type: processingTypeEnum("'advanced' (OCR + images, default here) or 'basic' (text only).").optional(),
        custom_metadata: indexOptionFields.custom_metadata,
        mask_pii: indexOptionFields.mask_pii,
        pii_engine: indexOptionFields.pii_engine,
        pii_fallback: indexOptionFields.pii_fallback,
        pii_fields: indexOptionFields.pii_fields,
        pii_instructions: indexOptionFields.pii_instructions,
        transcription_language: indexOptionFields.transcription_language,
        parsing_script: indexOptionFields.parsing_script,
      },
    },
    async (params): Promise<ToolResult> => {
      const config = getConfig();
      const urlList = Array.isArray(params.urls) ? params.urls : [params.urls];
      log(`Indexing ${urlList.length} URL(s) into '${params.collection}'`);
      const body: Record<string, unknown> = { processing_type: params.processing_type || "advanced" };
      if (urlList.length === 1) body.url = urlList[0]; else body.urls = urlList;
      applyIndexOptions(body, params);
      const data = await captainFetch(config, `collections/${encodeURIComponent(params.collection)}/index/url`, { method: "POST", body });
      return jobStartedResponse(data.job_id, `${urlList.length} URL(s)`);
    }
  );

  // ── captain_index_youtube ───────────────────────────────────
  server.registerTool(
    "captain_index_youtube",
    {
      title: "Index YouTube video transcripts",
      description:
        "Index YouTube videos into a Captain collection (single or multiple, max 20). By default the caption track is " +
        "indexed as a timestamped transcript; `mode` can index the audio or the full video instead (billed as media), " +
        "and `on_missing_transcript` decides what happens when a video has no captions.",
      inputSchema: {
        collection: z.string().describe("Collection name to index into"),
        urls: z.union([z.string(), z.array(z.string())]).describe("YouTube URL or array of YouTube URLs (max 20)"),
        mode: z.enum(["transcript", "audio", "video"]).optional()
          .describe("What to index: 'transcript' (captions, default), 'audio' (transcribe the audio), or 'video' (picture and sound)"),
        on_missing_transcript: z.enum(["fail", "audio", "video"]).optional()
          .describe("When mode is transcript and a video has no captions: 'fail' (default), or fall back to 'audio' / 'video'"),
        languages: z.array(z.string()).optional().describe("Preferred caption languages in order, e.g. ['en', 'es']"),
        custom_metadata: indexOptionFields.custom_metadata,
        mask_pii: indexOptionFields.mask_pii,
        pii_engine: indexOptionFields.pii_engine,
        pii_fallback: indexOptionFields.pii_fallback,
        pii_fields: indexOptionFields.pii_fields,
        pii_instructions: indexOptionFields.pii_instructions,
      },
    },
    async (params): Promise<ToolResult> => {
      const config = getConfig();
      const urlList = Array.isArray(params.urls) ? params.urls : [params.urls];
      log(`Indexing ${urlList.length} YouTube video(s) into '${params.collection}'`);
      const body: Record<string, unknown> = urlList.length === 1 ? { url: urlList[0] } : { urls: urlList };
      if (params.mode) body.mode = params.mode;
      if (params.on_missing_transcript) body.on_missing_transcript = params.on_missing_transcript;
      if (params.languages) body.languages = params.languages;
      applyIndexOptions(body, params);
      const data = await captainFetch(config, `collections/${encodeURIComponent(params.collection)}/index/youtube`, { method: "POST", body });
      return jobStartedResponse(data.job_id, `${urlList.length} YouTube video(s)`);
    }
  );

  // ── captain_index_instagram / captain_index_tiktok ──────────
  // Public posts only. The routes refuse unknown fields with a 422, so these
  // tools offer exactly the route's body: no max_files, transcription_language
  // or parsing_script, and include_images on Instagram only.
  const socialTool = (platform: "instagram" | "tiktok") => {
    const label = platform === "instagram" ? "Instagram" : "TikTok";
    const forms = platform === "instagram"
      ? "instagram.com/p/{shortcode}/, /reel/, /reels/ or /tv/ links (share links are refused)"
      : "tiktok.com/@user/video/{id} or /photo/{id}, or a vm.tiktok.com, vt.tiktok.com or tiktok.com/t/ short link";
    const inputSchema: Record<string, z.ZodTypeAny> = {
      collection: z.string().describe("Collection name to index into"),
      urls: z.union([z.string(), z.array(z.string()).min(1).max(20)])
        .describe(`${label} post URL or array of URLs (max 20, 5 on a trial): ${forms}`),
      mode: z.enum(["audio", "video"]).optional()
        .describe("'audio' (default, 5 credits per minute) transcribes the soundtrack. 'video' (20 credits per minute) also indexes the picture. Posts over 10 minutes are not indexed"),
      include_caption: z.boolean().optional().describe("Index the post's caption as a small text document (default true)"),
      skip_existing: z.boolean().optional().describe("Skip posts already in the collection, at no cost (default true). An edited caption is skipped too"),
      overwrite_existing: z.boolean().optional().describe("Delete and re-index posts already in the collection, to pick up an edited caption (default false). Requires skip_existing false"),
      processing_type: processingTypeEnum("Parsing tier for the caption and images: 'basic' (default) or 'advanced'.").optional(),
      custom_metadata: indexOptionFields.custom_metadata,
      mask_pii: indexOptionFields.mask_pii,
      pii_engine: indexOptionFields.pii_engine,
      pii_fallback: indexOptionFields.pii_fallback,
      pii_fields: indexOptionFields.pii_fields,
      pii_instructions: indexOptionFields.pii_instructions,
    };
    if (platform === "instagram") {
      inputSchema.include_images = z.boolean().optional()
        .describe("Index the pictures of an image post or carousel (default true)");
    }
    server.registerTool(
      `captain_index_${platform}`,
      {
        title: `Index public ${label} posts`,
        description:
          `Index public ${label} posts into a Captain collection (max 20). Each post is indexed as its audio (default) or video ` +
          (platform === "instagram" ? "plus its caption and carousel pictures. " : "plus its caption. TikTok slideshow photos are not indexed (caption and audio only). ") +
          "Audio is the default mode. Private posts, profiles, hashtags, stories and comments are not imported. " +
          "captain_job_status lists each post and each failed item with its reason: a post can be indexed while some items failed, " +
          "for example a silent video in audio mode (no_audio_stream; use mode 'video').",
        inputSchema,
      },
      async (params: Record<string, any>): Promise<ToolResult> => {
        if (params.skip_existing === true && params.overwrite_existing === true) {
          throw new Error("overwrite_existing requires skip_existing to be false; the API refuses both true with a 400");
        }
        const config = getConfig();
        const urlList: string[] = Array.isArray(params.urls) ? params.urls : [params.urls];
        log(`Indexing ${urlList.length} ${label} post(s) into '${params.collection}'`);
        const body: Record<string, unknown> = urlList.length === 1 ? { url: urlList[0] } : { urls: urlList };
        for (const k of ["mode", "include_caption", "include_images", "skip_existing", "overwrite_existing", "processing_type",
                         "custom_metadata", "mask_pii", "pii_engine", "pii_fallback", "pii_fields", "pii_instructions"]) {
          if (params[k] !== undefined) body[k] = params[k];
        }
        const data = await captainFetch(config, `collections/${encodeURIComponent(params.collection)}/index/${platform}`, { method: "POST", body });
        return jobStartedResponse(data.job_id, `${urlList.length} ${label} post(s)`);
      }
    );
  };
  socialTool("instagram");
  socialTool("tiktok");

  // ── captain_index_text ──────────────────────────────────────
  server.registerTool(
    "captain_index_text",
    {
      title: "Index raw text into a Captain collection",
      description: "Index raw text content directly into a Captain collection. Useful for indexing notes, transcripts, or any unstructured text without a file.",
      inputSchema: {
        collection: z.string().describe("Collection name to index into"),
        text: z.string().describe("Text content to index"),
        filename: z.string().optional().describe("Optional filename label for the indexed text"),
        custom_metadata: indexOptionFields.custom_metadata,
        mask_pii: indexOptionFields.mask_pii,
        pii_engine: indexOptionFields.pii_engine,
        pii_fallback: indexOptionFields.pii_fallback,
        pii_fields: indexOptionFields.pii_fields,
        pii_instructions: indexOptionFields.pii_instructions,
      },
    },
    async (params): Promise<ToolResult> => {
      const config = getConfig();
      log(`Indexing text into '${params.collection}' (${params.text.length} chars)`);
      const body: Record<string, unknown> = { content: params.text };
      if (params.filename) body.filename = params.filename;
      applyIndexOptions(body, params);
      const data = await captainFetch(config, `collections/${encodeURIComponent(params.collection)}/index/text`, { method: "POST", body });
      return jobStartedResponse(data.job_id, "text content");
    }
  );

  // ── captain_index_file ──────────────────────────────────────
  server.registerTool(
    "captain_index_file",
    {
      title: "Upload and index file(s) into a Captain collection",
      description:
        "Upload and index files into a Captain collection (multipart to POST /v2/collections/{c}/index/file). " +
        "Supports PDF, DOCX, XLSX, CSV, TXT, MD, JSON, YAML, images, audio, and video. Max 20 files, 100MB each. " +
        "Provide files one of three ways: `urls` (Captain-reachable URLs the server fetches), `paths` (local " +
        "filesystem paths — only when the server is running locally; PREFERRED for local files), or `files` " +
        "(inline base64). Inline base64 is only reliable for small files (well under 64 KB): a large base64 " +
        "string emitted in a tool call arrives corrupted or truncated, and such files are rejected here with " +
        "the byte offset of the damage rather than failing later in indexing. " +
        "For public web pages prefer captain_index_url; for cloud storage use the provider tools.",
      inputSchema: {
        collection: z.string().describe("Collection name to index into"),
        urls: z.array(z.string()).optional().describe("URLs to fetch and upload (works on hosted servers)"),
        files: z.array(z.object({
          name: z.string().describe("Filename incl. extension, e.g. 'report.pdf'"),
          content_base64: z.string().describe("Base64-encoded file bytes"),
        })).optional().describe("Inline files as base64 (works on hosted servers)"),
        paths: z.union([z.string(), z.array(z.string())]).optional().describe("Local filesystem path(s) — only usable when the server runs locally"),
        processing_type: processingTypeEnum("'advanced' AI-enhanced extraction (default here); 'basic' standard.").optional(),
        custom_metadata: z.record(z.union([z.string(), z.number(), z.boolean()])).optional().describe("Custom metadata attached to all chunks. Applies to every file in the call; use file_metadata to give each file its own"),
        file_metadata: fileMetadataField,
        replace_document_ids: replaceDocumentIdsField,
        skip_existing: z.boolean().optional().describe("Default true: a file is skipped when a document with the same filename and the same content exists; same filename with different content is added as a new document. false: the file replaces the document that has its filename (same document_id, new version_id); if several share the filename the call is refused with a 409, and replace_document_ids says which one"),
        overwrite_existing: z.boolean().optional().describe("Re-index and replace existing files (default false)"),
        transcription_language: z.string().optional().describe("AWS Transcribe language code for audio/video (e.g. 'en-US')"),
        mask_pii: indexOptionFields.mask_pii,
        pii_engine: indexOptionFields.pii_engine,
        pii_fallback: indexOptionFields.pii_fallback,
        pii_fields: indexOptionFields.pii_fields,
        pii_instructions: indexOptionFields.pii_instructions,
      },
    },
    async (params): Promise<ToolResult> => {
      const config = getConfig();
      const allowLocal = process.env.CAPTAIN_MCP_ALLOW_LOCAL_FILES !== "false";

      const form = new FormData();
      let count = 0;
      const label: string[] = [];

      const append = (part: BlobPart, name: string) => {
        const blob = new Blob([part], { type: mimeForPath(name) });
        form.append("files", blob, name);
        count++;
      };

      // Inline base64 files (hosted-friendly)
      for (const f of params.files || []) {
        // Strict decode + integrity check: a model-emitted base64 string that
        // was corrupted or cut off must fail HERE with the cause, not a minute
        // later inside the image handler with an opaque vendor error.
        const buf = validateInlineFile(f.name, f.content_base64);
        if (buf.length > INLINE_BASE64_SOFT_LIMIT_BYTES) {
          label.push(`${f.name} (inline base64, ${buf.length.toLocaleString()} bytes; prefer \`paths\`/\`urls\` for files this size)`);
        } else {
          label.push(f.name);
        }
        append(new Blob([new Uint8Array(buf)]), f.name);
      }
      // URLs the server fetches (hosted-friendly)
      for (const u of params.urls || []) {
        const resp = await fetch(u);
        if (!resp.ok) throw new Error(`Failed to fetch ${u}: ${resp.status}`);
        const name = basename(new URL(u).pathname) || "download";
        append(await resp.arrayBuffer(), name);
        label.push(u);
      }
      // Local paths (stdio/local only)
      const pathList = params.paths
        ? (Array.isArray(params.paths) ? params.paths : [params.paths])
        : [];
      if (pathList.length && !allowLocal) {
        throw new Error(
          "Local file paths are not accessible on the hosted Captain MCP server. " +
          "Pass `urls` or inline base64 `files` instead."
        );
      }
      for (const p of pathList) {
        const buf = await readFile(p);
        append(new Blob([buf]), basename(p));
        label.push(p);
      }

      if (count === 0) {
        throw new Error("Provide at least one of `urls`, `files` (base64), or `paths`.");
      }
      if (count > 20) throw new Error(`Too many files (${count}); max 20 per call.`);

      form.append("processing_type", params.processing_type || "advanced");
      if (params.custom_metadata) form.append("custom_metadata", JSON.stringify(params.custom_metadata));
      const fileMetadata = fileMetadataFormValue(params.file_metadata, count);
      if (fileMetadata !== undefined) form.append("file_metadata", fileMetadata);
      const replaceDocumentIds = replaceDocumentIdsFormValue(params.replace_document_ids, count);
      if (replaceDocumentIds !== undefined) form.append("replace_document_ids", replaceDocumentIds);
      if (params.skip_existing !== undefined) form.append("skip_existing", String(params.skip_existing));
      if (params.overwrite_existing !== undefined) form.append("overwrite_existing", String(params.overwrite_existing));
      if (params.transcription_language) form.append("transcription_language", params.transcription_language);
      if (params.mask_pii !== undefined) form.append("mask_pii", String(params.mask_pii));
      if (params.pii_engine !== undefined) form.append("pii_engine", params.pii_engine);
      if (params.pii_fallback !== undefined) form.append("pii_fallback", piiFallbackFormValue(params.pii_fallback));
      if (params.pii_fields !== undefined) form.append("pii_fields", JSON.stringify(params.pii_fields));
      if (params.pii_instructions !== undefined) form.append("pii_instructions", params.pii_instructions);

      log(`Uploading ${count} file(s) into '${params.collection}'`);
      const data = await captainUploadFiles(
        config,
        `collections/${encodeURIComponent(params.collection)}/index/file`,
        form,
      );
      const source = count === 1 ? label[0] : `${count} files`;
      return jobStartedResponse(data.job_id, source);
    }
  );

  // ── captain_index_s3 ────────────────────────────────────────
  server.registerTool(
    "captain_index_s3",
    {
      title: "Index from Amazon S3",
      description:
        "Index files from Amazon S3 into a Captain collection. Can index an entire bucket, a directory, a single file, or an explicit list of objects from a JSON Lines manifest in the same bucket (manifest_path). " +
        "Authenticate either with a cross-account IAM role (role_arn + external_id; recommended, no long-lived keys) " +
        "or with an access key pair.",
      inputSchema: {
        collection: z.string().describe("Collection name to index into"),
        bucket_name: z.string().describe("S3 bucket name"),
        role_arn: z.string().optional().describe("Assume-role: ARN of the IAM role in your account for Captain to assume"),
        external_id: z.string().optional().describe("Assume-role: the Captain-issued external ID your role's trust policy requires"),
        aws_access_key_id: z.string().optional().describe("Access-key auth: AWS access key ID"),
        aws_secret_access_key: z.string().optional().describe("Access-key auth: AWS secret access key"),
        bucket_region: z.string().optional().describe("AWS region (default: us-east-1)"),
        directory_path: z.string().optional().describe("Directory path within the bucket (omit for full bucket)"),
        file_path: z.string().optional().describe("Single file path within the bucket"),
        manifest_path: z.string().optional().describe("Manifest mode: path within the bucket of a JSON Lines file, one {\"uri\": \"s3://bucket/key\"} per line plus optional source_identity (one document per identity: a repeat is skipped or, with overwrite_existing, replaced), custom_metadata, checksum, version_id, size and etag. Up to 1,000,000 lines, 500 MB total and 10 KB per line, plain UTF-8 and uncompressed; unusable lines are counted on the job, never fail it"),
        processing_type: processingTypeEnum("Parsing tier: 'advanced' (default here) or 'basic'.").optional(),
        source_identity: z.string().min(1).max(1024).optional().describe("Single-file mode only: stable identity for the document, independent of where the object is read from. Indexing any location with the same source_identity updates the same document instead of creating another, and skip_existing matches on it. Defaults to the object's own URI"),
        ...indexOptionFields,
      },
    },
    async (params): Promise<ToolResult> => {
      const config = getConfig();
      const body: Record<string, unknown> = {
        bucket_name: params.bucket_name,
        bucket_region: params.bucket_region || "us-east-1",
        processing_type: params.processing_type || "advanced",
      };
      if (params.role_arn || params.external_id) {
        if (!params.role_arn || !params.external_id) throw new Error("Assume-role auth requires both `role_arn` and `external_id`.");
        body.auth = { type: "assume_role", role_arn: params.role_arn, external_id: params.external_id };
      } else {
        if (!params.aws_access_key_id || !params.aws_secret_access_key) {
          throw new Error("Provide `role_arn` + `external_id` (assume-role) or `aws_access_key_id` + `aws_secret_access_key`.");
        }
        body.aws_access_key_id = params.aws_access_key_id;
        body.aws_secret_access_key = params.aws_secret_access_key;
      }
      applyIndexOptions(body, params);
      let endpoint: string;
      let source: string;
      if (params.file_path) {
        endpoint = `collections/${encodeURIComponent(params.collection)}/index/s3/file`;
        if (params.source_identity) body.source_identity = params.source_identity;
        body.file_uri = `s3://${params.bucket_name}/${params.file_path}`;
        source = `s3://${params.bucket_name}/${params.file_path}`;
      } else if (params.manifest_path) {
        endpoint = `collections/${encodeURIComponent(params.collection)}/index/s3/manifest`;
        body.manifest_uri = `s3://${params.bucket_name}/${params.manifest_path}`;
        source = `manifest s3://${params.bucket_name}/${params.manifest_path}`;
      } else if (params.directory_path) {
        endpoint = `collections/${encodeURIComponent(params.collection)}/index/s3/directory`;
        body.directory_path = params.directory_path;
        source = `s3://${params.bucket_name}/${params.directory_path}`;
      } else {
        endpoint = `collections/${encodeURIComponent(params.collection)}/index/s3`;
        source = `s3://${params.bucket_name}`;
      }
      log(`Indexing ${source} into '${params.collection}'`);
      const data = await captainFetch(config, endpoint, { method: "POST", body });
      return jobStartedResponse(data.job_id, source);
    }
  );

  // ── captain_index_gcs ───────────────────────────────────────
  server.registerTool(
    "captain_index_gcs",
    {
      title: "Index from Google Cloud Storage",
      description:
        "Index files from Google Cloud Storage into a Captain collection. Can index an entire bucket, a directory, a single file, or an explicit list of objects from a JSON Lines manifest in the same bucket (manifest_path). " +
        "Requires a GCS service account JSON key with read access.",
      inputSchema: {
        collection: z.string().describe("Collection name to index into"),
        bucket_name: z.string().describe("GCS bucket name"),
        service_account_json: z.string().describe("GCS service account JSON key (stringified)"),
        directory_path: z.string().optional().describe("Directory path within the bucket"),
        file_path: z.string().optional().describe("Single file path within the bucket"),
        manifest_path: z.string().optional().describe("Manifest mode: path within the bucket of a JSON Lines file, one {\"uri\": \"gs://bucket/key\"} per line plus optional source_identity (one document per identity: a repeat is skipped or, with overwrite_existing, replaced), custom_metadata, checksum, version_id, size and etag. Up to 1,000,000 lines, 500 MB total and 10 KB per line, plain UTF-8 and uncompressed; unusable lines are counted on the job, never fail it"),
        processing_type: processingTypeEnum("Parsing tier: 'advanced' (default here) or 'basic'.").optional(),
        source_identity: z.string().min(1).max(1024).optional().describe("Single-file mode only: stable identity for the document, independent of where the object is read from. Indexing any location with the same source_identity updates the same document instead of creating another, and skip_existing matches on it. Defaults to the object's own URI"),
        ...indexOptionFields,
      },
    },
    async (params): Promise<ToolResult> => {
      const config = getConfig();
      const body: Record<string, unknown> = {
        bucket_name: params.bucket_name,
        service_account_json: params.service_account_json,
        processing_type: params.processing_type || "advanced",
      };
      applyIndexOptions(body, params);
      let endpoint: string;
      let source: string;
      if (params.file_path) {
        endpoint = `collections/${encodeURIComponent(params.collection)}/index/gcs/file`;
        if (params.source_identity) body.source_identity = params.source_identity;
        body.file_uri = `gs://${params.bucket_name}/${params.file_path}`;
        source = `gs://${params.bucket_name}/${params.file_path}`;
      } else if (params.manifest_path) {
        endpoint = `collections/${encodeURIComponent(params.collection)}/index/gcs/manifest`;
        body.manifest_uri = `gs://${params.bucket_name}/${params.manifest_path}`;
        source = `manifest gs://${params.bucket_name}/${params.manifest_path}`;
      } else if (params.directory_path) {
        endpoint = `collections/${encodeURIComponent(params.collection)}/index/gcs/directory`;
        body.directory_path = params.directory_path;
        source = `gs://${params.bucket_name}/${params.directory_path}`;
      } else {
        endpoint = `collections/${encodeURIComponent(params.collection)}/index/gcs`;
        source = `gs://${params.bucket_name}`;
      }
      log(`Indexing ${source} into '${params.collection}'`);
      const data = await captainFetch(config, endpoint, { method: "POST", body });
      return jobStartedResponse(data.job_id, source);
    }
  );

  // ── captain_index_azure ─────────────────────────────────────
  server.registerTool(
    "captain_index_azure",
    {
      title: "Index from Azure Blob Storage",
      description:
        "Index files from Azure Blob Storage into a Captain collection. Can index an entire container, a directory, a single file, or an explicit list of blobs from a JSON Lines manifest in the same container (manifest_path). " +
        "Requires Azure storage account name and key.",
      inputSchema: {
        collection: z.string().describe("Collection name to index into"),
        container_name: z.string().describe("Azure container name"),
        account_name: z.string().describe("Azure storage account name"),
        account_key: z.string().describe("Azure storage account key"),
        directory_path: z.string().optional().describe("Directory path within the container"),
        file_path: z.string().optional().describe("Single file path within the container"),
        manifest_path: z.string().optional().describe("Manifest mode: path within the container of a JSON Lines file, one {\"uri\": \"https://{account}.blob.core.windows.net/{container}/key\"} per line plus optional source_identity (one document per identity: a repeat is skipped or, with overwrite_existing, replaced), custom_metadata, checksum, version_id, size and etag. Up to 1,000,000 lines, 500 MB total and 10 KB per line, plain UTF-8 and uncompressed; unusable lines are counted on the job, never fail it"),
        processing_type: processingTypeEnum("Parsing tier: 'advanced' (default here) or 'basic'.").optional(),
        source_identity: z.string().min(1).max(1024).optional().describe("Single-file mode only: stable identity for the document, independent of where the object is read from. Indexing any location with the same source_identity updates the same document instead of creating another, and skip_existing matches on it. Defaults to the object's own URI"),
        ...indexOptionFields,
      },
    },
    async (params): Promise<ToolResult> => {
      const config = getConfig();
      const body: Record<string, unknown> = {
        container_name: params.container_name,
        account_name: params.account_name,
        account_key: params.account_key,
        processing_type: params.processing_type || "advanced",
      };
      applyIndexOptions(body, params);
      let endpoint: string;
      let source: string;
      if (params.file_path) {
        endpoint = `collections/${encodeURIComponent(params.collection)}/index/azure/file`;
        if (params.source_identity) body.source_identity = params.source_identity;
        body.file_uri = `azure://${params.container_name}/${params.file_path}`;
        source = `azure://${params.container_name}/${params.file_path}`;
      } else if (params.manifest_path) {
        endpoint = `collections/${encodeURIComponent(params.collection)}/index/azure/manifest`;
        body.manifest_uri = `https://${params.account_name}.blob.core.windows.net/${params.container_name}/${params.manifest_path}`;
        source = `manifest azure://${params.container_name}/${params.manifest_path}`;
      } else if (params.directory_path) {
        endpoint = `collections/${encodeURIComponent(params.collection)}/index/azure/directory`;
        body.directory_path = params.directory_path;
        source = `azure://${params.container_name}/${params.directory_path}`;
      } else {
        endpoint = `collections/${encodeURIComponent(params.collection)}/index/azure`;
        source = `azure://${params.container_name}`;
      }
      log(`Indexing ${source} into '${params.collection}'`);
      const data = await captainFetch(config, endpoint, { method: "POST", body });
      return jobStartedResponse(data.job_id, source);
    }
  );

  // ── captain_index_r2 ────────────────────────────────────────
  server.registerTool(
    "captain_index_r2",
    {
      title: "Index from Cloudflare R2",
      description:
        "Index files from Cloudflare R2 into a Captain collection. Can index an entire bucket, a directory, a single file, or an explicit list of objects from a JSON Lines manifest in the same bucket (manifest_path). " +
        "Requires R2 account ID and API token credentials.",
      inputSchema: {
        collection: z.string().describe("Collection name to index into"),
        bucket_name: z.string().describe("R2 bucket name"),
        r2_account_id: z.string().describe("Cloudflare account ID"),
        r2_access_key_id: z.string().describe("R2 access key ID"),
        r2_secret_access_key: z.string().describe("R2 secret access key"),
        jurisdiction: z.enum(["default", "eu", "fedramp", "us"]).optional()
          .describe("R2 jurisdiction the bucket lives in: 'default', 'eu', 'fedramp', or 'us' (US data residency)"),
        directory_path: z.string().optional().describe("Directory path within the bucket"),
        file_path: z.string().optional().describe("Single file path within the bucket"),
        manifest_path: z.string().optional().describe("Manifest mode: path within the bucket of a JSON Lines file, one {\"uri\": \"r2://bucket/key\"} per line plus optional source_identity (one document per identity: a repeat is skipped or, with overwrite_existing, replaced), custom_metadata, checksum, version_id, size and etag. Up to 1,000,000 lines, 500 MB total and 10 KB per line, plain UTF-8 and uncompressed; unusable lines are counted on the job, never fail it"),
        processing_type: processingTypeEnum("Parsing tier: 'advanced' (default here) or 'basic'.").optional(),
        source_identity: z.string().min(1).max(1024).optional().describe("Single-file mode only: stable identity for the document, independent of where the object is read from. Indexing any location with the same source_identity updates the same document instead of creating another, and skip_existing matches on it. Defaults to the object's own URI"),
        ...indexOptionFields,
      },
    },
    async (params): Promise<ToolResult> => {
      const config = getConfig();
      // API field names are account_id/access_key_id/secret_access_key
      // (IndexR2Request); the r2_-prefixed spellings are this tool's INPUT
      // params only. Sending them through verbatim made the API 422 with
      // "Field required" on every call since the tool shipped.
      const body: Record<string, unknown> = {
        bucket_name: params.bucket_name,
        account_id: params.r2_account_id,
        access_key_id: params.r2_access_key_id,
        secret_access_key: params.r2_secret_access_key,
        processing_type: params.processing_type || "advanced",
      };
      if (params.jurisdiction && params.jurisdiction !== "default") body.jurisdiction = params.jurisdiction;
      applyIndexOptions(body, params);
      let endpoint: string;
      let source: string;
      if (params.file_path) {
        endpoint = `collections/${encodeURIComponent(params.collection)}/index/r2/file`;
        if (params.source_identity) body.source_identity = params.source_identity;
        body.file_uri = `r2://${params.bucket_name}/${params.file_path}`;
        source = `r2://${params.bucket_name}/${params.file_path}`;
      } else if (params.manifest_path) {
        endpoint = `collections/${encodeURIComponent(params.collection)}/index/r2/manifest`;
        body.manifest_uri = `r2://${params.bucket_name}/${params.manifest_path}`;
        source = `manifest r2://${params.bucket_name}/${params.manifest_path}`;
      } else if (params.directory_path) {
        endpoint = `collections/${encodeURIComponent(params.collection)}/index/r2/directory`;
        body.directory_path = params.directory_path;
        source = `r2://${params.bucket_name}/${params.directory_path}`;
      } else {
        endpoint = `collections/${encodeURIComponent(params.collection)}/index/r2`;
        source = `r2://${params.bucket_name}`;
      }
      log(`Indexing ${source} into '${params.collection}'`);
      const data = await captainFetch(config, endpoint, { method: "POST", body });
      return jobStartedResponse(data.job_id, source);
    }
  );

  // ── captain_index_dropbox ───────────────────────────────────
  server.registerTool(
    "captain_index_dropbox",
    {
      title: "Index from Dropbox",
      description:
        "Index files from Dropbox into a Captain collection. Indexes the whole account, a folder (recursive), or a single file. " +
        "Requires a Dropbox access token with read access.",
      inputSchema: {
        collection: z.string().describe("Collection name to index into"),
        dropbox_access_token: z.string().describe("Dropbox access token"),
        directory_path: z.string().optional().describe("Dropbox folder to index recursively, e.g. '/Reports/2024' (omit for whole account)"),
        file_path: z.string().optional().describe("Single Dropbox file path, e.g. '/Reports/2024/q1.pdf'"),
        processing_type: processingTypeEnum("Parsing tier: 'advanced' (default here) or 'basic'.").optional(),
        source_identity: z.string().min(1).max(1024).optional().describe("Single-file mode only: stable identity for the document, independent of where the object is read from. Indexing any location with the same source_identity updates the same document instead of creating another, and skip_existing matches on it. Defaults to the object's own URI"),
        ...indexOptionFields,
      },
    },
    async (params): Promise<ToolResult> => {
      const config = getConfig();
      const body: Record<string, unknown> = {
        dropbox_access_token: params.dropbox_access_token,
        processing_type: params.processing_type || "advanced",
      };
      applyIndexOptions(body, params);
      let endpoint: string;
      let source: string;
      if (params.file_path) {
        endpoint = `collections/${encodeURIComponent(params.collection)}/index/dropbox/file`;
        if (params.source_identity) body.source_identity = params.source_identity;
        body.file_path = params.file_path;
        source = `dropbox:${params.file_path}`;
      } else if (params.directory_path) {
        endpoint = `collections/${encodeURIComponent(params.collection)}/index/dropbox/directory`;
        body.directory_path = params.directory_path;
        source = `dropbox:${params.directory_path}`;
      } else {
        endpoint = `collections/${encodeURIComponent(params.collection)}/index/dropbox`;
        source = "dropbox (whole account)";
      }
      log(`Indexing ${source} into '${params.collection}'`);
      const data = await captainFetch(config, endpoint, { method: "POST", body });
      return jobStartedResponse(data.job_id, source);
    }
  );

  // ── captain_index_supabase ──────────────────────────────────
  server.registerTool(
    "captain_index_supabase",
    {
      title: "Index from Supabase Storage",
      description:
        "Index files from Supabase Storage (S3-compatible) into a Captain collection. Indexes a whole bucket, a directory, a single file, or an explicit list of objects from a JSON Lines manifest in the same bucket (manifest_path). " +
        "Requires the Supabase S3 endpoint URL and access key / secret.",
      inputSchema: {
        collection: z.string().describe("Collection name to index into"),
        bucket_name: z.string().describe("Supabase storage bucket name"),
        endpoint_url: z.string().describe("Supabase S3 endpoint URL"),
        access_key_id: z.string().describe("Supabase S3 access key ID"),
        secret_access_key: z.string().describe("Supabase S3 secret access key"),
        region: z.string().optional().describe("Region (default: us-east-1)"),
        directory_path: z.string().optional().describe("Directory/prefix within the bucket"),
        file_path: z.string().optional().describe("Single object key within the bucket"),
        manifest_path: z.string().optional().describe("Manifest mode: path within the bucket of a JSON Lines file, one {\"uri\": \"s3://bucket/key\"} per line plus optional source_identity (one document per identity: a repeat is skipped or, with overwrite_existing, replaced), custom_metadata, checksum, version_id, size and etag. Up to 1,000,000 lines, 500 MB total and 10 KB per line, plain UTF-8 and uncompressed; unusable lines are counted on the job, never fail it"),
        processing_type: processingTypeEnum("Parsing tier: 'advanced' (default here) or 'basic'.").optional(),
        ...indexOptionFields,
      },
    },
    async (params): Promise<ToolResult> => {
      const config = getConfig();
      return indexS3Compatible(config, "supabase", params);
    }
  );

  // ── captain_index_backblaze ─────────────────────────────────
  server.registerTool(
    "captain_index_backblaze",
    {
      title: "Index from Backblaze B2",
      description:
        "Index files from Backblaze B2 (S3-compatible) into a Captain collection. Indexes a whole bucket, a directory, a single file, or an explicit list of objects from a JSON Lines manifest in the same bucket (manifest_path). " +
        "Requires the Backblaze S3 endpoint URL and application key ID / key.",
      inputSchema: {
        collection: z.string().describe("Collection name to index into"),
        bucket_name: z.string().describe("Backblaze B2 bucket name"),
        endpoint_url: z.string().describe("Backblaze S3 endpoint URL"),
        access_key_id: z.string().describe("Backblaze application key ID"),
        secret_access_key: z.string().describe("Backblaze application key"),
        region: z.string().optional().describe("Region (default: us-east-1)"),
        directory_path: z.string().optional().describe("Directory/prefix within the bucket"),
        file_path: z.string().optional().describe("Single object key within the bucket"),
        manifest_path: z.string().optional().describe("Manifest mode: path within the bucket of a JSON Lines file, one {\"uri\": \"s3://bucket/key\"} per line plus optional source_identity (one document per identity: a repeat is skipped or, with overwrite_existing, replaced), custom_metadata, checksum, version_id, size and etag. Up to 1,000,000 lines, 500 MB total and 10 KB per line, plain UTF-8 and uncompressed; unusable lines are counted on the job, never fail it"),
        processing_type: processingTypeEnum("Parsing tier: 'advanced' (default here) or 'basic'.").optional(),
        ...indexOptionFields,
      },
    },
    async (params): Promise<ToolResult> => {
      const config = getConfig();
      return indexS3Compatible(config, "backblaze", params);
    }
  );

  // ── captain_index_gdrive ────────────────────────────────────
  server.registerTool(
    "captain_index_gdrive",
    {
      title: "Index from Google Drive",
      description:
        "Index files from Google Drive into a Captain collection. Indexes a whole Drive, a folder (recursive), or a single file. " +
        "Requires a Google service-account JSON key with domain-wide delegation and the email of the user to impersonate.",
      inputSchema: {
        collection: z.string().describe("Collection name to index into"),
        service_account_json: z.string().describe("Google service account JSON key (stringified)"),
        subject_email: z.string().describe("Email of the Drive user to impersonate (domain-wide delegation)"),
        folder_id: z.string().optional().describe("Drive folder id to index recursively (omit for whole Drive)"),
        file_id: z.string().optional().describe("Single Drive file id"),
        processing_type: processingTypeEnum("Parsing tier: 'advanced' (default here) or 'basic'.").optional(),
        ...indexOptionFields,
      },
    },
    async (params): Promise<ToolResult> => {
      const config = getConfig();
      const body: Record<string, unknown> = {
        service_account_json: params.service_account_json,
        subject_email: params.subject_email,
        processing_type: params.processing_type || "advanced",
      };
      applyIndexOptions(body, params);
      let endpoint: string;
      let source: string;
      if (params.file_id) {
        endpoint = `collections/${encodeURIComponent(params.collection)}/index/gdrive/file`;
        body.file_id = params.file_id;
        source = `gdrive:file/${params.file_id}`;
      } else if (params.folder_id) {
        endpoint = `collections/${encodeURIComponent(params.collection)}/index/gdrive/directory`;
        body.folder_id = params.folder_id;
        source = `gdrive:folder/${params.folder_id}`;
      } else {
        endpoint = `collections/${encodeURIComponent(params.collection)}/index/gdrive`;
        source = `gdrive (${params.subject_email})`;
      }
      log(`Indexing ${source} into '${params.collection}'`);
      const data = await captainFetch(config, endpoint, { method: "POST", body });
      return jobStartedResponse(data.job_id, source);
    }
  );

  // ── captain_index_confluence ────────────────────────────────
  // The Confluence routes refuse skip_existing and overwrite_existing (a second
  // call already skips unchanged pages), so this tool takes its own options and
  // not the shared indexOptionFields.
  server.registerTool(
    "captain_index_confluence",
    {
      title: "Import from Confluence",
      description:
        "Import a Confluence Cloud site into a Captain collection: every space the token can see, a list of spaces, one space, or one page with the pages under it. " +
        "Pages become Markdown documents with their comments; attached files are imported too. Pictures, audio and video are imported only with include_images. " +
        "Requires an Atlassian account email and an Atlassian API token; Captain sees only what that token can see. " +
        "Running it again skips unchanged pages at no cost and replaces changed ones in place; force re-imports everything. " +
        "Only one Confluence import runs per collection at a time: a second call while one runs is refused with 409.",
      inputSchema: {
        collection: z.string().describe("Collection name to import into"),
        confluence_site: z.string().describe("Confluence Cloud site host, e.g. acme.atlassian.net"),
        confluence_email: z.string().describe("Email of the Atlassian account the API token belongs to"),
        confluence_api_token: z.string().describe("Atlassian API token for that account"),
        space_key: z.string().trim().min(1).optional().describe("Import only this space (by key, e.g. ENG)"),
        page_id: z.string().trim().regex(/^\d+$/, "page_id is the numeric id from the page URL").optional().describe("Import only this page, by its numeric id from the page URL"),
        include_descendants: z.boolean().optional().describe("With page_id: also import the pages under it (default true)"),
        space_keys: z.array(z.string().trim().min(1)).min(1).max(100).optional().describe("Whole-site import limited to these spaces (omit for every space the token can see)"),
        include_attachments: z.boolean().optional().describe("Import files attached to pages (default true)"),
        include_images: z.boolean().optional().describe("Also import pictures, audio and video attached to pages (default false). Requires include_attachments"),
        include_comments: z.boolean().optional().describe("Add footer and inline comments to each page (default true). A new comment re-indexes its page"),
        force: z.boolean().optional().describe("Re-import every page and attachment, changed or not (default false)"),
        processing_type: processingTypeEnum("Parsing tier for attached files: 'advanced' (default here) or 'basic'.").optional(),
        custom_metadata: indexOptionFields.custom_metadata,
        mask_pii: indexOptionFields.mask_pii,
        pii_engine: indexOptionFields.pii_engine,
        pii_fallback: indexOptionFields.pii_fallback,
        pii_fields: indexOptionFields.pii_fields,
        pii_instructions: indexOptionFields.pii_instructions,
      },
    },
    async (params): Promise<ToolResult> => {
      const hasPage = params.page_id !== undefined;
      const hasSpace = params.space_key !== undefined;
      if (hasPage && hasSpace) {
        throw new Error("Give `page_id` or `space_key`, not both.");
      }
      if (params.space_keys !== undefined && (hasPage || hasSpace)) {
        throw new Error("`space_keys` is for a whole-site import. Leave out `page_id` and `space_key`, or drop `space_keys`.");
      }
      const config = getConfig();
      const body: Record<string, unknown> = {
        confluence_site: params.confluence_site,
        confluence_email: params.confluence_email,
        confluence_api_token: params.confluence_api_token,
        processing_type: params.processing_type || "advanced",
      };
      for (const k of ["include_attachments", "include_images", "include_comments", "force", "custom_metadata", "mask_pii", "pii_engine", "pii_fallback", "pii_fields", "pii_instructions"] as const) {
        if (params[k] !== undefined) body[k] = params[k];
      }
      const base = `collections/${encodeURIComponent(params.collection)}/index/confluence`;
      let endpoint: string;
      let source: string;
      if (hasPage) {
        endpoint = `${base}/page`;
        body.page_id = params.page_id;
        if (params.include_descendants !== undefined) body.include_descendants = params.include_descendants;
        source = `confluence:${params.confluence_site}/page/${params.page_id}`;
      } else if (hasSpace) {
        endpoint = `${base}/space`;
        body.space_key = params.space_key;
        source = `confluence:${params.confluence_site}/space/${params.space_key}`;
      } else {
        endpoint = base;
        if (params.space_keys !== undefined) body.space_keys = params.space_keys;
        source = `confluence:${params.confluence_site}`;
      }
      log(`Importing ${source} into '${params.collection}'`);
      const data = await captainFetch(config, endpoint, { method: "POST", body });
      return jobStartedResponse(data.job_id, source);
    }
  );

  // ── captain_index_sharepoint ────────────────────────────────
  server.registerTool(
    "captain_index_sharepoint",
    {
      title: "Index from SharePoint",
      description:
        "Index files from a SharePoint site into a Captain collection. Indexes the site's default drive, a folder (recursive), or a single file. " +
        "Requires Microsoft Graph app credentials (tenant_id, client_id, client_secret) with SharePoint read access.",
      inputSchema: {
        collection: z.string().describe("Collection name to index into"),
        tenant_id: z.string().describe("Microsoft Entra tenant id"),
        client_id: z.string().describe("Microsoft Graph app (client) id"),
        client_secret: z.string().describe("Microsoft Graph app client secret"),
        site_url: z.string().describe("SharePoint site URL"),
        drive_id: z.string().optional().describe("Specific document library (drive) id (default: the site's default drive)"),
        folder_id: z.string().optional().describe("Folder id to index recursively"),
        item_id: z.string().optional().describe("Single item (file) id"),
        processing_type: processingTypeEnum("Parsing tier: 'advanced' (default here) or 'basic'.").optional(),
        ...indexOptionFields,
      },
    },
    async (params): Promise<ToolResult> => {
      const config = getConfig();
      const body: Record<string, unknown> = {
        tenant_id: params.tenant_id,
        client_id: params.client_id,
        client_secret: params.client_secret,
        site_url: params.site_url,
        processing_type: params.processing_type || "advanced",
      };
      if (params.drive_id) body.drive_id = params.drive_id;
      applyIndexOptions(body, params);
      let endpoint: string;
      let source: string;
      if (params.item_id) {
        endpoint = `collections/${encodeURIComponent(params.collection)}/index/sharepoint/file`;
        body.item_id = params.item_id;
        source = `sharepoint:file/${params.item_id}`;
      } else if (params.folder_id) {
        endpoint = `collections/${encodeURIComponent(params.collection)}/index/sharepoint/directory`;
        body.folder_id = params.folder_id;
        source = `sharepoint:folder/${params.folder_id}`;
      } else {
        endpoint = `collections/${encodeURIComponent(params.collection)}/index/sharepoint`;
        source = `sharepoint (${params.site_url})`;
      }
      log(`Indexing ${source} into '${params.collection}'`);
      const data = await captainFetch(config, endpoint, { method: "POST", body });
      return jobStartedResponse(data.job_id, source);
    }
  );

  // ── captain_index_onedrive ──────────────────────────────────
  server.registerTool(
    "captain_index_onedrive",
    {
      title: "Index from OneDrive",
      description:
        "Index files from a user's OneDrive into a Captain collection. Indexes the whole OneDrive, a folder (recursive), or a single file. " +
        "Requires Microsoft Graph app credentials (tenant_id, client_id, client_secret) and the target user's email.",
      inputSchema: {
        collection: z.string().describe("Collection name to index into"),
        tenant_id: z.string().describe("Microsoft Entra tenant id"),
        client_id: z.string().describe("Microsoft Graph app (client) id"),
        client_secret: z.string().describe("Microsoft Graph app client secret"),
        user_email: z.string().describe("Email of the OneDrive owner to index"),
        folder_id: z.string().optional().describe("Folder id to index recursively"),
        item_id: z.string().optional().describe("Single item (file) id"),
        processing_type: processingTypeEnum("Parsing tier: 'advanced' (default here) or 'basic'.").optional(),
        ...indexOptionFields,
      },
    },
    async (params): Promise<ToolResult> => {
      const config = getConfig();
      const body: Record<string, unknown> = {
        tenant_id: params.tenant_id,
        client_id: params.client_id,
        client_secret: params.client_secret,
        user_email: params.user_email,
        processing_type: params.processing_type || "advanced",
      };
      applyIndexOptions(body, params);
      let endpoint: string;
      let source: string;
      if (params.item_id) {
        endpoint = `collections/${encodeURIComponent(params.collection)}/index/onedrive/file`;
        body.item_id = params.item_id;
        source = `onedrive:file/${params.item_id}`;
      } else if (params.folder_id) {
        endpoint = `collections/${encodeURIComponent(params.collection)}/index/onedrive/directory`;
        body.folder_id = params.folder_id;
        source = `onedrive:folder/${params.folder_id}`;
      } else {
        endpoint = `collections/${encodeURIComponent(params.collection)}/index/onedrive`;
        source = `onedrive (${params.user_email})`;
      }
      log(`Indexing ${source} into '${params.collection}'`);
      const data = await captainFetch(config, endpoint, { method: "POST", body });
      return jobStartedResponse(data.job_id, source);
    }
  );
}

// Render a CompactionStatus, the progress shape the compact, compaction-status
// and retry endpoints all return (nested under `compaction` on the compact
// response, at the top level on the other two). Optional fields print only when
// present, so the same helper serves the terse start response and the full poll.
function compactionLines(c: any): string[] {
  const lines = [`Status: ${c.status ?? "unknown"}`];
  if (c.rows_copied != null || c.rows_seen != null)
    lines.push(`Rows: ${c.rows_copied ?? 0} copied${c.rows_seen != null ? ` of ${c.rows_seen} seen` : ""}`);
  if (c.names_before != null || c.names_after != null)
    lines.push(`Attribute names: ${c.names_before ?? "?"} -> ${c.names_after ?? "?"}`);
  if (c.shards_done != null) lines.push(`Shards: ${c.shards_done} of 256 written`);
  const when = ["started_at", "finished_at", "updated_at"].filter((k) => c[k]).map((k) => `${k.replace(/_at$/, "")} ${c[k]}`);
  if (when.length) lines.push(`Timeline: ${when.join(", ")}`);
  if (c.error) lines.push(`Error: ${c.error}`);
  return lines;
}

// Shared handler for the S3-compatible providers (Supabase, Backblaze): identical
// request shape (bucket_name / endpoint_url / access_key_id / secret_access_key /
// region) with a bucket|file|directory endpoint triad.
async function indexS3Compatible(
  config: CaptainConfig,
  provider: "supabase" | "backblaze",
  params: {
    collection: string;
    bucket_name: string;
    endpoint_url: string;
    access_key_id: string;
    secret_access_key: string;
    region?: string;
    directory_path?: string;
    file_path?: string;
    manifest_path?: string;
    processing_type?: ProcessingType;
  } & IndexOptions,
): Promise<ToolResult> {
  const body: Record<string, unknown> = {
    bucket_name: params.bucket_name,
    endpoint_url: params.endpoint_url,
    access_key_id: params.access_key_id,
    secret_access_key: params.secret_access_key,
    region: params.region || "us-east-1",
    processing_type: params.processing_type || "advanced",
  };
  applyIndexOptions(body, params);
  const base = `collections/${encodeURIComponent(params.collection)}/index/${provider}`;
  let endpoint: string;
  let source: string;
  if (params.file_path) {
    endpoint = `${base}/file`;
    body.file_uri = params.file_path;
    source = `${provider}://${params.bucket_name}/${params.file_path}`;
  } else if (params.manifest_path) {
    endpoint = `${base}/manifest`;
    body.manifest_uri = `s3://${params.bucket_name}/${params.manifest_path}`;
    source = `manifest ${provider}://${params.bucket_name}/${params.manifest_path}`;
  } else if (params.directory_path) {
    endpoint = `${base}/directory`;
    body.directory_path = params.directory_path;
    source = `${provider}://${params.bucket_name}/${params.directory_path}`;
  } else {
    endpoint = base;
    source = `${provider}://${params.bucket_name}`;
  }
  log(`Indexing ${source} into '${params.collection}'`);
  const data = await captainFetch(config, endpoint, { method: "POST", body });
  return jobStartedResponse(data.job_id, source);
}
