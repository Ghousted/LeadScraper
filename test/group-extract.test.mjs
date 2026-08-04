import { test } from "node:test";
import assert from "node:assert/strict";
import { parseMemberCount, groupsFromRawNodes, applyGroupFilters, fitRank, cleanGroupName } from "../src/lib/group-extract.js";

test("parseMemberCount expands K/M and strips commas", () => {
  assert.equal(parseMemberCount("12K members"), 12000);
  assert.equal(parseMemberCount("1.2M members"), 1200000);
  assert.equal(parseMemberCount("3,456 members"), 3456);
  assert.equal(parseMemberCount("842 members"), 842);
});

test("parseMemberCount returns null when there's no number", () => {
  assert.equal(parseMemberCount(""), null);
  assert.equal(parseMemberCount("members"), null);
  assert.equal(parseMemberCount(null), null);
  assert.equal(parseMemberCount(undefined), null);
});

test("groupsFromRawNodes cleans, parses members, normalizes privacy", () => {
  const out = groupsFromRawNodes([
    { id: "1", name: "UT Student Orgs", url: "https://www.facebook.com/groups/1", membersLabel: "12K members", privacy: "Public" },
    { id: "2", name: "Private Club", url: "https://www.facebook.com/groups/2", membersLabel: "3,400 members", privacy: "Private" },
  ]);
  assert.equal(out.length, 2);
  assert.deepEqual(out[0], { id: "1", name: "UT Student Orgs", url: "https://www.facebook.com/groups/1", members: 12000, membersLabel: "12K members", privacy: "public", activityLabel: "", snippet: "" });
  assert.equal(out[1].privacy, "private");
  assert.equal(out[1].members, 3400);
});

test("groupsFromRawNodes carries activity + snippet through, capped", () => {
  const out = groupsFromRawNodes([
    {
      id: "1", name: "Campus Clubs", url: "https://www.facebook.com/groups/1",
      membersLabel: "12K members", privacy: "public",
      activityLabel: "20 posts a day", snippet: "x".repeat(400),
    },
  ]);
  assert.equal(out[0].activityLabel, "20 posts a day");
  assert.equal(out[0].snippet.length, 240);
});

test("groupsFromRawNodes dedups by id and skips rows missing name or url", () => {
  const out = groupsFromRawNodes([
    { id: "1", name: "A", url: "https://www.facebook.com/groups/1", membersLabel: "5 members", privacy: "public" },
    { id: "1", name: "A dup", url: "https://www.facebook.com/groups/1", membersLabel: "5 members", privacy: "public" },
    { id: "3", name: "", url: "https://www.facebook.com/groups/3" },
    { id: "4", name: "No URL", url: "" },
  ]);
  assert.equal(out.length, 1);
  assert.equal(out[0].name, "A");
});

test("groupsFromRawNodes falls back to url as id and blanks unknown privacy", () => {
  const out = groupsFromRawNodes([
    { name: "No id group", url: "https://www.facebook.com/groups/99", membersLabel: "", privacy: "secret" },
  ]);
  assert.equal(out.length, 1);
  assert.equal(out[0].id, "https://www.facebook.com/groups/99");
  assert.equal(out[0].members, null);
  assert.equal(out[0].privacy, "");
});

// --- cleanGroupName --------------------------------------------------------

test("cleanGroupName strips the accessible-label decoration", () => {
  assert.equal(
    cleanGroupName("Profile photo of 2026-2027 PUPCET ADMISSION INQUIRIES GROUP"),
    "2026-2027 PUPCET ADMISSION INQUIRIES GROUP",
  );
  assert.equal(cleanGroupName("Cover photo of Austin CS Students"), "Austin CS Students");
  assert.equal(cleanGroupName("Link to UT Austin Clubs"), "UT Austin Clubs");
});

test("cleanGroupName keeps a legitimate trailing GROUP and inner words", () => {
  assert.equal(cleanGroupName("PUPCET ADMISSION INQUIRIES GROUP"), "PUPCET ADMISSION INQUIRIES GROUP");
  // "Join" is NOT stripped — the reader drops action buttons instead, and stripping
  // it here would rename a real group.
  assert.equal(cleanGroupName("Join the Movement"), "Join the Movement");
});

test("cleanGroupName drops a folded privacy tail and invisible characters", () => {
  assert.equal(cleanGroupName("Campus Clubs · Public group"), "Campus Clubs");
  assert.equal(cleanGroupName("Campus Clubs, Private group"), "Campus Clubs");
  assert.equal(cleanGroupName("Campus​Clubs   Austin"), "CampusClubs Austin");
});

test("cleanGroupName unstacks repeated decorations and handles junk input", () => {
  assert.equal(cleanGroupName("Link to profile photo of Dev Club"), "Dev Club");
  assert.equal(cleanGroupName(""), "");
  assert.equal(cleanGroupName(null), "");
});

test("groupsFromRawNodes cleans the name before it reaches the list", () => {
  const out = groupsFromRawNodes([
    { id: "1", name: "Profile photo of Austin Devs", url: "https://www.facebook.com/groups/1", membersLabel: "2K members", privacy: "public" },
  ]);
  assert.equal(out[0].name, "Austin Devs");
});

// --- applyGroupFilters -----------------------------------------------------

const G = (name, members, extra = {}) => ({ id: name, name, url: `https://www.facebook.com/groups/${name}`, members, membersLabel: "", privacy: "public", ...extra });

test("applyGroupFilters drops groups under the member threshold", () => {
  const out = applyGroupFilters([G("big", 5000), G("small", 100)], { minMembers: 1000 });
  assert.deepEqual(out.map((g) => g.name), ["big"]);
});

test("applyGroupFilters keeps groups whose member count is unknown", () => {
  // Hiding a group because we failed to READ its size would make the filter lie
  // about why it dropped something.
  const out = applyGroupFilters([G("known", 100), G("unknown", null)], { minMembers: 1000 });
  assert.deepEqual(out.map((g) => g.name), ["unknown"]);
});

test("applyGroupFilters hides off-target groups only when fitOnly is on", () => {
  const list = [G("good", 10, { fit: "good" }), G("off", 9000, { fit: "off" })];
  assert.deepEqual(applyGroupFilters(list, { fitOnly: true }).map((g) => g.name), ["good"]);
  assert.equal(applyGroupFilters(list, { fitOnly: false }).length, 2);
});

test("applyGroupFilters never hides unscored groups under fitOnly", () => {
  const out = applyGroupFilters([G("unscored", 50), G("off", 9000, { fit: "off" })], { fitOnly: true });
  assert.deepEqual(out.map((g) => g.name), ["unscored"]);
});

test("applyGroupFilters sorts by fit first, member count second", () => {
  const out = applyGroupFilters([
    G("maybe-big", 9000, { fit: "maybe" }),
    G("good-small", 10, { fit: "good" }),
    G("good-big", 5000, { fit: "good" }),
  ], { fitOnly: false });
  assert.deepEqual(out.map((g) => g.name), ["good-big", "good-small", "maybe-big"]);
});

test("applyGroupFilters name search is case-insensitive and combines with the threshold", () => {
  const out = applyGroupFilters([G("Campus Club", 5000), G("Campus Cars", 100), G("Other", 9000)], { nameQuery: "campus c", minMembers: 1000 });
  assert.deepEqual(out.map((g) => g.name), ["Campus Club"]);
});

test("fitRank puts unscored above off-target", () => {
  assert.ok(fitRank("good") < fitRank("maybe"));
  assert.ok(fitRank("maybe") < fitRank(undefined));
  assert.ok(fitRank(undefined) < fitRank("off"));
});
