import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getConfig, captainFetch, textResult, type ToolResult } from "./captainClient.js";

// Customer-cloud edition only: the install's monitoring, the same numbers as the Admin's Monitoring
// page (GET /v2/install/monitoring/*). The API key needs the "monitoring" permission, which only an
// Admin of the install can give a key. Every answer is counts, times and words from fixed lists:
// no query text, file name or person.

export const MONITORING_TOOL_NAMES = [
  "captain_monitoring_summary", "captain_monitoring_usage", "captain_monitoring_infra", "captain_monitoring_traces", "captain_monitoring_trace",
  "captain_monitoring_alerts", "captain_monitoring_health_report",
] as const;

const PERIOD = z.enum(["hour", "day", "week", "month"]);
// A health report's date range: what GET /v2/install/monitoring/health-report takes (the API checks it again).
const RANGE_TIME = z.string().trim().min(1).max(40);

export function rangeQuery(start: string, end: string): string {
  return `start=${encodeURIComponent(start.trim())}&end=${encodeURIComponent(end.trim())}`;
}
const KEY_NOTE = " Needs an API key with the Monitoring permission (an Admin of the install gives it on the API keys page).";

async function read(path: string): Promise<ToolResult> {
  const data = await captainFetch(getConfig(), `install/monitoring/${path}`);
  return textResult(JSON.stringify(data));
}

export function registerMonitoringTools(server: McpServer): void {
  server.registerTool(
    "captain_monitoring_summary",
    {
      title: "Install monitoring overview",
      description:
        "What the Admin's Monitoring page shows at a glance: Model calls, Indexing, Sync, Services and disks, and Alerts, " +
        "each with a status (ok, problem or unknown) and the line its card shows, which says what is wrong when the " +
        "status is problem. Then the numbers in full. Start here, then read usage, infra or traces for detail." + KEY_NOTE,
      inputSchema: { window: z.enum(["hour", "day", "week"]).optional().describe("hour (default), day or week") },
    },
    async ({ window }): Promise<ToolResult> => read(`summary?window=${window ?? "hour"}`),
  );

  server.registerTool(
    "captain_monitoring_usage",
    {
      title: "Install usage over time",
      description:
        "Usage of this Captain install over a period, in time buckets (1 min for an hour, 15 min for a day, 1 h for a " +
        "week, 6 h for a month): searches and indexing requests a minute with errors and p50/p95/p99 latency in ms, " +
        "files and chunks indexed a minute and failed steps, model calls by role and provider (calls, tokens in and " +
        "out, errors, refused for rate limit, p95 ms, estimated spend in USD), and sync runs. Role model_check is the " +
        "install's own model availability test calls, not users' traffic." + KEY_NOTE,
      inputSchema: { period: PERIOD.optional().describe("hour (default), day, week or month (30 days)") },
    },
    async ({ period }): Promise<ToolResult> => read(`usage?period=${period ?? "hour"}`),
  );

  server.registerTool(
    "captain_monitoring_infra",
    {
      title: "Install infrastructure",
      description:
        "This install's infrastructure now and over a period: per part (api, api-query, each worker-<kind> pool, " +
        "vector-db, temporal, parser, ...) pods, pods ready, replicas ready and wanted, restarts, CPU in millicores and " +
        "memory in bytes against their limits (a limit of 0 means none set); node count; the vector store's points, " +
        "segments, disk, memory and shards; the workflow queues' backlog; the database's size and connections." + KEY_NOTE,
      inputSchema: { period: PERIOD.optional().describe("History period: hour (default), day, week or month") },
    },
    async ({ period }): Promise<ToolResult> => read(`infra?period=${period ?? "hour"}`),
  );

  server.registerTool(
    "captain_monitoring_traces",
    {
      title: "Slow requests and where time goes",
      description:
        "The slowest (or latest) searches, chat answers and indexing jobs of the last hour or day, each with its " +
        "trace_id, duration and span count, plus an aggregate flame graph: per path of step names from the root " +
        "(e.g. api.search > search.rerank > model.rerank) the count, total ms, self ms, p95 ms and errors. Use " +
        "captain_monitoring_trace with a trace_id for one trace's steps." + KEY_NOTE,
      inputSchema: {
        period: z.enum(["hour", "day"]).optional().describe("hour (default) or day. Spans are kept 24 hours by default"),
        kind: z.enum(["all", "search", "chat", "index"]).optional().describe("Which requests (default all)"),
        order: z.enum(["slowest", "latest"]).optional().describe("slowest (default) or latest"),
      },
    },
    async ({ period, kind, order }): Promise<ToolResult> =>
      read(`traces?period=${period ?? "hour"}&kind=${kind ?? "all"}&order=${order ?? "slowest"}`),
  );

  server.registerTool(
    "captain_monitoring_trace",
    {
      title: "One trace's steps",
      description:
        "Every step of one request or indexing job, for a waterfall: name, parent, offset from the start in ms, " +
        "duration in ms, status, whether it failed, and its counts (results, chunks, pages, tokens, bytes)." + KEY_NOTE,
      inputSchema: { trace_id: z.string().uuid().describe("A trace_id from captain_monitoring_traces") },
    },
    async ({ trace_id }): Promise<ToolResult> => read(`traces/${encodeURIComponent(trace_id)}`),
  );

  server.registerTool(
    "captain_monitoring_alerts",
    {
      title: "Install alerts",
      description:
        "This install's alerts, open and ended: a model refusing calls for rate limit, Captain workflows failing, a " +
        "sync source failing, a disk almost full, a service restarting, the nightly vector store backup failing. Each " +
        "with its value, threshold and when it opened and closed." + KEY_NOTE,
      inputSchema: {},
    },
    async (): Promise<ToolResult> => read("alerts"),
  );

  server.registerTool(
    "captain_monitoring_health_report",
    {
      title: "Install health report",
      description:
        "The install's health report as it would be sent right now: versions, services and pools, workflows, " +
        "requests, model calls, sync, stores, alerts, settings, the last minute's usage, infrastructure and where time " +
        "went in the last hour. With start and end (both or neither) it also holds `period`: searches and indexing " +
        "requests, pages indexed, failures by kind, model calls and estimated spend, and alerts opened, summed over " +
        "that date range. The range may reach 31 days back and end no later than now. Allow-listed numbers and words " +
        "only. Builds it only: nothing is sent or recorded." + KEY_NOTE,
      inputSchema: {
        start: RANGE_TIME.optional().describe("Start of the date range: 2026-12-01, 2026-12-01T08:00:00Z, or seconds since 1970. Send with end."),
        end: RANGE_TIME.optional().describe("End of the date range, up to now. Send with start."),
      },
    },
    async ({ start, end }): Promise<ToolResult> => {
      if ((start === undefined) !== (end === undefined)) {
        return { ...textResult("Send both start and end, or neither for a report of now."), isError: true } as ToolResult;
      }
      return read(start === undefined ? "health-report" : `health-report?${rangeQuery(start, end!)}`);
    },
  );
}
