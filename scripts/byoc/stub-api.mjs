// A stand-in for the Captain API, for the customer-cloud edition tests. It
// records every request it receives and answers with a small JSON body. No
// real data: every value here is made up.
//
// In a test:   const stub = await startStub();  stub.requests / stub.url / stub.close()
// Standalone:  node stub-api.mjs 9000   (GET /__requests returns what it saw)
import http from "node:http";
import { fileURLToPath } from "node:url";

export function startStub(port = 0, host = "127.0.0.1") {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const url = new URL(req.url, "http://stub");
      const send = (status, body) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (url.pathname === "/__requests") return send(200, requests);
      const raw = Buffer.concat(chunks);
      const isJson = (req.headers["content-type"] || "").startsWith("application/json");
      let body = null;
      if (isJson) { try { body = JSON.parse(raw.toString("utf8")); } catch { body = null; } }
      requests.push({
        method: req.method, path: url.pathname, query: url.search,
        authorization: req.headers.authorization ?? null,
        organization: req.headers["x-organization-id"] ?? null,
        host: req.headers.host ?? null,
        body, bytes: raw.length,
      });
      if (req.method === "POST" && /\/evals\/uploads$/.test(url.pathname)) {
        // The link names a host that is NOT this stub, the way a hosted API
        // names its upload host. The server must follow it on the API it was
        // configured with, never on the host in the link.
        return send(200, {
          upload_id: "evu_stub", expires_at: "2030-01-01T00:00:00Z",
          upload_url: "https://uploads.elsewhere.invalid/uploads/evals/org_stub/evu_stub.ndjson?sig=stub",
        });
      }
      if (url.pathname === "/v2/collections" && req.method === "GET") {
        return send(200, { collections: [{ collection_name: "stub-collection", collection_id: "col_stub", document_count: 0 }] });
      }
      // `status: completed` ends any poll loop at once.
      send(200, { status: "completed", job_id: "job_stub", results: [], items: [], data: [] });
    });
  });
  return new Promise((resolve) => {
    server.listen(port, host, () => {
      const p = server.address().port;
      resolve({
        requests, port: p, url: `http://127.0.0.1:${p}`,
        close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
      });
    });
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const stub = await startStub(Number(process.argv[2] || 9000), "0.0.0.0");
  process.stderr.write(`[stub-api] listening on :${stub.port}\n`);
  process.on("SIGTERM", () => process.exit(0));
}
