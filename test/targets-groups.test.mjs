import { test } from "node:test";
import assert from "node:assert/strict";
import { buildGroupSearchUrls } from "../src/lib/targets.js";

test("buildGroupSearchUrls encodes each query into a group-search URL", () => {
  const out = buildGroupSearchUrls({ queries: ["student organizations"] });
  assert.deepEqual(out, ["https://www.facebook.com/search/groups/?q=student%20organizations"]);
});

test("buildGroupSearchUrls skips blanks and dedups", () => {
  const out = buildGroupSearchUrls({ queries: ["college", "", "  ", "college", "campus"] });
  assert.deepEqual(out, [
    "https://www.facebook.com/search/groups/?q=college",
    "https://www.facebook.com/search/groups/?q=campus",
  ]);
});

test("buildGroupSearchUrls caps at 6 targets", () => {
  const out = buildGroupSearchUrls({ queries: ["a", "b", "c", "d", "e", "f", "g", "h"] });
  assert.equal(out.length, 6);
});

test("buildGroupSearchUrls tolerates missing/empty input", () => {
  assert.deepEqual(buildGroupSearchUrls({}), []);
  assert.deepEqual(buildGroupSearchUrls({ queries: [] }), []);
});
