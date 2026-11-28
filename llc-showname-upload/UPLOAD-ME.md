# Upload this into PEOMazing/landlockedcardsapp

## One file

    app/api/streams/[id]/route.ts      <- REPLACE

That is the only file left. `lib/productNames.ts` on main is already the patched
dup-v1 + show-v1 version, so it does not need uploading again.

## What changed in it (4 small edits, show-v1)

1. `PRODUCT_FIELDS` now fetches `"Show Name"`. Without this the field is never
   read and nothing happens.
2. A new `showNameByProduct` map, declared next to `aliasesByProduct`.
3. It gets populated in the same loop that fills the other per-product maps.
4. The sealed `exportTitle` uses `showNameByProduct[...] || bare`.

Nothing else in the file is touched.

## What deliberately did NOT change

`name` and `aliases` on each line still carry the real Product Name and Former
Names. Those are what `lib/whatnotCsv.ts` matches a Whatnot sale row back to, so
a sale that comes in under the old title still finds its line. Display name
forward, identity backward.

## After upload

1. Let Vercel deploy.
2. Put a short name in **Show Name** on one Inventory product (the field already
   exists, id `fldb1BH1gr2vOTDRc`).
3. Open a stream that has that product on it and hit Copy show set. The short
   name should be in the title.
4. Upload a Whatnot sale report against an older show and confirm hits still
   mark correctly. That is the check that proves the split is safe.

Leave Show Name blank everywhere else. Blank means use Product Name, so the rest
of the catalogue is unaffected.
