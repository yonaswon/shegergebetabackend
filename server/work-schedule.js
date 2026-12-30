// Employee work calendar, weekly off days and daily working intervals.
// Employee-level schedules also feed attendance and block staff food/allowance on off days.
const HM = /^([01]\d|2[0-3]):[0-5]\d$/;
const DAY = 86400000;

function init(s) {
  s.employeeCategories ||= [];
  s.employeeWork ||= {};
  return s;
}

function weekday(date) {
  return new Date(date + "T00:00:00Z").getUTCDay();
}

function empty() {
  return {
    weeklyOff: [],
    offDates: [],
    times: { 0: [], 1: [], 2: [], 3: [], 4: [], 5: [], 6: [] },
    updatedAt: "",
    updatedBy: "",
  };
}

function normalize(s, personId) {
  init(s);
  const raw = s.employeeWork[String(personId)] || s.employeeWork[personId];
  if (!raw) return null;
  const row = { ...empty(), ...raw, times: { ...empty().times, ...(raw.times || {}) } };
  for (let d = 0; d < 7; d++) {
    row.times[d] = Array.isArray(row.times[d]) ? row.times[d] : [];
  }
  return row;
}

function configured(s, personId) {
  init(s);
  return Object.hasOwn(s.employeeWork, String(personId)) || Object.hasOwn(s.employeeWork, personId);
}

function saveCategory(s, c, check, text) {
  init(s);
  const label = text(c.name, "category name", 80);
  const id = c.id ? +c.id : null;
  const parentId = c.parentId === "" || c.parentId == null ? null : +c.parentId;
  if (parentId) {
    check(parentId !== id, "Choose a different parent category");
    const parent = s.employeeCategories.find((x) => x.id === parentId);
    check(parent, "Parent category not found");
    // prevent cycles
    let p = parent;
    const seen = new Set();
    while (p && !seen.has(p.id)) {
      seen.add(p.id);
      check(p.id !== id, "Category cannot be its own parent");
      p = p.parentId ? s.employeeCategories.find((x) => x.id === p.parentId) : null;
    }
  }
  check(!s.employeeCategories.some((x) => x.id !== id && String(x.name).toLowerCase() === label.toLowerCase()), "Employee category already in use");
  if (id) {
    const row = s.employeeCategories.find((x) => x.id === id);
    check(row, "Employee category not found");
    Object.assign(row, { name: label, parentId, active: c.active !== false });
    return "Employee category · " + label;
  }
  const next = s.employeeCategories.reduce((n, x) => Math.max(n, +x.id || 0), 0) + 1;
  s.employeeCategories.push({ id: next, name: label, parentId, active: c.active !== false });
  return "Employee category · " + label;
}

function deleteCategory(s, c, check) {
  init(s);
  const id = +c.id;
  const row = s.employeeCategories.find((x) => x.id === id);
  check(row, "Employee category not found");
  for (const child of s.employeeCategories.filter((x) => x.parentId === id))
    child.parentId = row.parentId || null;
  for (const p of s.people || []) if (+p.categoryId === id) p.categoryId = null;
  s.employeeCategories = s.employeeCategories.filter((x) => x.id !== id);
  return "Employee category removed";
}

function cleanInterval(row, check) {
  const from = String(row?.from || "").trim();
  const to = String(row?.to || "").trim();
  check(HM.test(from) && HM.test(to), "Use working times as HH:MM");
  check(from !== to, "Working interval start and end must differ");
  return { from, to };
}

function saveWork(s, c, check, text, recalc) {
  init(s);
  const person = (s.people || []).find((p) => p.id === +c.person);
  check(person, "Employee not found");
  const weeklyOff = [...new Set((Array.isArray(c.weeklyOff) ? c.weeklyOff : Object.keys(c.weeklyOff || {}).filter((k) => c.weeklyOff[k]))
    .map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6))].sort();
  const offDates = [...new Set((Array.isArray(c.offDates) ? c.offDates : [])
    .map((d) => String(d || "").slice(0, 10))
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d + "T00:00:00Z"))))].sort();
  const rawTimes = c.times || {};
  const times = {};
  for (let d = 0; d < 7; d++) {
    const list = rawTimes[d] ?? rawTimes[String(d)] ?? [];
    check(Array.isArray(list), "Check working times");
    const rows = list.filter((x) => x && (x.from || x.to)).map((x) => cleanInterval(x, check));
    const seen = new Set();
    const spans = [];
    for (const r of rows) {
      const key = r.from + "-" + r.to;
      check(!seen.has(key), "Duplicate working interval");
      seen.add(key);
      const s1 = +r.from.slice(0, 2) * 60 + +r.from.slice(3);
      const e1 = +r.to.slice(0, 2) * 60 + +r.to.slice(3);
      const e = e1 <= s1 ? e1 + 1440 : e1;
      for (const [s2, e2] of spans) {
        const a = s1, b = e;
        check(!(a < e2 && s2 < b), "Working intervals cannot overlap");
      }
      spans.push([s1, e]);
    }
    rows.sort((a, b) => a.from.localeCompare(b.from));
    times[d] = rows;
  }
  const row = {
    weeklyOff,
    offDates,
    times,
    updatedAt: new Date().toISOString(),
    updatedBy: text(c.actor || "", "actor", 80, false),
  };
  s.employeeWork[String(person.id)] = row;
  if (recalc) recalc();
  return person.name + " · work schedule saved";
}

function unavailable(s, personId, date) {
  init(s);
  const leave = (s.leaves || []).some(
    (l) => l.person === +personId && l.state === "Approved" && l.from <= date && l.to >= date,
  );
  if (leave) return { unavailable: true, reason: "Leave" };
  const row = normalize(s, personId);
  if (row) {
    const wd = weekday(date);
    if ((row.weeklyOff || []).includes(wd) || (row.offDates || []).includes(date))
      return { unavailable: true, reason: "Off" };
  }
  return { unavailable: false, reason: "" };
}

function intervalsForDate(s, personId, date) {
  const row = normalize(s, personId);
  if (!row) return null;
  const off = unavailable(s, personId, date);
  if (off.unavailable && off.reason === "Off") return [];
  const list = row.times?.[weekday(date)] || [];
  return list.map((x) => ({ start: x.from, end: x.to }));
}

// Attendance resolver: when an employee has a personal work schedule it is
// authoritative; otherwise attendance falls back to its legacy shift templates.
function attendanceShift(s, personId, date) {
  if (!configured(s, personId)) return null;
  const row = normalize(s, personId);
  const off = unavailable(s, personId, date);
  const wd = weekday(date);
  const intervals = off.unavailable && off.reason === "Off"
    ? []
    : (row.times?.[wd] || []);
  return {
    id: "work:" + personId,
    name: "Employee work schedule",
    active: true,
    segments: intervals.map((it) => ({ start: it.from, end: it.to, days: [wd] })),
    source: "Employee schedule",
    off: off.unavailable && off.reason === "Off",
  };
}

function project(s, personId) {
  const row = normalize(s, personId) || empty();
  return {
    configured: configured(s, personId),
    weeklyOff: row.weeklyOff || [],
    offDates: row.offDates || [],
    times: row.times || empty().times,
    updatedAt: row.updatedAt || "",
    updatedBy: row.updatedBy || "",
  };
}

module.exports = {
  init,
  weekday,
  configured,
  normalize,
  saveCategory,
  deleteCategory,
  saveWork,
  unavailable,
  intervalsForDate,
  attendanceShift,
  project,
};
