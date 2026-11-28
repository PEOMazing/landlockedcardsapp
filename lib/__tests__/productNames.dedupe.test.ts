import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeName, looseKey, matchProduct, matchedProduct,
  wouldDuplicate, findDuplicateGroups, indexByName,
} from "../productNames";

const p = (name: string, extra: Record<string, any> = {}) =>
  ({ id: "rec" + name.replace(/\W/g, "").slice(0, 12), fields: { "Product Name": name, ...extra } }) as any;

// Every pair below is a real duplicate that got created in the live base.
test("dup-v1: the four shapes that actually made duplicates", () => {
  assert.equal(normalizeName("Sword & Shield Booster Pack"), normalizeName("Sword and Shield Booster Pack"));
  assert.equal(normalizeName("Chaos Rising 3-Pack Blister [Charmeleon]"), normalizeName("Chaos Rising 3 Pack Blister [Charmeleon]"));
  assert.equal(normalizeName("Pokemon TCG: Trainer's Toolkit (2025)"), normalizeName("Pokemon tcg: Trainer's Toolkit (2025)"));
  assert.equal(
    normalizeName("Slashing Legends Tin [Zacian ex] - Miscellaneous Cards & Products (MCAP)"),
    normalizeName("Slashing Legends Tin [Zacian ex]"),
  );
});

// The normaliser must NOT merge things that are genuinely different products.
test("dup-v1: distinctions that must survive normalising", () => {
  const differs = (a: string, b: string) => assert.notEqual(normalizeName(a), normalizeName(b), `${a} === ${b}`);
  differs("Pitch Black Booster Box", "Pitch Black Booster Pack");
  differs("Nihil Zero Booster Box", "Nihil Zero Booster Pack");
  differs("First Partner Illustration Collection (Series 2)", "First Partner Illustration Collection (Series 3)");
  differs("Mega Evolution Single Pack Blister [Drifblim]", "Mega Evolution Single Pack Blister [Drifloon]");
  differs("Abyss Eye Booster Pack (JPN)", "Abyss Eye Booster Pack (KRN)");
  differs("Ninja Spinner Booster Pack - KRN", "Ninja Spinner Booster Pack - JPN");
  differs("30th Celebration ex Tin [Greninja ex] (Retail Version)", "30th Celebration ex Tin [Greninja ex] (International Version)");
});

test("an ampersand paste now finds the existing product instead of missing", () => {
  const inv = [p("Sword & Shield Booster Pack")];
  const m = matchProduct("Sword and Shield Booster Pack", inv);
  assert.equal(m.kind, "exact");
  assert.equal(matchedProduct(m)!.id, inv[0].id);
});

test("the set-code suffix no longer forks a product", () => {
  const inv = [p("Slashing Legends Tin [Zacian ex]")];
  const m = matchProduct("Slashing Legends Tin [Zacian ex] - Miscellaneous Cards & Products (MCAP)", inv);
  assert.equal(matchedProduct(m)!.id, inv[0].id);
});

test("Whatnot names count as aliases", () => {
  const inv = [p("Pitch Black Elite Trainer Box", { "Whatnot Names": "PITCH BLACK ETB\nPB ETB" })];
  assert.equal(matchedProduct(matchProduct("pitch black etb", inv))!.id, inv[0].id);
});

test("word-order twins are reported as near, not as a clean miss", () => {
  const inv = [p("Pokemon Center Pitch Black ETB")];
  const m = matchProduct("Pitch Black Pokemon Center ETB", inv);
  assert.equal(m.kind, "none");
  assert.deepEqual((m as any).near.map((r: any) => r.id), [inv[0].id]);
  // and the guard therefore refuses to let it be created
  assert.equal(wouldDuplicate("Pitch Black Pokemon Center ETB", inv).length, 1);
});

test("a genuinely new product is still allowed through", () => {
  const inv = [p("Pitch Black Booster Pack"), p("Chaos Rising Booster Pack")];
  const m = matchProduct("Crimson Haze Booster Pack - KRN", inv);
  assert.equal(m.kind, "none");
  assert.equal((m as any).near, undefined);
  assert.deepEqual(wouldDuplicate("Crimson Haze Booster Pack - KRN", inv), []);
});

test("a box is never allowed to satisfy a pack", () => {
  const inv = [p("Pitch Black Booster Box")];
  assert.equal(wouldDuplicate("Pitch Black Booster Pack", inv).length, 0);
});

test("findDuplicateGroups sees what the guard would block", () => {
  const inv = [
    p("Sword & Shield Booster Pack"), p("Sword and Shield Booster Pack"),
    p("Journey Together Booster Bundle"), p("Journey together booster bundle"),
    p("Crimson Haze Booster Pack - KRN"),
  ];
  const groups = findDuplicateGroups(inv);
  assert.equal(groups.length, 2);
  assert.ok(groups.every((g) => g.length === 2));
});

test("indexByName keys on the normalised name and current beats former", () => {
  const live = p("Pitch black booster pack", { "Former Names": "pitch black booster pack" });
  const dead = p("Pitch Black Booster Pack");
  const idx = indexByName([dead, live]);
  assert.equal(idx.get(normalizeName("PITCH-BLACK BOOSTER PACK"))!.id, live.id);
});

test("looseKey ignores order and repeats but not vocabulary", () => {
  assert.equal(looseKey("Booster Pack Pitch Black"), looseKey("Pitch Black Booster Pack"));
  assert.notEqual(looseKey("Pitch Black Booster Pack"), looseKey("Pitch Black Booster Box"));
});

test("show-v1: Show Name is used for display and ignored for matching", () => {
  const rec = p("Slashing Legends Tin [Zacian ex] - Miscellaneous Cards & Products (MCAP)", {
    "Show Name": "Zacian ex Tin",
  });
  const { showName } = require("../productNames");
  assert.equal(showName(rec), "Zacian ex Tin");
  // blank falls back to the real name, so nothing needs backfilling
  assert.equal(showName(p("Pitch Black Booster Pack")), "Pitch Black Booster Pack");
  assert.equal(showName(null), "");
  // and matching is untouched by it
  assert.equal(matchProduct("Slashing Legends Tin [Zacian ex]", [rec]).kind, "exact");
});
