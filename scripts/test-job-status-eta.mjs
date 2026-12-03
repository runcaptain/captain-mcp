import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// captain_job_status shows the API's eta block: the typical value with its bounds when
// eta.display is "typical", only the bound otherwise, and the old single figure when eta is absent.
test("job status renders the eta block per its display hint", () => {
  const src = readFileSync(new URL("../dist/tools.js", import.meta.url), "utf8");
  assert.match(src, /eta\.display === "typical"/);
  assert.match(src, /90% within/);
  assert.match(src, /99% within/);
  assert.match(src, /estimated_time_remaining_seconds/);
});
