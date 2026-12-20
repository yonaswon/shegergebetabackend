/* Ethiopian (Amete Mihret) <-> Gregorian calendar conversion.
   Works with ISO date strings only for storage; display stays in the user's language. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.EthiopianCalendar = factory();
})(typeof self !== "undefined" ? self : this, function () {
  const EPOCH = 1723856;
  const MONTHS = [
    "Meskerem", "Tikimt", "Hidar", "Tahsas", "Tir", "Yekatit",
    "Megabit", "Miazia", "Ginbot", "Sene", "Hamle", "Nehase", "Pagume",
  ];
  const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const pad = (n) => String(n).padStart(2, "0");
  function gregorianToJdn(y, m, d) {
    const a = Math.floor((14 - m) / 12), y2 = y + 4800 - a, m2 = m + 12 * a - 3;
    return d + Math.floor((153 * m2 + 2) / 5) + 365 * y2 + Math.floor(y2 / 4) -
      Math.floor(y2 / 100) + Math.floor(y2 / 400) - 32045;
  }
  function jdnToGregorian(jdn) {
    const a = jdn + 32044, b = Math.floor((4 * a + 3) / 146097);
    const c = a - Math.floor((146097 * b) / 4), d = Math.floor((4 * c + 3) / 1461);
    const e = c - Math.floor((1461 * d) / 4), m = Math.floor((5 * e + 2) / 153);
    const day = e - Math.floor((153 * m + 2) / 5) + 1;
    const month = m + 3 - 12 * Math.floor(m / 10);
    const year = 100 * b + d - 4800 + Math.floor(m / 10);
    return { year, month, day };
  }
  function isLeap(year) {
    return ((year % 4) + 4) % 4 === 3;
  }
  function daysInMonth(year, month) {
    if (month < 1 || month > 13) return 0;
    return month === 13 ? (isLeap(year) ? 6 : 5) : 30;
  }
  function ethiopianToJdn(year, month, day) {
    return (EPOCH + 365) + 365 * (year - 1) + Math.floor(year / 4) + 30 * month + day - 31;
  }
  function isoToParts(iso) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ""));
    if (!m) throw Error("Use a YYYY-MM-DD date");
    return { year: +m[1], month: +m[2], day: +m[3] };
  }
  function toEthiopian(iso) {
    const g = isoToParts(iso);
    const jdn = gregorianToJdn(g.year, g.month, g.day);
    const n = jdn - EPOCH;
    let year = Math.floor((4 * n + 1463) / 1461);
    while (ethiopianToJdn(year, 1, 1) > jdn) year--;
    while (ethiopianToJdn(year + 1, 1, 1) <= jdn) year++;
    const doy = jdn - ethiopianToJdn(year, 1, 1);
    const month = Math.floor(doy / 30) + 1;
    const day = (doy % 30) + 1;
    return { year, month, day, monthName: MONTHS[month - 1] };
  }
  function fromEthiopian(year, month, day) {
    year = +year; month = +month; day = +day;
    if (!Number.isInteger(year) || year < 1) throw Error("Invalid Ethiopian year");
    if (month < 1 || month > 13) throw Error("Invalid Ethiopian month");
    if (!Number.isInteger(day) || day < 1 || day > daysInMonth(year, month))
      throw Error("Invalid Ethiopian day");
    const g = jdnToGregorian(ethiopianToJdn(year, month, day));
    return g.year + "-" + pad(g.month) + "-" + pad(g.day);
  }
  function format(iso) {
    const d = toEthiopian(iso);
    return d.day + " " + d.monthName + " " + d.year + " EC";
  }
  function weekday(iso) {
    const g = isoToParts(iso);
    return new Date(Date.UTC(g.year, g.month - 1, g.day)).getUTCDay();
  }
  return {
    MONTHS, WEEKDAYS, isLeap, daysInMonth, toEthiopian, fromEthiopian,
    format, weekday,
  };
});
