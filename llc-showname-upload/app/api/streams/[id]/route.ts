import { NextResponse } from "next/server";
import { atGet, atList, atUpdate, isRecId, T, atGetOrNull, type AtRecord } from "@/lib/airtable";
import { getMe, ownsStream, canManageStream } from "@/lib/auth";
import { getSettings } from "@/lib/settings";
import { toLine, isHitLine, packingRate, streamPackingCost, packingFeeToStamp } from "@/lib/calc";
import { syncWheelSinglePrices } from "@/lib/streamSingles";
import { whatnotDescription, whatnotTitle } from "@/lib/showSetTitle";
import { streamTitleError } from "@/lib/streamTitle";


// The historical delivery rate is computed from every line and every completed
// stream in the base. That is two whole-table reads, and this route runs on
// every keystroke-ish action on the stream page - adding forty cards to a wheel
// was pulling the entire Stream Products table forty times for a number that
// moves once a week. Cached in the warm instance for a few minutes; a stale
// percentage on a background stat is not a number anybody acts on.
const HIST_TTL = 5 * 60 * 1000;
const histCache: { lines?: { at: number; rows: any[] }; streams?: { at: number; rows: any[] } } = {};

async function histLines(): Promise<any[]> {
  if (histCache.lines && Date.now() - histCache.lines.at < HIST_TTL) return histCache.lines.rows;
  const rows = await atList(T.lines);
  histCache.lines = { at: Date.now(), rows };
  return rows;
}

async function histStreams(): Promise<any[]> {
  if (histCache.streams && Date.now() - histCache.streams.at < HIST_TTL) return histCache.streams.rows;
  const rows = await atList(T.streams, { filterByFormula: "AND({Status} = 'Complete', {Deleted At} = BLANK())" });
  histCache.streams = { at: Date.now(), rows };
  return rows;
}

// The same treatment for the product lookup, which was the one whole-table read
// on this route that the cache above missed.
//
// Three fields are read off it: Category, TCGplayer URL, Image URL. It was
// pulling every column of every product to build three lookup maps. Airtable
// pages at 100 records, so on 1,200 products that is twelve sequential round
// trips, and this route runs on every qty button press on the show page.
//
// A minute is the right window. These three fields change when somebody maps a
// product or edits a category, which is not something that happens mid-show,
// and the cost of being a minute stale is a thumbnail or a category label
// lagging behind an edit made in another tab.
const PRODUCT_TTL = 60 * 1000;
const PRODUCT_FIELDS = ["Category", "TCGplayer URL", "Image URL", "Former Names", "Whatnot Names", "Show Name"];
let productCache: { at: number; rows: any[] } | undefined;

async function productLookupRows(): Promise<any[]> {
  if (productCache && Date.now() - productCache.at < PRODUCT_TTL) return productCache.rows;
  const rows = await atList(T.inventory, { "fields[]": PRODUCT_FIELDS });
  productCache = { at: Date.now(), rows };
  return rows;
}


// Put the card's current binder slot at the front of a show-set line, replacing
// whatever number is already there. Blank slot leaves the line untouched: a
// sealed product has no pocket, and a card waiting to be filed is better shown
// with its old number than with none.
function slotLabel(name: string, slot?: number): string {
  if (!slot) return name;
  const tag = `[${String(slot).padStart(4, "0")}]`;
  return /^\[\d+\]/.test(name) ? name.replace(/^\[\d+\]/, tag) : `${tag} ${name}`;
}

export async function GET(_: Request, { params }: { params: { id: string } }) {
  const me = await getMe();
  if (!me) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  if (!isRecId(params.id)) return NextResponse.json({ error: "bad id" }, { status: 400 });
  // rl-v1. Separate "no such stream" from "could not reach Airtable". This
  // read used to be unguarded, so a 429 threw, the route 500ed, and the editor
  // printed "Stream not found." over a stream that was sitting right there.
  let stream: AtRecord | null;
  try {
    stream = await atGetOrNull(T.streams, params.id);
  } catch {
    return NextResponse.json(
      { error: "Could not reach Airtable just now - too many changes at once. Try again in a few seconds." },
      { status: 503 },
    );
  }
  if (!stream) return NextResponse.json({ error: "no stream with that id" }, { status: 404 });
  if (!ownsStream(me, stream)) return NextResponse.json({ error: "forbidden" }, { status: 403 });

  const isComplete = (stream.fields["Status"] || "Planned") === "Complete";
  const [lineRows, timeRows, settings, allLines, completedStreams, inventoryRows] = await Promise.all([
    atList(T.lines, { filterByFormula: `{Stream Rec Id} = '${params.id}'` }),
    atList(T.time, { filterByFormula: `{Stream Rec Id} = '${params.id}'`, "sort[0][field]": "Start" }),
    getSettings(),
    isComplete ? Promise.resolve([]) : histLines(),
    isComplete ? Promise.resolve([]) : histStreams(),
    productLookupRows(),
  ]);
  const categoryByProduct: Record<string, string> = {};
  const tcgByProduct: Record<string, string> = {};
  const imageByProduct: Record<string, string> = {};
  // Other titles a product answers to: names it used to have, plus Whatnot
  // listing titles somebody mapped to it by hand on an earlier show. The
  // report matcher reads these, which is what makes a mapping stick.
  const aliasesByProduct: Record<string, string[]> = {};
  // show-v1: the name that goes on the WHEEL, which is not the name the app
  // matches on. Product Name is the identity and gets auto-renamed to the
  // canonical TCGplayer name when a product is mapped, which is how titles
  // like "... - Miscellaneous Cards & Products (MCAP)" reached a listing.
  // Blank Show Name means fall back, so nothing needed a backfill.
  const showNameByProduct: Record<string, string> = {};
  for (const inv of inventoryRows) {
    categoryByProduct[inv.id] = inv.fields["Category"]?.name || inv.fields["Category"] || "";
    if (inv.fields["TCGplayer URL"]) tcgByProduct[inv.id] = inv.fields["TCGplayer URL"];
    if (inv.fields["Image URL"]) imageByProduct[inv.id] = inv.fields["Image URL"];
    const alias = [
      ...String(inv.fields["Former Names"] || "").split("\n"),
      ...String(inv.fields["Whatnot Names"] || "").split("\n"),
    ].map((s: string) => s.trim()).filter(Boolean);
    const shown = String(inv.fields["Show Name"] || "").trim();
    if (shown) showNameByProduct[inv.id] = shown;
    if (alias.length) aliasesByProduct[inv.id] = alias;
  }
  // Card art for single-card lines, which keep it on the Singles record rather
  // than on an Inventory product. Without this every card on a wheel came back
  // imageless, which is fine for a text list and useless for the OBS board.
  const imageBySingle: Record<string, string> = {};
  const slotBySingle: Record<string, number> = {};
  // Read off the card rather than off the line text, for the same reason the
  // slot is: the line is written once and the card keeps changing. A card
  // regraded or recorded wrong after it went on a set would otherwise go out
  // under the condition it had the afternoon the set was built.
  const cardBySingle: Record<string, { cond: string; name: string; num: string; set: string }> = {};
  const singleIds = Array.from(
    new Set(lineRows.map((l) => String(l.fields["Single Rec Id"] || "")).filter(Boolean)),
  );
  if (singleIds.length) {
    const or = singleIds.map((sid) => `RECORD_ID() = '${sid}'`).join(", ");
    const singleRows = await atList(T.singles, { filterByFormula: `OR(${or})` }).catch(() => []);
    for (const s of singleRows) {
      const url = String(s.fields["Image URL"] || "").trim();
      if (url) imageBySingle[s.id] = url;
      const slot = Number(s.fields["Slot"]);
      if (Number.isFinite(slot) && slot > 0) slotBySingle[s.id] = slot;
      cardBySingle[s.id] = {
        cond: String(s.fields["Condition"] || "").trim(),
        name: String(s.fields["Card Name"] || "").trim(),
        num: String(s.fields["Card Number"] || "").trim(),
        set: String(s.fields["Set Name"] || "").trim(),
      };
    }
  }

  // An open wheel shows its singles at today's comp, not the price they had
  // when the set was built. A closed show keeps the prices it closed at.
  if (!isComplete && !stream.fields["Items Returned"]) {
    await syncWheelSinglePrices(lineRows, String(stream.fields["Stream Type"] || "Surprise Set")).catch(() => 0);
  }
  const lines = lineRows.map(toLine);

  // historical pool-delivery rate: across completed streams (excluding this one),
  // what % of the hit pool actually went out
  const completedIds = new Set(completedStreams.map((r) => r.id).filter((cid) => cid !== params.id));
  let histPool = 0, histDelivered = 0;
  for (const l of allLines) {
    const sid = l.fields["Stream Rec Id"];
    if (!sid || !completedIds.has(sid)) continue;
    const line = toLine(l);
    if (isHitLine(line, settings)) {
      histPool += line.qty;
      histDelivered += line.qtyHit;
    }
  }
  const histDeliveryRate = histPool > 0 ? histDelivered / histPool : null;

  let managerName = "";
  let packerName = "";
  let streamerName = "";
  let overrideName = "";
  const managerId = stream.fields["Manager Rec Id"];
  // pk-v5: who packed it, now its own field and its own person
  const packerRecId = stream.fields["Packer Rec Id"] || null;
  const overrideId = stream.fields["Override Rec Id"] || null;
  const streamerRecId = stream.fields["Streamer Rec Id"] || null;
  let streamerRow: any = null;
  if (streamerRecId) {
    try { streamerRow = await atGet(T.streamers, streamerRecId); streamerName = streamerRow.fields["Name"] || ""; } catch {}
  }
  if (managerId) {
    try { managerName = (await atGet(T.streamers, managerId)).fields["Name"] || ""; } catch {}
  }
  if (packerRecId) {
    // the packer is very often the manager or the streamer, so reuse a name we
    // already paid a round trip for rather than fetching the same row again
    if (packerRecId === managerId) packerName = managerName;
    else if (packerRecId === streamerRecId) packerName = streamerName;
    else { try { packerName = (await atGet(T.streamers, packerRecId)).fields["Name"] || ""; } catch {} }
  }
  if (overrideId) {
    if (overrideId === managerId) overrideName = managerName;
    else if (overrideId === packerRecId) overrideName = packerName;
    else { try { overrideName = (await atGet(T.streamers, overrideId)).fields["Name"] || ""; } catch {} }
  }

  const timeEntries = timeRows.map((t) => ({
    id: t.id,
    type: t.fields["Type"],
    person: t.fields["Person Name"] || "",
    start: t.fields["Start"] || "",
    end: t.fields["End"] || "",
    hours: t.fields["Hours"] || 0,
    label: t.fields["Entry"] || "",
  }));

  return NextResponse.json({
    canManage: canManageStream(me, stream),
    timeEntries,
    stream: {
      id: stream.id,
      title: stream.fields["Title"],
      date: stream.fields["Stream Date"],
      status: stream.fields["Status"] || "Planned",
      liveStartedAt: stream.fields["Live Started At"] || null,
      afterFees: stream.fields["After Fees"] ?? null,
      promotion: stream.fields["Promotion"] ?? null,
      shippingAdjustments: stream.fields["Shipping Adjustments"] ?? null,
      tips: stream.fields["Tips"] ?? null,
      hours: stream.fields["Hours Streamed"] ?? null,
      packingHours: stream.fields["Packing Hours"] ?? null,
      spotsSold: stream.fields["Spots Sold"] ?? null,
      giveaways: stream.fields["Giveaways Run"] ?? null,
      singlesGiveaways: stream.fields["Singles Giveaways Run"] ?? null,
      itemsReturned: !!stream.fields["Items Returned"],
      // Sent so the page can say what a correction on this show actually
      // costs. Changing what a paid show delivered changes its profit, and the
      // commission on that profit has already left the bank.
      paidOut: !!stream.fields["Paid Out"],
      managerPackingHours: stream.fields["Manager Packing Hours"] ?? null,
      // pk-v3: set means this show pays its packer a flat fee and the hours
      // above are history. The editor reads it to decide which of the two it
      // should even show you.
      packingFee: stream.fields["Packing Fee"] ?? null,
      managerName,
      packerName,
      packerRecId,
      streamerName,
      streamerRecId,
      managerRecId: managerId || null,
      overrideRecId: overrideId,
      overrideName,
      overrideExcluded: !!stream.fields["Override Excluded"],
      notes: stream.fields["Notes"] || "",
      streamType: stream.fields["Stream Type"] || "Surprise Set",
      checklist: (() => {
        try { return stream.fields["Checklist"] ? JSON.parse(stream.fields["Checklist"]) : null; }
        catch { return null; }
      })(),
    },
    lines: lines.map((l, i) => ({
      id: l.id,
      // The bracketed number is rewritten from the card's live slot rather than
      // read from the stored line text. Lines written before the number became
      // the slot still carry a Card No, and a card that gets refiled moves
      // pocket - both would otherwise send the packer to the wrong sleeve
      // forever, since the text is only written once at add time.
      name: slotLabel(
        l.name.replace(/^\d+x\s+/, ""),
        slotBySingle[String(lineRows[i].fields["Single Rec Id"] || "")],
      ),
      qty: l.qty, qtyHit: l.qtyHit,
      market: l.market, isGiveaway: l.isGiveaway, isHit: isHitLine(l, settings),
      isStore: !!lineRows[i].fields["Is Store Purchase"],
      soldPrice: lineRows[i].fields["Sold Price"] || 0,
      orderId: lineRows[i].fields["Whatnot Order Id"] || "",
      productId: lineRows[i].fields["Product"]?.[0] || "",
      aliases: aliasesByProduct[lineRows[i].fields["Product"]?.[0]] || [],
      isGraded: categoryByProduct[lineRows[i].fields["Product"]?.[0]] === "Graded Card",
      // bd-v2. The CARD's grade, for the board's slabs filter. Distinct from
      // isGraded above, which is about a sealed Inventory product filed under
      // the Graded Card category - a different thing that happens to share a
      // word. Blank on a sealed line, which reads as raw everywhere.
      condition: cardBySingle[String(lineRows[i].fields["Single Rec Id"] || "")]?.cond || "",
      tcgUrl: tcgByProduct[lineRows[i].fields["Product"]?.[0]] || "",
      image:
        imageBySingle[String(lineRows[i].fields["Single Rec Id"] || "")] ||
        imageByProduct[lineRows[i].fields["Product"]?.[0]] ||
        "",
      // whether the streamer has pulled this card off the OBS board by hand
      offBoard: !!lineRows[i].fields["Off Board"],
      // Ticked off the return list: this card is not going back in the binder,
      // it is staying out for an upcoming show. Only ever set on singles.
      holdOut: !!lineRows[i].fields["Hold Out"],
      // Set on a single-card line, blank on sealed. The client has been asking
      // for this to decide singles-only behaviour and never receiving it, so
      // every such check has quietly been reading false.
      singleRecId: String(lineRows[i].fields["Single Rec Id"] || ""),
      // Binder pocket, which is the number on the sticker and the number the
      // show set is ordered by. Null on sealed product and on a card not
      // currently filed in a binder.
      slot: slotBySingle[String(lineRows[i].fields["Single Rec Id"] || "")] ?? null,
      // What gets pasted into Whatnot. Deliberately not the same string as
      // `name`, which is the app's own display text and carries the set name
      // for searching. Whatnot flagged a show set for listings without a
      // condition, so this one puts the condition inside the leading bracket,
      // which the sale report proved survives their rewrite intact.
      ...(() => {
        const sid = String(lineRows[i].fields["Single Rec Id"] || "");
        const bare = l.name.replace(/^\d+x\s+/, "");
        const card = cardBySingle[sid];
        if (sid) {
          return {
            // A card deleted since the show has no record left to read, so the
            // line's own text stands: every line the app has written already
            // carries its condition at the front.
            exportTitle: card?.name
              ? whatnotTitle({ slot: slotBySingle[sid], condition: card.cond, name: card.name, cardNumber: card.num })
              : bare,
            exportDescription: whatnotDescription(card?.set),
          };
        }
        // show-v1: display name forward, identity backward. `name` and
        // `aliases` above still carry the real Product Name and Former
        // Names, which is what the Whatnot sale report matches a sale
        // back to, so a nicer title here cannot orphan a sale.
        const shown = showNameByProduct[lineRows[i].fields["Product"]?.[0]] || bare;
        return { exportTitle: whatnotTitle({ name: shown, sealed: true }), exportDescription: whatnotDescription("") };
      })(),
      ...(me.isAdmin ? { buy: l.buy } : {}),
    })),
    config: {
      hitThreshold: settings.hit_threshold,
      breakevenMult: settings.breakeven_mult,
      giveawayCost: settings.giveaway_cost,
      singlesGiveawayCost: settings.singles_giveaway_cost,
      histDeliveryRate,
      // average spin cost = total product cost / total items in the set,
      // then x the multiplier = the break-even spin price. Computed here so
      // the finished number ships without any per-item buy prices.
      ...(() => {
        const sellable = lines.filter((l) => !l.isGiveaway);
        const spots = sellable.reduce((a, l) => a + l.qty, 0);
        const missing = sellable.filter((l) => !(l.buy > 0)).reduce((a, l) => a + l.qty, 0);
        const totalCost = lines.reduce((a, l) => a + l.qty * (l.buy || 0), 0);
        // the true 1.5x-on-cost number only exists when every sellable item
        // carries a real buy cost - a partial cost base understates it badly
        return {
          costBreakEvenPerSpot:
            spots > 0 && missing === 0 && totalCost > 0
              ? Math.round(((totalCost / spots) * settings.breakeven_mult) * 100) / 100
              : null,
          costMissingQty: missing,
        };
      })(),
    },
    pay: {
      // pr-v2: this show's own snapshotted rate, not the current settings value
      packingRate: packingRate({ packingRate: stream.fields["Packing Rate"] }, settings),
      packingCost: streamPackingCost(
        {
          packingHours: stream.fields["Packing Hours"],
          managerPackingHours: stream.fields["Manager Packing Hours"],
          packingRate: stream.fields["Packing Rate"],
          // pk-v3: both of these, or a flat-fee show prices itself by the hour
          // here and disagrees with the payroll page about the same show
          packingFee: stream.fields["Packing Fee"],
          packerId: packerRecId || null,
        },
        settings,
      ),
      hourlyRate: (() => {
        const sid = stream.fields["Streamer Rec Id"];
        if (!sid) return settings.default_hourly_rate;
        try {
          const rate = streamerRow?.fields?.["Hourly Rate"];
          return typeof rate === "number" && rate > 0 ? rate : settings.default_hourly_rate;
        } catch { return settings.default_hourly_rate; }
      })(),
    },
  });
}

export async function PATCH(req: Request, { params }: { params: { id: string } }) {
  const me = await getMe();
  if (!me) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const stream = await atGet(T.streams, params.id);
  if (!ownsStream(me, stream)) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const b = await req.json();
  // pk-v3: needed to stamp the packing fee when a packer is assigned below
  const settings = await getSettings();
  const fields: Record<string, any> = {};
  // rename or move a show - managers only
  if (b.title !== undefined || b.date !== undefined) {
    if (!me.isManager && !me.isAdmin) return NextResponse.json({ error: "only managers can rename or move a stream" }, { status: 403 });
    const oldDate = stream.fields["Stream Date"] || "";
    if (b.date !== undefined) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(b.date))) return NextResponse.json({ error: "date must be YYYY-MM-DD" }, { status: 400 });
      fields["Stream Date"] = b.date;
    }
    if (b.title !== undefined) {
      // st-v1. Rejected rather than clipped at 120 as before: a title cut
      // silently is one nobody notices until it is on screen mid-show.
      const t = String(b.title).trim();
      const err = streamTitleError(t);
      if (err) return NextResponse.json({ error: err }, { status: 400 });
      fields["Title"] = t;
    } else if (b.date !== undefined && String(stream.fields["Title"] || "").startsWith(oldDate)) {
      // the show moved and the title still leads with the old date - keep them in step
      fields["Title"] = String(stream.fields["Title"]).replace(oldDate, b.date);
    }
  }
  if (b.paidOut !== undefined) {
    if (!me.isAdmin) return NextResponse.json({ error: "only admin can mark pay" }, { status: 403 });
    fields["Paid Out"] = !!b.paidOut;
    fields["Paid At"] = b.paidOut ? new Date().toISOString().slice(0, 10) : null;
  }
  if (b.afterFees !== undefined) fields["After Fees"] = b.afterFees;
  if (b.promotion !== undefined) fields["Promotion"] = b.promotion;
  if (b.shippingAdjustments !== undefined) fields["Shipping Adjustments"] = Math.max(0, parseFloat(b.shippingAdjustments) || 0);
  if (b.tips !== undefined) fields["Tips"] = b.tips;
  if (b.spotsSold !== undefined) fields["Spots Sold"] = b.spotsSold;
  if (b.giveaways !== undefined) fields["Giveaways Run"] = Math.max(0, parseInt(b.giveaways) || 0);
  if (b.singlesGiveaways !== undefined) fields["Singles Giveaways Run"] = Math.max(0, parseInt(b.singlesGiveaways) || 0);
  // reassign the show to a different streamer - managers only
  if (b.streamerId !== undefined) {
    if (!me.isManager && !me.isAdmin) return NextResponse.json({ error: "only managers can reassign a stream" }, { status: 403 });
    if (!isRecId(String(b.streamerId))) return NextResponse.json({ error: "bad streamer id" }, { status: 400 });
    try { await atGet(T.streamers, b.streamerId); } catch { return NextResponse.json({ error: "unknown streamer" }, { status: 400 }); }
    fields["Streamer Rec Id"] = b.streamerId;
  }
  // pk-v5: assign the PACKER - managers only. Separate from manager of record
  // below, which is access and carries no pay.
  let stampedFee: number | null = null;
  if (b.packerId !== undefined) {
    if (!me.isManager && !me.isAdmin) return NextResponse.json({ error: "only managers can assign packing" }, { status: 403 });
    if (b.packerId === null || b.packerId === "") {
      fields["Packer Rec Id"] = "";
    } else {
      if (!isRecId(String(b.packerId))) return NextResponse.json({ error: "bad person id" }, { status: 400 });
      try { await atGet(T.streamers, b.packerId); } catch { return NextResponse.json({ error: "unknown person" }, { status: 400 }); }
      fields["Packer Rec Id"] = b.packerId;

      // pk-v4: assigning the packer is what puts a show on the flat fee. The
      // rule itself lives in lib/packingFee so the create path stamps on
      // exactly the same terms - it did not, which is why every show born
      // after the switch quietly stayed hourly.
      const fee = packingFeeToStamp({
        hasPacker: true,
        existingFee: stream.fields["Packing Fee"],
        packingHours: stream.fields["Packing Hours"],
        managerPackingHours: stream.fields["Manager Packing Hours"],
        settingFee: settings.packing_fee,
      });
      if (fee !== null) fields["Packing Fee"] = fee;
      // pk-v6. Hand the stamped fee back so the caller can say so. Assigning a
      // packer is the write that prices the show, once and for good, and until
      // now it happened in silence.
      stampedFee = fee !== null ? fee : (Number(stream.fields["Packing Fee"]) || null);
    }
  }
  // manager of record - admin only, and deliberately pays nothing
  if (b.managerId !== undefined) {
    if (!me.isAdmin) return NextResponse.json({ error: "only admins can change the manager of record" }, { status: 403 });
    if (b.managerId === null || b.managerId === "") {
      fields["Manager Rec Id"] = "";
    } else {
      if (!isRecId(String(b.managerId))) return NextResponse.json({ error: "bad person id" }, { status: 400 });
      try { await atGet(T.streamers, b.managerId); } catch { return NextResponse.json({ error: "unknown person" }, { status: 400 }); }
      fields["Manager Rec Id"] = b.managerId;
    }
  }
  // who earns the override on this show - ADMIN ONLY, separate from packaging above
  if (b.overrideRecId !== undefined) {
    if (!me.isAdmin) return NextResponse.json({ error: "only the admin can assign the override" }, { status: 403 });
    if (b.overrideRecId === null || b.overrideRecId === "") {
      fields["Override Rec Id"] = "";
    } else {
      if (!isRecId(String(b.overrideRecId))) return NextResponse.json({ error: "bad person id" }, { status: 400 });
      try { await atGet(T.streamers, b.overrideRecId); } catch { return NextResponse.json({ error: "unknown person" }, { status: 400 }); }
      fields["Override Rec Id"] = b.overrideRecId;
    }
  }
  // commission override eligibility - admin only, stored inverted so old streams stay eligible
  if (b.overrideEligible !== undefined) {
    if (!me.isAdmin) return NextResponse.json({ error: "only the admin can change override eligibility" }, { status: 403 });
    fields["Override Excluded"] = !b.overrideEligible;
  }
  // hours come from the timeclock (/api/time), not direct edits
  if (b.status === "Complete") {
    if (!me.isManager && !me.isAdmin) return NextResponse.json({ error: "only managers can mark a stream complete" }, { status: 403 });
    const afterFees = b.afterFees !== undefined ? b.afterFees : stream.fields["After Fees"];
    const spots = b.spotsSold !== undefined ? b.spotsSold : stream.fields["Spots Sold"];
    const hours = stream.fields["Hours Streamed"] || 0;
    let returned = !!stream.fields["Items Returned"];
    // A fully-hit board has nothing to send back, so the return step is a
    // formality - run it automatically instead of blocking completion on it.
    if (!returned) {
      const lines = await atList(T.lines, {
        filterByFormula: `{Stream Rec Id} = '${params.id}'`,
      });
      const unhit = lines.reduce(
        // store sales never go back to the shelf, so they do not count as unhit
        (n, l: any) => (l.fields["Is Store Purchase"] ? n : n + Math.max(0, (Number(l.fields["Qty"]) || 0) - (Number(l.fields["Qty Hit"]) || 0))),
        0
      );
      if (unhit === 0) {
        fields["Items Returned"] = true;
        returned = true;
      }
    }
    const missing: string[] = [];
    if (!(afterFees > 0)) missing.push("after fees");
    if (!(spots >= 0) || spots === null || spots === undefined) missing.push("spots sold");
    if (!(hours > 0)) missing.push("hours on the timeclock");
    if (!returned) missing.push("unsold items returned");
    if (missing.length) {
      return NextResponse.json({ error: "cannot mark complete - still needed: " + missing.join(", ") }, { status: 400 });
    }
  }
  if (b.status !== undefined) fields["Status"] = b.status;
  if (b.notes !== undefined) fields["Notes"] = b.notes;
  if (b.checklist !== undefined) fields["Checklist"] = b.checklist === null ? "" : JSON.stringify(b.checklist);
  // reinstate a soft-deleted stream within the grace window (admin only)
  if (b.restoreDeleted === true) {
    if (!me.isAdmin) return NextResponse.json({ error: "forbidden" }, { status: 403 });
    fields["Deleted At"] = null;
  }
  await atUpdate(T.streams, params.id, fields);
  return NextResponse.json({ ok: true, ...(stampedFee !== null ? { packingFeeStamped: stampedFee } : {}) });
}

// Soft delete: the stream disappears from every list and pay calculation
// immediately, but sits in a 72 hour grace period where an admin can
// reinstate it from the All Streams page before it is purged for good.
export async function DELETE(_: Request, { params }: { params: { id: string } }) {
  const me = await getMe();
  if (!me?.isAdmin) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  if (!isRecId(params.id)) return NextResponse.json({ error: "bad id" }, { status: 400 });
  await atUpdate(T.streams, params.id, { "Deleted At": new Date().toISOString() });
  return NextResponse.json({ ok: true });
}
