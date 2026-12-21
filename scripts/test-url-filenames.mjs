import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerCaptainTools } from "../dist/tools.js";
import { runWithConfig } from "../dist/captainClient.js";

function handlers() {
  const map = new Map();
  registerCaptainTools({ registerTool: (name, definition, handler) => map.set(name, { definition, handler }) });
  return map;
}
const callTool = (args) => runWithConfig({ apiKey: "synthetic" }, () => handlers().get("captain_index_file").handler(args));

// Answers every GET (the file download) and records the names of the uploaded files.
function captureUploadedNames(t) {
  const names = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (!options || !options.method || options.method === "GET") {
      return new Response("file bytes", { status: 200 });
    }
    for (const f of options.body.getAll("files")) names.push(f.name);
    return new Response(JSON.stringify({ job_id: "job_1", status: "pending" }), { status: 200 });
  });
  return names;
}

test("a file fetched from a URL keeps its real name, not the percent-encoded one", async (t) => {
  const names = captureUploadedNames(t);
  await callTool({
    collection: "docs",
    urls: [
      "https://cdn.example.com/files/Q3%20Report.pdf",
      "https://bucket.s3.amazonaws.com/r%C3%A9sum%C3%A9.pdf?X-Amz-Signature=abc",
    ],
  });
  assert.deepEqual(names, ["Q3 Report.pdf", "résumé.pdf"]);
});

test("a URL file has the same name as the same file given by path", async (t) => {
  // skip_existing and replace-by-filename match on the filename, so the two
  // ways of sending one file must produce one name.
  const dir = await mkdtemp(join(tmpdir(), "url-names-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const local = join(dir, "Board Minutes 2025.docx");
  await writeFile(local, "file bytes");
  const names = captureUploadedNames(t);
  await callTool({ collection: "docs", urls: ["https://files.example/Board%20Minutes%202025.docx"], paths: local });
  assert.equal(names.length, 2);
  assert.equal(names[0], names[1], `the URL upload was named ${names[0]} but the path upload ${names[1]}`);
});

test("an encoded slash cannot put a folder into the filename", async (t) => {
  const names = captureUploadedNames(t);
  await callTool({ collection: "docs", urls: ["https://files.example/reports%2F2025%2Fq3.pdf"] });
  assert.deepEqual(names, ["q3.pdf"]);
});

test("a name that is not valid percent-encoding is kept as it is", async (t) => {
  const names = captureUploadedNames(t);
  await callTool({ collection: "docs", urls: ["https://files.example/100%.pdf", "https://files.example/plain.txt"] });
  assert.deepEqual(names, ["100%.pdf", "plain.txt"]);
});

test("a URL with no file name in its path still uploads as 'download'", async (t) => {
  const names = captureUploadedNames(t);
  await callTool({ collection: "docs", urls: ["https://files.example/"] });
  assert.deepEqual(names, ["download"]);
});
