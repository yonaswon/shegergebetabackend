// Stock operations shared by the ledger: special-material conversions,
// dispatched/received transfers, multi-line station requests and station boards.
const fifo = require("./fifo");
const inventory = require("./inventory");
const stations = require("./stations");
const productRules = require("./product-rules");
const categoryVisibility = require("./category-visibility");
const stationAudit = require("./station-audit");

const TRANSIT_ACCOUNT = 1089;

function text(value) {
  return String(value ?? "").trim();
}

function checkEntryUnit(material,input) {
  const pack=input.pack && (material.packs||[]).find(p=>p.id===+input.pack);
  const unit=input.pack ? pack?.label : input.unit || material.unit;
  if((input.entryUnit && input.entryUnit!==unit) ||
     (material.entryUnits?.length && !material.entryUnits.includes(unit)))
    throw Error("Choose an allowed entry unit for "+material.name);
}

function materialDef(s, id) {
  return (
    (s.materials || []).find((m) => m.materialId === +id) ||
    (s.stock || []).find((m) => m.materialId === +id) ||
    null
  );
}

// The single inventory store a role transfers out of. Admin is unrestricted.
function stationForRole(s, role) {
  return stations.stationForRole(s, role);
}

function roleStore(s, role) {
  if (!role || role === "Admin") return null;
  if (role === "Butcher cashier") return "Butcher";
  if (role === "Stock" || role === "F&B") return "Store";
  const station = stations.stationForRole(s, role);
  if (station) return station;
  return null;
}

function parseSpecialItems(s, input, selfMaterialId) {
  if (!Array.isArray(input)) throw Error("Choose special material items");
  if (input.length > 100) throw Error("Too many special material items");
  const out = [];
  const seen = new Set();
  for (const row of input) {
    const id = +(row && (row.materialId ?? row.id));
    const target = materialDef(s, id);
    if (!target) throw Error("Special material item is unavailable");
    if (selfMaterialId != null && id === +selfMaterialId)
      throw Error("A material cannot convert to itself");
    if (seen.has(id)) throw Error("Combine repeated special material items");
    seen.add(id);
    let rate =
      row.rate !== undefined && row.rate !== null && row.rate !== ""
        ? Number(row.rate)
        : row.qty !== undefined && row.qty !== null && row.qty !== ""
          ? Number(row.qty) * 1000
          : 1000;
    if (
      !Number.isFinite(rate) ||
      rate < 1 ||
      rate > 100000 ||
      Math.abs(rate - Math.round(rate)) > 1e-6
    )
      throw Error("Check the special conversion rate");
    out.push({ materialId: id, rate: Math.round(rate) });
  }
  return out;
}

// A special material converts forward into its listed items and those items
// convert back to the special material.
function conversion(s, sourceMaterialId, asMaterialId) {
  const source = materialDef(s, sourceMaterialId);
  const target = materialDef(s, asMaterialId);
  if (!source || !target || source.materialId === target.materialId) return null;
  const direct = (source.specialItems || []).find(
    (x) => x.materialId === target.materialId,
  );
  if (source.special && direct)
    return { sourceDef: source, destDef: target, rate: direct.rate || 1000, forward: true };
  if (target.special) {
    const back = (target.specialItems || []).find(
      (x) => x.materialId === source.materialId,
    );
    if (back)
      return { sourceDef: source, destDef: target, rate: back.rate || 1000, forward: false };
  }
  return null;
}

function convertedQty(qty, conv) {
  if (!conv) return qty;
  const raw = conv.forward
    ? (qty * conv.rate) / 1000
    : (qty * 1000) / conv.rate;
  const out = Math.round(raw);
  if (!Number.isSafeInteger(out) || out <= 0 || Math.abs(raw - out) > 1e-6)
    throw Error("This quantity cannot be converted exactly");
  return out;
}

// A material is convertible when it is special itself or is listed as one of
// another special material's selectable items (so it can convert back).
function convertibleMaterial(s, materialId) {
  const defs = s.materials || [];
  const self =
    defs.find((m) => m.materialId === +materialId) ||
    (s.stock || []).find((m) => m.materialId === +materialId);
  if (!self) return false;
  if (self.special || (self.specialItems || []).length) return true;
  return defs.some(
    (m) => m.special && (m.specialItems || []).some((x) => x.materialId === +materialId),
  );
}

function ticketRecipe(s, ticket) {
  const products = s.products || [];
  let product =
    ticket.product != null
      ? products.find((p) => p.id === +ticket.product)
      : null;
  if (!product)
    product =
      products.find(
        (p) => p.name === ticket.name && p.station === ticket.station,
      ) || products.find((p) => p.name === ticket.name);
  if (!product || !Array.isArray(product.recipe) || !product.recipe.length)
    return [];
  const n = Number(ticket.n) || 1;
  return product.recipe.map(([stockId, q]) => {
    const line =
      (s.stock || []).find((i) => i.id === +stockId) ||
      (s.materials || []).find((i) => i.materialId === +stockId);
    return {
      name: line?.name || "Ingredient",
      unit: line?.unit || "",
      store: line?.store || "",
      per: +q,
      qty: Math.round(q * n),
    };
  });
}

function materialCatalog(s, target = null) {
  const map = new Map();
  for (const m of s.materials || [])
    if (m && m.materialId != null) map.set(m.materialId, m);
  // Cashier replicas omit the full material list but keep convertible special
  // material definitions and their targets here.
  for (const m of s.specialMaterials || [])
    if (m && m.materialId != null && !map.has(m.materialId)) map.set(m.materialId, m);
  for (const line of s.stock || [])
    if (line && line.materialId != null && !map.has(line.materialId))
      map.set(line.materialId, line);
  return [...map.values()].filter(m=>!m.retired && categoryVisibility.materialAllowed(s,target,m))
    .map((m) => ({
      materialId: m.materialId,
      name: m.name,
      unit: m.unit,
      materialCategory: m.materialCategory ?? null,
      special: m.special === true,
      specialItems: (m.specialItems || []).map((x) => ({
        materialId: x.materialId,
        rate: x.rate || 1000,
      })),
      packs: (m.packs || []).map((p) => ({ ...p })),
      defaultPack: m.defaultPack ?? null,
      displayUnit: m.displayUnit, entryUnits: m.entryUnits,
      packTree: m.packTree ?? null,
      allowDecimal: m.allowDecimal !== false,
      aliases: [...(m.aliases || [])],
    }))
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

function stationBoard(s, u, day, stationId) {
  const station = stations.get(s, stationId) || { id: stationId, name: stationId };
  const kind =
    stationId === "Bar"
      ? "bar"
      : stationId === "Kitchen"
        ? "kitchen"
        : stationId === "Butcher"
          ? "butcher"
          : station.builtin === false || !["Bar", "Kitchen"].includes(stationId)
            ? "custom"
            : "restricted";
  const restricted = kind !== "kitchen";
  const audit = stationAudit.validClosing(s, stationId, day);
  const afterAudit = (m) => {
    if (!audit || !audit.businessDay) return false;
    if (m.date > audit.businessDay) return true;
    if (m.date < audit.businessDay) return false;
    if (audit.lastMove) return (m.id || 0) > audit.lastMove;
    if (audit.time && m.time) return String(m.time) > String(audit.time);
    return false;
  };
  const transferIn = (m) =>
    m.qty > 0 &&
    m.type === "Transfer in" &&
    !/Transfer (cancelled|returned)/i.test(String(m.reason || ""));
  const transferOut = (m) => m.qty < 0 && m.type === "Transfer out";
  const isTransfer = (m) => transferIn(m) || transferOut(m);
  const withinDay = (m) => !day || !m.date || m.date <= day;
  const mapMove = (m) => ({
    id: m.id,
    date: m.date || "",
    time: m.time || "",
    type: m.type || "",
    qty: m.qty || 0,
    before: m.before,
    after: m.after,
    source: m.source || "",
    destination: m.destination || "",
    other: m.qty > 0 ? m.source || m.destination || "" : m.destination || m.source || "",
    reason: m.reason || "",
    reference: m.reference || "",
    actor: m.actor || "",
  });
  const usageTypes = new Set(["Sale", "Staff food"]);
  const rows = (s.stock || [])
    .filter((i) => {
      if (i.store !== stationId) return false;
      const def = (s.materials || []).find((m) => m.materialId === i.materialId) || null;
      return categoryVisibility.materialAllowed(s, stationId, {
        materialCategory: i.materialCategory ?? def?.materialCategory ?? null,
      });
    })
    .map((i) => {
      const def =
        (s.materials || []).find((m) => m.materialId === i.materialId) || null;
      const allMoves = (s.moves || []).filter((m) => m.stockId === i.id && withinDay(m));
      const sinceMoves = audit ? allMoves.filter((m) => afterAudit(m)) : [];
      const todayMoves = allMoves.filter((m) => !day || m.date === day);
      const transfers = sinceMoves.filter(isTransfer);
      const transfersToday = todayMoves.filter(isTransfer);
      const auditCount =
        audit &&
        audit.balances &&
        Object.prototype.hasOwnProperty.call(audit.balances, i.id)
          ? audit.balances[i.id]
          : null;
      const base = {
        stockId: i.id,
        materialId: i.materialId,
        name: i.name,
        unit: i.unit,
        allowDecimal: i.allowDecimal !== false,
        materialCategory: i.materialCategory ?? def?.materialCategory ?? null,
        special: (i.special ?? def?.special) === true,
        auditCount,
        purchasesIn: (audit?sinceMoves:todayMoves).filter(m=>m.qty>0 && /^Purchase/i.test(m.type||m.reason)).reduce((n,m)=>n+m.qty,0),
        lastClosingDate: audit ? audit.businessDay || "" : "",
        transfersIn: transfers
          .filter(transferIn)
          .reduce((n, m) => n + m.qty, 0),
        transfersOut: transfers
          .filter(transferOut)
          .reduce((n, m) => n - m.qty, 0),
        todayTransfersIn: transfersToday
          .filter(transferIn)
          .reduce((n, m) => n + m.qty, 0),
        todayTransfersOut: transfersToday
          .filter(transferOut)
          .reduce((n, m) => n - m.qty, 0),
      };
      if (restricted) {
        base.moves = transfers
          .filter(transferIn)
          .slice()
          .sort(
            (a, b) =>
              String(b.time || b.date || "").localeCompare(String(a.time || a.date || "")) ||
              (b.id || 0) - (a.id || 0),
          )
          .map(mapMove);
        return base;
      }
      const usage = todayMoves
        .filter((m) => m.qty < 0 && usageTypes.has(m.type))
        .reduce((n, m) => n - m.qty, 0);
      const wasteMoves = allMoves.filter((m) => m.type === "Waste");
      const countMoves = allMoves.filter((m) => m.type === "Count adjustment");
      const refundMoves = allMoves.filter((m) => m.type === "Customer return");
      const remaining =
        auditCount != null
          ? auditCount + sinceMoves.reduce((n, m) => n + (m.qty || 0), 0)
          : i.q;
      return {
        ...base,
        q: i.q,
        qty: i.q,
        lastClosingQty: auditCount,
        lastClosing: auditCount,
        usage,
        usageToday: usage,
        todayUsage: usage,
        sold: usage,
        remaining,
        waste: wasteMoves
          .filter((m) => !day || m.date === day)
          .reduce((n, m) => n - (m.qty || 0), 0),
        wasteToday: wasteMoves
          .filter((m) => !day || m.date === day)
          .reduce((n, m) => n - (m.qty || 0), 0),
        wasteTotal: wasteMoves.reduce((n, m) => n - (m.qty || 0), 0),
        wasteHistory: wasteMoves
          .slice()
          .sort((a, b) => String(b.time || b.date || "").localeCompare(String(a.time || a.date || "")) || (b.id || 0) - (a.id || 0))
          .map(mapMove),
        countHistory: countMoves
          .slice()
          .sort((a, b) => String(b.time || b.date || "").localeCompare(String(a.time || a.date || "")) || (b.id || 0) - (a.id || 0))
          .map(mapMove),
        refundHistory: refundMoves
          .slice()
          .sort((a, b) => String(b.time || b.date || "").localeCompare(String(a.time || a.date || "")) || (b.id || 0) - (a.id || 0))
          .map(mapMove),
        transfers: transfers
          .slice()
          .sort((a, b) => String(b.time || b.date || "").localeCompare(String(a.time || a.date || "")) || (b.id || 0) - (a.id || 0))
          .map(mapMove),
        history: allMoves
          .slice()
          .sort(
            (a, b) =>
              String(b.time || b.date || "").localeCompare(String(a.time || a.date || "")) ||
              (b.id || 0) - (a.id || 0),
          )
          .map(mapMove),
        moves: allMoves
          .slice()
          .sort(
            (a, b) =>
              String(b.time || b.date || "").localeCompare(String(a.time || a.date || "")) ||
              (b.id || 0) - (a.id || 0),
          )
          .map(mapMove),
      };
    })
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
  const pending = (s.stockTransfers || []).filter((t) =>
    ["In transit", "Awaiting approval"].includes(t.state),
  ).map(t=>({...t,lines:(t.lines||[]).map(({sourceLayers,...line})=>line)}));
  return {
    station: stationId,
    name: station.name || stationId,
    role: u.role,
    date: day,
    kind,
    restricted,
    hasLiveStock: !restricted,
    bar: stationId === "Bar",
    audit: audit
      ? {
          businessDay: audit.businessDay || "",
          time: audit.time || "",
          actor: audit.actor || "",
          lastMove: audit.lastMove || 0,
        }
      : null,
    rows,
    incoming: pending.filter((t) => t.to === stationId),
    outgoing: pending.filter((t) => t.from === stationId),
  };
}

function stockMove(ctx, line, qty, type, reason, reference, other) {
  const { s, c, add } = ctx;
  const before = line.q;
  line.q += qty;
  add(s.moves, {
    stockId: line.id,
    type,
    time: new Date().toISOString(),
    transaction: c.key,
    reference: reference ?? c.ref ?? c.id ?? c.key,
    source: qty < 0 ? line.store : other,
    destination: qty > 0 ? line.store : other,
    before,
    after: line.q,
    item: line.name,
    store: line.store,
    unit: line.unit,
    qty,
    reason,
    actor: ctx.user || "",
  });
}

function ensureTransit(ctx) {
  const { s } = ctx;
  if (!s.accounts[TRANSIT_ACCOUNT]) s.accounts[TRANSIT_ACCOUNT] = "Stock in transit";
}

function applyTransfer(ctx) {
  const {
    s,
    c,
    d,
    user,
    u,
    admin,
    check,
    find,
    add,
    journal,
    stockAccount,
    baseQty,
    writable,
    rights,
  } = ctx;
  const transfers = (s.stockTransfers ||= []);
  const rightsMap = rights || {};
  const stationId = stations.stationForRole(s, u.role);
  const own = roleStore(s, u.role);
  const canConfirmDestination = (store) =>
    !!(
      admin ||
      (stationId && stationId === store) ||
      (own && own === store) ||
      (!stationId && !own && rightsMap[store] === "write")
    );

  const applyReplenishment = (b, q, input, key) => {
    const wastage = require("./wastage");
    const counted = +input.remaining === 0 ? 0 : ctx.qtyFor(b, input.remaining);
    const wasteQty = +input.wastage === 0 ? 0 : ctx.qtyFor(b, input.wastage);
    check(counted >= 0 && wasteQty >= 0, "Check remaining and wastage");
    const record = wastage.buildRecord(s, b, {
      counted,
      wastage: wasteQty,
      actor: user,
      date: d,
      transferQty: q,
    });
    if (wasteQty) {
      stockMove(ctx, b, -wasteQty, "Waste", "Replenishment wastage", key);
      const consumed = fifo.consume(s, b, wasteQty);
      if (consumed.value)
        journal("Wastage · " + b.name + " · " + b.store, [
          [stockAccount(b.store, s), -consumed.value],
          [5010, consumed.value],
        ]);
    }
    const delta = counted - b.q;
    if (delta) {
      stockMove(ctx, b, delta, "Count adjustment", "Replenishment count", key);
      if (delta > 0)
        fifo.receive(
          s,
          b,
          delta,
          Math.round((delta * (b.cost || b.buyingPrice || 0)) / 1000),
          "count",
          d,
        );
      else fifo.consume(s, b, -delta);
    }
    s.wastageRecords ||= [];
    add(s.wastageRecords, record);
  };

  if (["receive", "cancel", "reject"].includes(c.op)) {
    const t = find(transfers, c.id);
    const awaiting = t.state === "Awaiting approval";
    check(t.state === "In transit" || awaiting, "Transfer is not awaiting receipt");
    const linkedRequest = () => {
      if (!t.requestId) return null;
      return (s.requests || []).find((r) => r.id === t.requestId) || null;
    };
    if (c.op === "receive") {
      check(
        canConfirmDestination(t.to),
        "Permission denied for inventory " + t.to,
      );
      if (awaiting) {
        let value = 0;
        for (const line of t.lines || []) {
          const sourceDef = materialDef(s, line.sourceMaterialId ?? line.materialId) || {};
          const destDef = materialDef(s, line.materialId) || {
            materialId: line.materialId,
            name: line.name,
            unit: line.unit,
            allowDecimal: line.allowDecimal !== false,
          };
          const src =
            (line.sourceStockId &&
              (s.stock || []).find(
                (x) => x.id === line.sourceStockId && x.store === t.from,
              )) ||
            (s.stock || []).find(
              (x) =>
                x.store === t.from &&
                (line.sourceMaterialId != null
                  ? x.materialId === line.sourceMaterialId
                  : x.name === line.sourceName && x.unit === line.sourceUnit),
            );
          check(
            src,
            "Source stock not found for " +
              (line.sourceName || sourceDef.name || "material") +
              " at " +
              t.from,
          );
          check(src.q >= line.sourceQty, "Insufficient " + src.name + " at " + t.from);
          let dest = (s.stock || []).find(
            (x) =>
              x.store === t.to &&
              (line.materialId != null
                ? x.materialId === line.materialId
                : x.name === line.name && x.unit === line.unit),
          );
          const hasReplenishment =
            dest &&
            dest.q !== 0 &&
            t.from === "Store" &&
            t.to !== "Store" &&
            inventory.locationsOf(s).includes(t.to) &&
            t.remaining !== undefined &&
            t.remaining !== "" &&
            t.wastage !== undefined &&
            t.wastage !== "";
          if (hasReplenishment)
            applyReplenishment(
              dest,
              line.qty,
              { remaining: t.remaining, wastage: t.wastage },
              "ST-" + t.id,
            );
          if (!dest) dest = productRules.at(s, destDef, t.to);
          check(
            dest.allowDecimal !== false || line.qty % 1000 === 0,
            "Enter a whole number for " + dest.name,
          );
          const taken = fifo.consume(s, src, line.sourceQty);
          fifo.receiveLayers(s, dest, line.qty, taken.value, "Transfer from " + t.from, d,taken.layers);
          value += taken.value || 0;
          stockMove(
            ctx,
            src,
            -line.sourceQty,
            "Transfer out",
            "To " +
              t.to +
              (line.sourceName && line.sourceName !== line.name ? " as " + line.name : ""),
            "ST-" + t.id,
            t.to,
          );
          stockMove(
            ctx,
            dest,
            line.qty,
            "Transfer in",
            "From " + t.from,
            "ST-" + t.id,
            t.from,
          );
        }
        if (value && stockAccount(t.from, s) !== stockAccount(t.to, s))
          journal("Stock transfer · " + t.from + " → " + t.to, [
            [stockAccount(t.to, s), value],
            [stockAccount(t.from, s), -value],
          ]);
        Object.assign(t, {
          state: "Received",
          receivedBy: user,
          receivedAt: new Date().toISOString(),
          receivedDate: d,
        });
        const req = linkedRequest();
        if (req)
          Object.assign(req, {
            state: "Approved",
            reviewedBy: user,
            reviewedAt: new Date().toISOString(),
            confirmedBy: user,
            confirmedAt: new Date().toISOString(),
          });
        return "Received transfer · " + t.from + " → " + t.to;
      }
      let value = 0;
      for (const line of t.lines || []) {
        const def = materialDef(s, line.materialId);
        check(def, "Transfer material is unavailable");
        const dest = productRules.at(s, def, t.to);
        check(
          dest.allowDecimal !== false || line.qty % 1000 === 0,
          "Enter a whole number for " + dest.name,
        );
        stockMove(
          ctx,
          dest,
          line.qty,
          "Transfer in",
          "Transfer from " + t.from,
          "ST-" + t.id,
          t.from,
        );
        fifo.receiveLayers(s, dest, line.qty, line.value || 0, "Transfer from " + t.from, d,line.sourceLayers);
        value += line.value || 0;
      }
      if (value) {
        ensureTransit(ctx);
        journal("Stock transfer received · " + t.from + " → " + t.to, [
          [stockAccount(t.to, s), value],
          [TRANSIT_ACCOUNT, -value],
        ]);
      }
      Object.assign(t, {
        state: "Received",
        receivedBy: user,
        receivedAt: new Date().toISOString(),
        receivedDate: d,
      });
      return "Received transfer · " + t.from + " → " + t.to;
    }
    const allowed =
      admin ||
      (c.op === "cancel"
        ? t.actor === user || rightsMap[t.from] === "write" || own === t.from
        : canConfirmDestination(t.to));
    check(allowed, "Permission denied");
    if (awaiting) {
      Object.assign(t, {
        state: c.op === "cancel" ? "Cancelled" : "Rejected",
        closedBy: user,
        closedAt: new Date().toISOString(),
        reason: text(c.reason).slice(0, 160),
      });
      const req = linkedRequest();
      if (req && ["Requested", "Awaiting approval"].includes(req.state))
        Object.assign(req, {
          state: c.op === "cancel" ? "Cancelled" : "Rejected",
          reviewedBy: user,
          reviewedAt: new Date().toISOString(),
          reviewDate: d,
          response:
            text(c.reason).slice(0, 160) ||
            (c.op === "cancel" ? "Transfer cancelled" : "Rejected"),
        });
      return (
        "Transfer " +
        (c.op === "cancel" ? "cancelled" : "rejected") +
        " · " +
        t.from +
        " ← " +
        t.to
      );
    }
    let value = 0;
    for (const line of t.lines || []) {
      const def = materialDef(s, line.sourceMaterialId);
      check(def, "Transfer material is unavailable");
      const source =
        (line.sourceStockId &&
          (s.stock || []).find(
            (x) => x.id === line.sourceStockId && x.store === t.from,
          )) ||
        productRules.at(s, def, t.from);
      const verb = c.op === "cancel" ? "cancelled" : "returned";
      stockMove(
        ctx,
        source,
        line.sourceQty,
        "Transfer in",
        "Transfer " + verb + " · " + t.to + " → " + t.from,
        "ST-" + t.id,
        t.to,
      );
      fifo.receiveLayers(s, source, line.sourceQty, line.value || 0, "Transfer " + verb, d,line.sourceLayers);
      value += line.value || 0;
    }
    if (value) {
      ensureTransit(ctx);
      journal("Stock transfer " + (c.op === "cancel" ? "cancelled" : "returned") + " · " + t.from + " ← " + t.to, [
        [stockAccount(t.from, s), value],
        [TRANSIT_ACCOUNT, -value],
      ]);
    }
    Object.assign(t, {
      state: c.op === "cancel" ? "Cancelled" : "Rejected",
      closedBy: user,
      closedAt: new Date().toISOString(),
      reason: text(c.reason).slice(0, 160),
    });
    return (
      "Transfer " + (c.op === "cancel" ? "cancelled" : "returned") + " · " + t.from + " ← " + t.to
    );
  }

  const a = find(s.stock, c.from);
  // Stock and F&B oversee the main store, but may also convert special
  // materials (or their listed items back) wherever they are stocked.
  const crossConvert =
    !admin &&
    (u.role === "Stock" || u.role === "F&B") &&
    a.store !== own &&
    convertibleMaterial(s, a.materialId);
  if (!admin && own && a.store !== own && !crossConvert)
    throw Error(
      "Transfer stock only from " + (own === "Store" ? "Main Store" : own) + " inventory",
    );
  if (
    !(
      admin ||
      rightsMap[a.store] === "write" ||
      crossConvert ||
      ((!rightsMap[a.store] || rightsMap[a.store] === "none") && own === a.store)
    )
  )
    throw Error("Permission denied for inventory " + a.store);
  const destStore = c.toStore
    ? text(c.toStore)
    : c.to
      ? find(s.stock, c.to).store
      : "";
  check(
    destStore && inventory.locationsOf(s).includes(destStore),
    "Choose a valid inventory location",
  );
  check(a.store !== destStore, "Choose another location for this material");
  let conv = null;
  if (
    c.asMaterialId !== undefined &&
    c.asMaterialId !== null &&
    c.asMaterialId !== ""
  ) {
    conv = conversion(s, a.materialId, c.asMaterialId);
    check(conv, "This material cannot be converted that way");
  }
  const sourceDef = materialDef(s, a.materialId) || a;
  const destDef = conv ? conv.destDef : sourceDef;
  checkEntryUnit(sourceDef,{pack:c.pack,entryUnit:c.entryUnit});
  const { q } = baseQty(a, { qty: c.qty, pack: c.pack });
  check(q <= a.q, "Insufficient " + a.name + " at " + a.store);
  const outQ = convertedQty(q, conv);
  const dispatch =
    c.dispatch === true || c.dispatch === "on" || c.dispatch === "true";
  check(u.role !== "Bar", "Bar only requests stock");
  if (!admin) {
    const senderTarget = categoryVisibility.targetForRole(s, u.role);
    check(
      !senderTarget || categoryVisibility.materialAllowed(s, senderTarget, sourceDef),
      "This material category is hidden for your stock",
    );
    check(
      categoryVisibility.materialAllowed(s, destStore, destDef),
      "This material category is hidden for " + destStore,
    );
  }
  const awaitingApproval = !admin && a.store !== destStore;
  let b = null;
  if (!dispatch && !awaitingApproval) {
    if (c.to && !conv) {
      b = find(s.stock, c.to);
      check(b.store === destStore, "Destination location changed");
      writable(b.store);
      check(
        b.name === a.name && b.unit === a.unit,
        "Choose matching item and unit at another location",
      );
      check(a.store !== b.store, "Choose another location for this material");
    } else {
      writable(destStore);
      b = (s.stock || []).find((x) =>
        conv
          ? x.store === destStore && x.materialId === destDef.materialId
          : x.store === destStore && x.name === a.name && x.unit === a.unit,
      );
      if (b) {
        check(
          b.unit === destDef.unit && b.name === destDef.name,
          "Choose matching item and unit at another location",
        );
      } else b = productRules.at(s, destDef, destStore);
    }
    check(
      b.allowDecimal !== false || outQ % 1000 === 0,
      "Enter a whole number for " + b.name,
    );
  }
  const link = c.id ? find(s.requests, c.id) : null;
  if (link) {
    check(link.state === "Requested", "Request is already decided");
    if (!awaitingApproval)
      check(link.item == null || (b && link.item === b.id), "Request item changed");
  }
  if (
    !dispatch &&
    !awaitingApproval &&
    !conv &&
    a.store === "Store" &&
    stations.isPreparationInventory(s, b.store) &&
    b.q !== 0
  ) {
    check(
      c.remaining !== undefined &&
        c.remaining !== "" &&
        c.wastage !== undefined &&
        c.wastage !== "",
      "Record currently available and wastage before replenishing",
    );
    applyReplenishment(b, q, c, c.key);
  }

  if (awaitingApproval) {
    const existing = (s.stock || []).find((x) =>
      conv
        ? x.store === destStore && x.materialId === destDef.materialId
        : x.store === destStore && x.name === a.name && x.unit === a.unit,
    );
    if (existing)
      check(
        existing.unit === destDef.unit && existing.name === destDef.name,
        "Choose matching item and unit at another location",
      );
    check(
      destDef.allowDecimal !== false || outQ % 1000 === 0,
      "Enter a whole number for " + destDef.name,
    );
    const record = add(transfers, {
      from: a.store,
      to: destStore,
      state: "Awaiting approval",
      note: text(c.note).slice(0, 160),
      time: new Date().toISOString(),
      remaining: c.remaining,
      wastage: c.wastage,
      lines: [
        {
          materialId: destDef.materialId,
          name: destDef.name,
          unit: destDef.unit,
          qty: outQ,
          sourceMaterialId: a.materialId,
          sourceName: a.name,
          sourceUnit: a.unit,
          sourceQty: q,
          sourceStockId: a.id,
          value: null,
        },
      ],
    });
    if (link) {
      link.state = "Awaiting approval";
      link.transfer = record.id;
    }
    return (
      a.name +
      (conv ? " as " + destDef.name : "") +
      " · " +
      q / 1000 +
      " " +
      a.unit +
      " · " +
      a.store +
      " → " +
      destStore +
      " · awaiting approval"
    );
  }

  if (dispatch) {
    stockMove(
      ctx,
      a,
      -q,
      "Transfer out",
      "To " + destStore + (conv ? " as " + destDef.name : ""),
      c.key,
      destStore,
    );
    const taken = fifo.consume(s, a, q);
    const record = add(transfers, {
      from: a.store,
      to: destStore,
      state: "In transit",
      note: text(c.note).slice(0, 160),
      time: new Date().toISOString(),
      lines: [
        {
          materialId: destDef.materialId,
          name: destDef.name,
          unit: destDef.unit,
          qty: outQ,
          sourceMaterialId: a.materialId,
          sourceName: a.name,
          sourceUnit: a.unit,
          sourceQty: q,
          sourceStockId: a.id,
          value: taken.value,
          sourceLayers:taken.layers.map(({batchId,qty,value})=>({batchId,qty,value})),
        },
      ],
    });
    if (taken.value) {
      ensureTransit(ctx);
      journal(
        "Stock transfer in transit · " +
          a.name +
          (conv ? " as " + destDef.name : "") +
          " · " +
          a.store +
          " → " +
          destStore,
        [
          [TRANSIT_ACCOUNT, taken.value],
          [stockAccount(a.store, s), -taken.value],
        ],
      );
    }
    if (link) {
      link.state = "In transit";
      link.transfer = record.id;
    }
    return (
      a.name +
      (conv ? " as " + destDef.name : "") +
      " · " +
      q / 1000 +
      " " +
      a.unit +
      " · " +
      a.store +
      " → " +
      destStore +
      " · in transit"
    );
  }

  let transferValue = 0;
  if (conv) {
    const taken = fifo.consume(s, a, q);
    fifo.receiveLayers(s, b, outQ, taken.value, "Transfer from " + a.store, d,taken.layers);
    transferValue = taken.value;
    stockMove(ctx, a, -q, "Transfer out", "To " + b.store + " as " + b.name, c.key, b.store);
    stockMove(ctx, b, outQ, "Transfer in", "From " + a.store + " as " + a.name, c.key, a.store);
  } else {
    const moved = fifo.transfer(s, a, b, q, d);
    transferValue = moved.value;
    stockMove(ctx, a, -q, "Transfer out", "To " + b.store, c.key, b.store);
    stockMove(ctx, b, q, "Transfer in", "From " + a.store, c.key, a.store);
  }
  if (link) {
    link.state = "Received";
    link.reviewedBy = user;
    link.reviewedAt = new Date().toISOString();
  }
  if (transferValue && stockAccount(a.store, s) !== stockAccount(b.store, s))
    journal(
      "Stock transfer · " +
        a.name +
        (conv ? " → " + b.name : "") +
        " · " +
        a.store +
        " → " +
        b.store,
      [
        [stockAccount(b.store, s), transferValue],
        [stockAccount(a.store, s), -transferValue],
      ],
    );
  return (
    a.name +
    (conv ? " → " + b.name : "") +
    " · " +
    q / 1000 +
    " " +
    a.unit +
    " · " +
    a.store +
    " → " +
    b.store
  );
}

function applyRequest(ctx) {
  const { s, c, u, admin, check, add, baseQty, rights } = ctx;
  const stationId = stations.stationForRole(s, u.role);
  const locs = inventory.locationsOf(s);
  const inputs =
    Array.isArray(c.lines) && c.lines.length
      ? c.lines
      : Array.isArray(c.items) && c.items.length
        ? c.items
        : [{ item: c.item, materialId: c.materialId, qty: c.qty, pack: c.pack }];
  check(inputs.length > 0 && inputs.length <= 100, "Add at least one material to request");
  const legacyItem =
    !Array.isArray(c.lines) &&
    !Array.isArray(c.items) &&
    c.item !== undefined &&
    c.item !== null &&
    c.item !== "";
  let store = c.store ? text(c.store) : "";
  if (!store && legacyItem) {
    const line = (s.stock || []).find((x) => x.id === +c.item);
    if (line) store = line.store;
  }
  if (!store) {
    if (stationId && stationId !== "StaffKitchen") store = stationId;
    else store = locs.find((l) => rights[l] === "write") || "";
  }
  check(store && locs.includes(store), "Choose a valid destination inventory");
  check(
    stationId === store ||
      (u.role === "Butcher cashier" && store === "Butcher") ||
      ["read", "write"].includes(rights[store]) ||
      admin,
    "Permission denied for inventory " + store,
  );
  const from = "Store";
  check(locs.includes(from), "Main Store inventory is unavailable");
  check(from !== store, "Choose a destination other than Main Store");
  const seen = new Set();
  const lines = inputs.map((input) => {
    let def = null;
    if (
      input.materialId !== undefined &&
      input.materialId !== null &&
      input.materialId !== ""
    )
      def = materialDef(s, input.materialId);
    if (!def && input.item !== undefined && input.item !== null && input.item !== "") {
      const id = +input.item;
      const line = (s.stock || []).find((x) => x.id === id);
      if (line) def = materialDef(s, line.materialId) || line;
      else
        def =
          (s.materials || []).find((m) => m.id === id) ||
          materialDef(s, id);
    }
    check(def, "Choose a material to request");
    if (!admin)
      check(
        categoryVisibility.materialAllowedById(s, store, def.materialId),
        "This material category is hidden for " + store,
      );
    check(!seen.has(def.materialId), "Combine repeated materials");
    seen.add(def.materialId);
    const destLine = (s.stock || []).find(
      (x) => x.store === store && x.materialId === def.materialId,
    );
    const sourceLine = (s.stock || []).find(
      (x) => x.store === from && x.materialId === def.materialId,
    );
    const probe = destLine ||
      sourceLine || { ...def, packs: def.packs || [], allowDecimal: def.allowDecimal };
    checkEntryUnit(def,input);
    const { q } = baseQty(probe, {
      qty: input.qty,
      pack: input.pack,
      unit: input.unit,
    });
    check(
      probe.allowDecimal !== false || q % 1000 === 0,
      "Enter a whole number for " + probe.name,
    );
    return {
      materialId: def.materialId,
      item: destLine ? destLine.id : null,
      name: def.name,
      unit: def.unit,
      allowDecimal: probe.allowDecimal !== false,
      qty: q,
      pack: input.pack || null,
    };
  });
  const first = lines[0];
  add(s.requests, {
    item: first.item,
    name: first.name,
    store,
    from,
    qty: first.qty,
    lines,
    state: "Requested",
    note: text(c.note).slice(0, 160),
  });
  return store + " · " + lines.length + (lines.length === 1 ? " material" : " materials");
}

function applyApproveRequest(ctx) {
  const {
    s,
    c,
    d,
    user,
    u,
    admin,
    check,
    find,
    add,
    journal,
    stockAccount,
    baseQty,
    rights,
  } = ctx;
  const own = roleStore(s, u.role);
  const r = find(s.requests, c.id);
  if (c.decision === "Reject" || c.op === "reject") {
    check(r.state === "Requested", "Request is already decided");
    Object.assign(r, {
      state: "Rejected",
      reviewedBy: user,
      reviewedAt: new Date().toISOString(),
      reviewDate: d,
      response: text(c.reason).slice(0, 160) || "Rejected",
    });
    return "Rejected request #" + r.id;
  }
  check(r.state === "Requested", "Request is already decided");
  const legacyLine = (s.stock || []).find((x) => x.id === r.item);
  const lines =
    Array.isArray(r.lines) && r.lines.length
      ? r.lines
      : [
          {
            materialId: legacyLine?.materialId,
            item: r.item,
            name: r.name,
            unit: legacyLine?.unit,
            allowDecimal: legacyLine?.allowDecimal,
            qty: r.qty,
          },
        ];
  const dest = r.store;
  const inputs = Array.isArray(c.lines) ? c.lines : null;
  const from = "Store";
  check(inventory.locationsOf(s).includes(from), "Main Store inventory is unavailable");
  check(from !== dest, "Choose a destination other than Main Store");
  const approved = [];
  lines.forEach((line, idx) => {
    const def = materialDef(s, line.materialId);
    check(def, "Requested material is unavailable");
    let q;
    if (inputs) {
      const raw = inputs[idx]?.qty;
      if (raw === undefined || raw === null || String(raw).trim() === "" || +raw === 0) {
        approved.push({ ...line, approvedQty: 0 });
        return;
      }
      const probe =
        (s.stock || []).find((x) => x.store === dest && x.materialId === def.materialId) ||
        (s.stock || []).find((x) => x.store === from && x.materialId === def.materialId) || {
          ...def,
          packs: def.packs || [],
        };
      checkEntryUnit(def,{pack:inputs[idx].pack,entryUnit:inputs[idx].entryUnit});
      q = baseQty(probe, { qty: raw, pack:inputs[idx].pack }).q;
    } else q = line.qty;
    check(Number.isSafeInteger(q) && q > 0, "Enter an approved quantity for " + (line.name || def.name));
    check(q <= line.qty, "Approved quantity exceeds the request for " + (line.name || def.name));
    const src = (s.stock || []).find(
      (x) => x.store === from && x.materialId === def.materialId,
    );
    check(src, "Source stock not found for " + def.name + " at Main Store");
    const approver =
      admin ||
      u.role === "Stock" ||
      u.role === "F&B" ||
      own === "Store" ||
      rights[from] === "write";
    check(approver, "Permission denied for inventory Main Store");
    check(
      admin ||
        rights[dest] === "write" ||
        u.role === "Stock" ||
        u.role === "F&B" ||
        stationForRole(s, u.role) === dest,
      "Permission denied for inventory " + dest,
    );
    check(q <= src.q, "Insufficient " + src.name + " at Main Store");
    if (!admin)
      check(
        categoryVisibility.materialAllowed(s, dest, def),
        "This material category is hidden for " + dest,
      );
    const destLine =
      (s.stock || []).find((x) => x.store === dest && x.materialId === def.materialId) ||
      productRules.at(s, def, dest);
    check(destLine.allowDecimal !== false || q % 1000 === 0, "Enter a whole number for " + destLine.name);
    approved.push({ ...line, approvedQty: q, approvedFrom: src.store });
  });
  check(approved.some((l) => l.approvedQty > 0), "Approve at least one material");
  const transfer = add((s.stockTransfers ||= []), {
    from,
    to: dest,
    state: "Awaiting approval",
    requestId: r.id,
    note: "Request #" + r.id,
    time: new Date().toISOString(),
    lines: approved
      .filter((l) => l.approvedQty > 0)
      .map((l) => {
        const def = materialDef(s, l.materialId);
        const src = (s.stock || []).find(
          (x) => x.store === from && x.materialId === l.materialId,
        );
        return {
          materialId: l.materialId,
          name: def.name,
          unit: def.unit,
          qty: l.approvedQty,
          sourceMaterialId: l.materialId,
          sourceName: def.name,
          sourceUnit: def.unit,
          sourceQty: l.approvedQty,
          sourceStockId: src.id,
          value: null,
        };
      }),
  });
  Object.assign(r, {
    lines: approved,
    from,
    state: "Awaiting approval",
    transfer: transfer.id,
    approvedBy: user,
    reviewedBy: user,
    approvedAt: new Date().toISOString(),
    approvedDate: d,
  });
  return "Released request #" + r.id + " · awaiting " + dest + " approval";
}

// One-time upgrade for existing databases: station/stock roles receive the new
// request and transfer capabilities, and material definitions copy their
// special conversion settings onto existing stock lines.
function migrate(s) {
  const permissions = require("./permissions");
  const order = permissions.allKeys();
  const grant = (role, keys) => {
    if (!Array.isArray(s.rolePermissions?.[role])) return;
    const set = new Set([
      ...permissions.expandDependencies(s.rolePermissions[role]),
      ...keys,
    ]);
    s.rolePermissions[role] = order.filter((k) => set.has(k));
  };
  let changed = false;
  if (!s.stationStockVersion) {
    grant("Bar", ["inventory.transfer.create"]);
    grant("Chef", [
      "inventory.request.view",
      "inventory.request.create",
      "inventory.transfer.create",
    ]);
    grant("Stock", ["inventory.request.approve"]);
    
    for (const st of s.stations || [])
      if (!st.builtin && st.role) grant(st.role, ["inventory.transfer.create"]);
    // Legacy access lists without rolePermissions still receive the approval action.
    for (const role of ["Stock"]) {
      if (Array.isArray(s.rolePermissions?.[role])) continue;
      const cur = s.access?.[role];
      if (cur && Array.isArray(cur.actions) && !cur.actions.includes("approveRequest"))
        s.access[role] = { ...cur, actions: [...cur.actions, "approveRequest"] };
    }
    for (const line of s.stock || []) {
      const def = (s.materials || []).find((m) => m.materialId === line.materialId);
      if (!def) continue;
      if (def.special !== undefined || line.special !== undefined)
        line.special = def.special === true;
      if (def.specialItems !== undefined || line.specialItems !== undefined)
        line.specialItems = structuredClone(def.specialItems || []);
    }
    s.stationStockVersion = 1;
    changed = true;
  }
  if (!s.refundWorkflowVersion) {
    const roles = new Set(["Bar", "Chef", "Butcher cashier"]);
    for (const st of s.stations || []) if (!st.builtin && st.role) roles.add(st.role);
    for (const role of roles) {
      if (Array.isArray(s.rolePermissions?.[role])) {
        const needed = ["sales.return.receive"];
        if (role === "Butcher cashier")
          needed.push("inventory.request.view", "inventory.request.create");
        if (!needed.every((k) => s.rolePermissions[role].includes(k))) {
          grant(role, needed);
          changed = true;
        }
      } else {
        const cur = s.access?.[role];
        if (cur && Array.isArray(cur.actions) && !cur.actions.includes("return")) {
          s.access[role] = { ...cur, actions: [...cur.actions, "return"] };
          changed = true;
        }
      }
    }
    s.refundWorkflowVersion = 1;
    changed = true;
  }
  if (!s.stockRoleCleanupVersion) {
    s.roles ||= {};
    s.rolePermissions ||= {};
    s.access ||= {};
    if (!Object.hasOwn(s.roles, "SMS")) {
      s.roles.SMS = [];
      changed = true;
    }
    const confirmRoles = new Set([
      "Bar",
      "Chef",
      "Butcher cashier",
      "Stock",
      "F&B",
      "Staff Kitchen",
    ]);
    for (const st of s.stations || [])
      if (!st.builtin && st.role) confirmRoles.add(st.role);
    for (const role of Object.keys(s.roles)) {
      if (role === "Admin") continue;
      const legacy = s.access[role] || {};
      let keys = Array.isArray(s.rolePermissions[role])
        ? s.rolePermissions[role]
        : permissions.permissionsFromLegacy(legacy.views || [], legacy.actions || [], role);
      const previous = [...keys].sort().join("|");
      keys = permissions.expandDependencies(keys.filter((k) => permissions.isKnown(k)));
      if (confirmRoles.has(role)) keys.push("inventory.transfer.confirm");
      if (role === "Stock") keys.push("inventory.request.approve");
      if (role === "Bar") keys = keys.filter((k) => k !== "inventory.transfer.create");
      keys = permissions.expandDependencies(keys).filter((k) => permissions.isKnown(k));
      keys = permissions.restrictRoleKeys(role, keys);
      const next = order.filter((k) => keys.includes(k));
      if (next.slice().sort().join("|") !== previous) {
        s.rolePermissions[role] = next;
        s.access[role] = permissions.deriveLegacyPermissions(next);
        changed = true;
      }
    }
    s.stockRoleCleanupVersion = 1;
    changed = true;
  }
  return changed;
}

module.exports = {
  TRANSIT_ACCOUNT,
  materialDef,
  roleStore,
  convertibleMaterial,
  parseSpecialItems,
  conversion,
  convertedQty,
  ticketRecipe,
  materialCatalog,
  stationBoard,
  applyTransfer,
  applyRequest,
  applyApproveRequest,
  migrate,
};
