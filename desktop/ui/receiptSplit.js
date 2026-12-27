/* Shared receipt splitting and mandatory footer for browser and ESC/POS printing. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.GebetaReceiptSplit = factory();
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const INTERNAL_NOTE = "NON-FISCAL RECEIPT FOR INTERNAL PURPOSE ONLY";
  const INTERNAL_LINES = [
    "NON-FISCAL RECEIPT FOR INTERNAL PURPOSE ONLY",
    "ፊስካል ያልሆነ ደረሰኝ ለውስጥ አገልግሎት ብቻ",
  ];
  const ETHIOPIC_BITMAPS = [
    {
      w: 351,
      h: 20,
      b64: "AAAAAAAAAAAAAAAAAAAAAAAAAADgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABweAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHH4AAAAAAAAAAAAAAAAAAAAAADgAAAAAAAAABwPAAAAAAAAAAAAAAAAAAA4f4AAAAAAAeAAAAHgAAAAAAAAAPAAAAAAA4AAHA8ABwAAfg4AAAHAAH4AADgHAADgAAAA4AAAAOAAA4AAAOAA/gAAfgd/gOAODwAHAADnDgAD+cAA7gDwOA/AAHAP/ADgAAAA4AADgB/A4AAcAADnB/OA4B+PAA+AAMcPAAe5wAHPAPB+OcAA8B3cAfwP+ADgPwPA/eHwABwAAOcGcADgOc/4H8ABxx+B57nAAc4A4c85wAH4OZ4DnDucAPhzh+Hc4/AAHAABx4BwAcBxz5w5wAHOO8HH8fgBzgHBxzHAA7hznuOec5wAcHOO89zjufD/4AHHg/+DgHHHHDDgAdxxwcfAOAH4A4HHAfgDnHOf5x5znABgYxxx3cc/u53gH8eOd4cAcccccOAA8GDhxwA4AeAHA8cAeAccc5znHnOcAP4HGDnhxzu7nOAdx47zjgDxxxxw4ADg4OHHAHgA4A4DhwBwBxxznAceY8ABzgc4OAHOO/M8ABnHHOAfwPHHHPBwAODg4ccAcADgHAOHAHAHHHOcBx4DwAHPBzg4A845wDgAAccA4DnO8ccc/nAAcP7hxwBwAPAcA4cAcAccc7gHHgOAA4cOP7gDjjwAOAABxwDgOc7xxxzncABw7vPOAHAAcDhzhwDgBxx38AceA4ADhw47vAOOHAA4AAHHAcA73vHAHOdwAHDucc4A4AefuHPHAOAHHjgABx4DgAOHDjucA44cADgAAccDgD/8ccAc/jgHwO553ADgBwe988cA4AcOAAAHngOAA4cOO54DjhwAOAABx54AGABx4B54OAeA+DjwAPAGA595xwDgBw4AAAOOA4ADg44+DgOOHAA4AAHjvAAAAAAAAAAAAwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADgAA==",
    },
  ];
  const lineAmount = (l) =>
    l.amount ?? Math.round((l.price || 0) * (l.n || 0));
  // Employee checkout stores the recipient in mealInfo rather than choosing
  // a second person from the waiter picker. Older receipts keep a prefixed name.
  function waiterName(sale) {
    if (sale.deliveryAppId || sale.tender === "delivery") return "";
    const name = String(sale.name || "").trim();
    if (!sale.mealInfo && !sale.employee) return name;
    return String(sale.mealInfo?.name || "").trim() ||
      name.replace(/^employee meal\s*[\u00b7:-]\s*/i, "");
  }
  function terminalLabel(terminal) {
    if (terminal === "Main") return "Restaurant";
    if (terminal === "Butcher") return "Butcher";
    return String(terminal || "");
  }
  function formatSaleDateTime(sale) {
    const time = sale && sale.time ? new Date(sale.time) : null;
    if (time && !Number.isNaN(time.getTime())) {
      // Restaurant timezone: Africa/Addis_Ababa (UTC+03:00, no daylight saving).
      // 12-hour clock with AM/PM, matching the PC display time in East Africa.
      const local = new Date(time.getTime() + 3 * 3600000);
      const pad = (n) => String(n).padStart(2, "0");
      const hours = local.getUTCHours();
      const hour12 = hours % 12 || 12;
      return (
        pad(local.getUTCDate()) +
        "/" +
        pad(local.getUTCMonth() + 1) +
        "/" +
        local.getUTCFullYear() +
        " " +
        pad(hour12) +
        ":" +
        pad(local.getUTCMinutes()) +
        ":" +
        pad(local.getUTCSeconds()) +
        " " +
        (hours >= 12 ? "PM" : "AM")
      );
    }
    const date = String((sale && sale.date) || "");
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
    return match ? match[3] + "/" + match[2] + "/" + match[1] : date;
  }
  const stationRank = (key) =>
    key === "Kitchen" ? 0 : key === "Bar" ? 1 : 2;
  function splitSale(sale) {
    if (!sale || sale.terminal !== "Main") return [sale];
    const lines = Array.isArray(sale.lines) ? sale.lines : [];
    if (lines.length < 2) return [sale];
    if (!lines.every((l) => typeof l.station === "string" && l.station))
      return [sale];
    const groups = new Map();
    for (const line of lines) {
      if (!groups.has(line.station)) groups.set(line.station, []);
      groups.get(line.station).push(line);
    }
    if (groups.size < 2) return [sale];
    const entries = [...groups.entries()].sort(
      ([a], [b]) =>
        stationRank(a) - stationRank(b) || a.localeCompare(b),
    );
    const allTotal = lines.reduce((n, l) => n + lineAmount(l), 0);
    const allocated = {
      discount: 0,
      covered: 0,
      tax: 0,
      refundedAmount: 0,
      cash: 0,
      bank: 0,
      tip: 0,
    };
    const count = entries.length;
    return entries.map(([station, groupLines], index) => {
      const last = index === count - 1;
      const total = groupLines.reduce((n, l) => n + lineAmount(l), 0);
      const share = allTotal > 0 ? total / allTotal : 1 / count;
      const part = {};
      for (const field of [
        "discount",
        "covered",
        "tax",
        "refundedAmount",
        "cash",
        "bank",
        "tip",
      ]) {
        const source = Number(sale[field] || 0);
        if (!source) {
          part[field] = 0;
          continue;
        }
        if (last) part[field] = source - allocated[field];
        else {
          part[field] = Math.round(source * share);
          allocated[field] += part[field];
        }
      }
      const due = Math.max(
        0,
        total - (part.covered || 0) - (part.discount || 0),
      );
      const baseCode = Number(sale.code);
      const result = {
        ...sale,
        lines: groupLines,
        total,
        due,
        ...part,
        code: Number.isFinite(baseCode) ? baseCode + index : sale.code,
        stationLabel:
          station + " voucher" + (count > 1 ? " · " + (index + 1) + " of " + count : ""),
        splitIndex: index + 1,
        splitCount: count,
      };
      if (sale.special) {
        const special = sale.special;
        const lastSpecial = last;
        result.special = {
          ...special,
          amount: lastSpecial
            ? Number(special.amount || 0) - (allocated.specialAmount || 0)
            : Math.round(Number(special.amount || 0) * share),
          paid: lastSpecial
            ? Number(special.paid || 0) - (allocated.specialPaid || 0)
            : Math.round(Number(special.paid || 0) * share),
        };
        // A pending request has no booked discount yet. Print the amount
        // actually paid, including zero for a fully discounted order.
        if (special.status === "Pending") result.due = result.special.paid;
        allocated.specialAmount =
          (allocated.specialAmount || 0) + (result.special.amount || 0);
        allocated.specialPaid =
          (allocated.specialPaid || 0) + (result.special.paid || 0);
      }
      return result;
    });
  }
  return {
    splitSale,
    waiterName,
    INTERNAL_NOTE,
    INTERNAL_LINES,
    ETHIOPIC_BITMAPS,
    terminalLabel,
    formatSaleDateTime,
  };
});
