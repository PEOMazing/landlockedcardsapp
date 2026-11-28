import type { AtRecord } from "./airtable";

// Products get renamed - most often when a mapped product takes on its real
// TCGplayer name - but the names people type do not. Show sets pasted from
// memory, Collectr exports and portfolio imports all look products up by name,
// and every one of them CREATES a product when the lookup misses. A miss after
// a rename therefore does not fail loudly: it quietly makes a second copy of a
// product you already own, at $0 market, which then drags down profit over
// market on every show it lands in.
//
// So a product answers to its current name and to every name it has been
// renamed away from.

export function productAliases(r: AtRecord): string[] {
  const out: string[] = [];
  const current = String(r.fields["Product Name"] || "").trim();
  if (current) out.push(current);
  for (const f of String(r.fields["Former Names"] || "").split("\n")) {
    const t = f.trim();
    if (t) out.push(t);
  }
  // dup-v1: Whatnot listing titles mapped by hand in the Store sales upload are
  // names this product answers to as surely as a former name. They were already
  // trusted enough to book a sale against; trusting them here stops the next
  // paste of the same title from minting a rival copy.
  for (const f of String(r.fields["Whatnot Names"] || "").split("\n")) {
    const t = f.trim();
    if (t) out.push(t);
  }
  return out;
}

// ---- dup-v1: what counts as "the same name" ----
//
// The matcher used to compare names with trim + lowercase and nothing else.
// That is why the inventory grew 56 duplicate records: every one of these pairs
// read as two different products and the second one got created at $0.
//
//   Sword & Shield Booster Pack      vs  Sword and Shield Booster Pack
//   Chaos Rising 3-Pack Blister      vs  Chaos Rising 3 Pack Blister
//   Pokemon TCG: Trainer's Toolkit   vs  Pokemon tcg: Trainer's Toolkit
//   Slashing Legends Tin [Zacian ex] vs  the same name + " - Miscellaneous Cards & Products (MCAP)"
//
// Normalising folds all four away. What it deliberately does NOT fold is any
// word that distinguishes one real product from another: Box stays different
// from Pack, Series 2 stays different from Series 3, [Drifblim] stays different
// from [Drifloon], and (JPN) stays different from (KRN). Those distinctions are
// the whole catalogue; a normaliser that eats them merges real products, which
// is far worse than a duplicate.
const SET_SUFFIX = /\s*-\s*(ME\d*:|SV\d*:|SWSH\d*:|Miscellaneous Cards)\b.*$/i;

export function normalizeName(s: unknown): string {
  let t = String(s || "");
  t = t.replace(SET_SUFFIX, "");          // the mapper's trailing set tag
  t = t.toLowerCase();
  t = t.replace(/&/g, " and ");           // & and "and" are the same word
  t = t.replace(/[^a-z0-9]+/g, " ");      // hyphens, colons, apostrophes, brackets
  return t.trim().replace(/\s+/g, " ");
}

// A deliberately weaker key: same tokens, any order, each counted once. Only
// ever used to WARN that a near-twin exists. Never used to match silently,
// because word order carries meaning often enough ("Pokemon Center Pitch Black
// ETB" is not "Pitch Black Pokemon Center") that auto-matching on it would
// quietly attach a paste to the wrong product.
export function looseKey(s: unknown): string {
  const toks = normalizeName(s).split(" ").filter(Boolean);
  return Array.from(new Set(toks)).sort().join(" ");
}

// Lowercase name -> record. A current name always beats a former name when two
// products would otherwise claim the same key.
export function indexByName(records: AtRecord[]): Map<string, AtRecord> {
  const map = new Map<string, AtRecord>();
  for (const r of records) {
    const current = normalizeName(r.fields["Product Name"]);
    for (const a of productAliases(r)) {
      const k = normalizeName(a);
      if (!k) continue;
      if (!map.has(k) || k === current) map.set(k, r);
    }
  }
  return map;
}

// Looking a pasted line up against inventory.
//
// The old matcher answered with a product or with null, and null meant two very
// different things that need opposite responses:
//
//   nothing in inventory is called that        -> add the product, or fix the typo
//   several products could be called that      -> say which one you meant
//
// Both came back as "not in inventory", and that message is actively harmful on
// the second one. It tells you to create a product you already own, which is
// exactly how a second copy at $0 market gets made, which is the thing the
// alias system at the top of this file exists to prevent. The user does the
// damage, following instructions the app gave them.
//
// So the result says which case it is, and carries the candidates when it is
// the ambiguous one.
//
// dup-v1 adds a third thing null used to hide: nothing matched, BUT something
// in inventory shares all the same words. That is almost always the same
// product typed differently. It rides along on the "none" result as `near` so
// that every existing `kind === "none"` check keeps compiling and behaving,
// while a caller that wants to stop and ask can read it.

export type NameMatch =
  | { kind: "exact"; product: AtRecord }
  | { kind: "unique"; product: AtRecord }
  | { kind: "ambiguous"; candidates: AtRecord[] }
  | { kind: "none"; near?: AtRecord[] };

// How long a name has to be before substring containment is evidence of
// anything. Without this, a product genuinely named "Tin" or "ETB" matches
// every pasted line that happens to contain those letters, and the paste picks
// up the wrong product silently, which is worse than failing.
//
// Six is above the common short-word traps (tin, etb, pack, box, lot) and below
// the shortest real product names, which run to multiple words.
export const MIN_FUZZY_LEN = 6;

const key = (s: unknown) => normalizeName(s);

export function matchProduct(name: string, inventory: AtRecord[]): NameMatch {
  const n = key(name);
  if (!n) return { kind: "none" };

  // An exact hit on any alias wins outright, and a current name beats a former
  // one when both records answer to the same string.
  const exact = inventory.filter((r) => productAliases(r).some((a) => key(a) === n));
  if (exact.length > 0) {
    const current = exact.find((r) => key(r.fields["Product Name"]) === n);
    return { kind: "exact", product: current ?? exact[0] };
  }

  const hits: AtRecord[] = [];
  for (const r of inventory) {
    for (const a of productAliases(r)) {
      const p = key(a);
      if (!p) continue;
      const pastedContainsProduct = p.length >= MIN_FUZZY_LEN && n.includes(p);
      const productContainsPasted = n.length >= MIN_FUZZY_LEN && p.includes(n);
      if (pastedContainsProduct || productContainsPasted) { hits.push(r); break; }
    }
  }

  if (hits.length === 1) return { kind: "unique", product: hits[0] };
  if (hits.length > 1) return { kind: "ambiguous", candidates: hits };

  // Nothing matched. Before letting a caller mint a new product, see whether
  // one already exists with exactly these words in another order.
  const lk = looseKey(name);
  const near = lk
    ? inventory.filter((r) => productAliases(r).some((a) => looseKey(a) === lk))
    : [];
  return near.length > 0 ? { kind: "none", near } : { kind: "none" };
}

/** The product a match landed on, or null when it did not land on one. */
export function matchedProduct(m: NameMatch): AtRecord | null {
  return m.kind === "exact" || m.kind === "unique" ? m.product : null;
}

/** dup-v1: the guard to put in front of every "create a product" path.
 *
 *  Returns the records this name would duplicate, strongest evidence first, or
 *  an empty array when the name really is new. A caller that gets a non-empty
 *  array must ask rather than create: that single rule is what keeps the
 *  catalogue from growing a second copy of something you already own. */
export function wouldDuplicate(name: string, inventory: AtRecord[]): AtRecord[] {
  const m = matchProduct(name, inventory);
  if (m.kind === "exact" || m.kind === "unique") return [m.product];
  if (m.kind === "ambiguous") return m.candidates;
  return m.near ?? [];
}

/** dup-v1: every set of records in the table that answer to the same
 *  normalised name. Powers an admin "find duplicates" view and is the same
 *  rule the guard above uses, so what the view lists is exactly what the guard
 *  would have blocked. */
export function findDuplicateGroups(records: AtRecord[]): AtRecord[][] {
  const byKey = new Map<string, AtRecord[]>();
  for (const r of records) {
    const k = normalizeName(r.fields["Product Name"]);
    if (!k) continue;
    const arr = byKey.get(k);
    if (arr) arr.push(r); else byKey.set(k, [r]);
  }
  return Array.from(byKey.values()).filter((g) => g.length > 1);
}

/** show-v1: what this product is called ON THE WHEEL.
 *
 *  Product Name is the identity. It is what matching runs on, and it gets
 *  auto-renamed by `renameFields` to the canonical TCGplayer name the moment a
 *  product is mapped. That is correct for matching and wrong for a customer
 *  reading a listing, which is how titles like
 *
 *      Slashing Legends Tin [Zacian ex] - Miscellaneous Cards & Products (MCAP)
 *
 *  ended up on a wheel. Show Name is the display name, free to be short and
 *  readable, and blank means "just use the real name" so nothing needs a
 *  backfill.
 *
 *  Deliberately display-only. Nothing in productNames matches on it, so
 *  editing it can never break a paste or orphan a line. */
export function showName(r: { fields: Record<string, any> } | null | undefined): string {
  const shown = String(r?.fields?.["Show Name"] || "").trim();
  if (shown) return shown;
  return String(r?.fields?.["Product Name"] || "").trim();
}

// Fields that rename a mapped product to its real TCGplayer name, keeping the
// name it had so nothing that looks products up by name breaks. Returns null
// when there is nothing to do, so callers can merge it into an update blindly.
//
// This runs wherever a product's exact TCGplayer identity is known: at the
// moment it is mapped, and on every refresh afterwards. A mapped product id
// cannot be the wrong product, so its name is a fact, not a guess.
export function renameFields(
  rec: { fields: Record<string, any> } | null | undefined,
  tcgName: string
): Record<string, any> | null {
  const proposed = String(tcgName || "").trim();
  if (!proposed) return null;
  const current = String(rec?.fields["Product Name"] || "").trim();
  if (!current || current === proposed) return null;

  const prior = String(rec?.fields["Former Names"] || "")
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!prior.some((p) => p.toLowerCase() === current.toLowerCase())) prior.push(current);

  return { "Product Name": proposed, "Former Names": prior.join("\n") };
}
