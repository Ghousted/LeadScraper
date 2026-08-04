import { test } from "node:test";
import assert from "node:assert/strict";
import { csvCell, toCsv } from "../src/lib/csv.js";

test("csvCell leaves plain values untouched", () => {
  assert.equal(csvCell("hello"), "hello");
  assert.equal(csvCell(12000), "12000");
  assert.equal(csvCell(null), "");
  assert.equal(csvCell(undefined), "");
});

test("csvCell quotes and escapes commas, quotes, and newlines", () => {
  assert.equal(csvCell("a,b"), '"a,b"');
  assert.equal(csvCell('she said "hi"'), '"she said ""hi"""');
  assert.equal(csvCell("line1\nline2"), '"line1\nline2"');
});

test("toCsv joins headers + rows with CRLF and escapes cells", () => {
  const csv = toCsv(
    ["Name", "Members", "Page link"],
    [
      ["UT Student Orgs", 12000, "https://www.facebook.com/groups/1"],
      ['Club, "Best"', 3400, "https://www.facebook.com/groups/2"],
    ],
  );
  assert.equal(
    csv,
    'Name,Members,Page link\r\n' +
      'UT Student Orgs,12000,https://www.facebook.com/groups/1\r\n' +
      '"Club, ""Best""",3400,https://www.facebook.com/groups/2',
  );
});
