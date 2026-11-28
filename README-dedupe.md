# dup-v1: stop the inventory growing duplicate products

## What is in this zip

    lib/productNames.ts                        <- REPLACE the existing file
    lib/__tests__/productNames.dedupe.test.ts  <- NEW file

Nothing else changes. The public API of `productNames.ts` is unchanged, so every
existing caller keeps compiling and behaving: `productAliases`, `indexByName`,
`NameMatch`, `MIN_FUZZY_LEN`, `matchProduct`, `matchedProduct`, `renameFields`
all keep their signatures.

## What it fixes

The matcher compared names with `trim().toLowerCase()` and nothing else. That is
why 56 duplicate records existed. All four of these read as two different
products, so the second one got created at $0 market:

    Sword & Shield Booster Pack        vs  Sword and Shield Booster Pack
    Chaos Rising 3-Pack Blister [...]  vs  Chaos Rising 3 Pack Blister [...]
    Pokemon TCG: Trainer's Toolkit     vs  Pokemon tcg: Trainer's Toolkit
    Slashing Legends Tin [Zacian ex]   vs  the same + " - Miscellaneous Cards & Products (MCAP)"

`normalizeName()` folds case, `&` vs `and`, all punctuation, and the mapper's
trailing set tag. It deliberately does NOT fold anything that separates real
products: Box stays different from Pack, Series 2 from Series 3, [Drifblim] from
[Drifloon], (JPN) from (KRN). There are tests for each of those, because a
normaliser that eats them merges real products, which is worse than a duplicate.

## What is new

- `normalizeName(s)` / `looseKey(s)` - the two keys, exported for reuse.
- `productAliases()` now also returns **Whatnot Names**, so a listing title you
  already mapped by hand is a name the product answers to.
- `NameMatch` gains `{ kind: "none"; near?: AtRecord[] }`. A miss that shares all
  the same words in a different order now carries the near-twins. This is
  additive: existing `kind === "none"` checks are unaffected.
- `wouldDuplicate(name, inventory)` - **the guard**. Returns the records a name
  would duplicate, empty when the name is genuinely new.
- `findDuplicateGroups(records)` - powers an admin "find duplicates" view using
  the same rule the guard uses.

## Install

1. Unzip over the repo root, overwriting `lib/productNames.ts`.
2. `npm test` - the new file runs under the existing node:test setup.
3. `npx tsc --noEmit` - expect only the two pre-existing errors
   (`lib/__tests__/streamSingles.ts`, and the trailing "Property 'fields' is
   missing in type '{}'"). Anything else is from this change.
4. Upload through the GitHub web upload page as usual and let Vercel deploy.

## The one wiring change you still want

This patch makes the matcher correct. It does not by itself stop a caller that
ignores the answer. Anywhere the app creates an Inventory product from a typed
or pasted name, put the guard in front of it:

```ts
import { wouldDuplicate } from "@/lib/productNames";

const clash = wouldDuplicate(name, inventory);
if (clash.length > 0) {
  // do NOT create. Return the candidates and make the user pick one.
  return NextResponse.json({ error: "duplicate", candidates: clash.map(r => ({
    id: r.id, name: r.fields["Product Name"], onHand: r.fields["Qty On Hand"] ?? 0,
  })) }, { status: 409 });
}
```

The create-on-miss paths to cover:

    app/api/inventory/quick/route.ts
    app/api/import/collectr/route.ts
    lib/importPortfolio.ts
    lib/quickSet.ts            (show-set paste)

Doing the show-set paste one first buys the most, because that is where sets get
built and where a $0 phantom does the most damage to show P&L.

---

# show-v1: a display name for the wheel

## Why

`Product Name` is the identity. Matching runs on it, and `renameFields` rewrites
it to the canonical TCGplayer name the moment a product is mapped. That is why a
wheel listing reads:

    Slashing Legends Tin [Zacian ex] - Miscellaneous Cards & Products (MCAP)

Correct for matching, wrong for a customer. `Show Name` separates the two.

## The Airtable field is already created

**Inventory -> "Show Name"**, single line text, field id `fldb1BH1gr2vOTDRc`.
Blank means use `Product Name`, so nothing needs backfilling and nothing changes
until you start filling it in.

## Code change (two edits, both in `app/api/streams/[id]/route.ts`)

`lib/productNames.ts` in this zip already exports the helper:

```ts
export function showName(r): string   // Show Name, falling back to Product Name
```

**Edit 1 - load the field.** Find `PRODUCT_FIELDS` near the top of the route and
add `"Show Name"` to the array. Without this the field is never fetched and the
helper always falls back.

**Edit 2 - use it for the sealed title.** Find this line:

```ts
return { exportTitle: whatnotTitle({ name: bare, sealed: true }), exportDescription: whatnotDescription("") };
```

and make the name come from the product record rather than the line text:

```ts
return {
  exportTitle: whatnotTitle({ name: showName(prod) || bare, sealed: true }),
  exportDescription: whatnotDescription(""),
};
```

where `prod` is the looked-up Inventory record already in scope in that branch.
Import it at the top: `import { showName } from "@/lib/productNames";`

## Why this is safe for sale-report matching

`exportTitle` is also what `lib/whatnotCsv.ts` matches sale rows against, so
changing it sounds risky. It is not, because that matcher already tries three
sources in order:

```ts
const sources = [(l) => l.exportTitle, (l) => l.name, (l) => l.aliases];
```

`name` still carries the Product Name and `aliases` still carries Former Names,
so a sale that comes back under the old title still finds its line. Do not
change those two to Show Name. Display name forward, identity backward.

## What to do with it

Fill it in only where the canonical name is ugly. Leave it blank everywhere
else. Candidates in your base right now are the records carrying the mapper's
"- Miscellaneous Cards & Products (MCAP)" and "- ME: / - SV:" set tags.
