const productsV2 = require("./product-rules");
const units = require("./units");
const inventory = require("./inventory");
const fifo = require("./fifo");
const attendance = require("./attendance");
const workSchedule = require("./work-schedule");

const MEALS = ["breakfast", "lunch", "dinner"];
const MEAL_LABEL = { breakfast: "Breakfast", lunch: "Lunch", dinner: "Dinner" };
const EAT_OFFSET_MS = 3 * 3600000;
const DEFAULT_TIMES = {
  breakfast: { from: "06:00", to: "10:00" },
  lunch: { from: "11:30", to: "14:30" },
  dinner: { from: "18:00", to: "21:00" },
};
const DEFAULT_LIMIT = { enabled: true, perDay: 3, perWeek: 21, days: {} };

function localStamp(at = Date.now()) {
  return new Date(at + EAT_OFFSET_MS).toISOString().slice(0, 19);
}
function localDate(at = Date.now()) {
  return localStamp(at).slice(0, 10);
}
function localMinutes(at = Date.now()) {
  const t = localStamp(at);
  return +t.slice(11, 13) * 60 + +t.slice(14, 16);
}
function weekday(date) {
  return new Date(date + "T00:00:00Z").getUTCDay();
}
function weekStart(date) {
  const d = new Date(date + "T00:00:00Z");
  const day = d.getUTCDay();
  d.setUTCDate(d.getUTCDate() - (day === 0 ? 6 : day - 1));
  return d.toISOString().slice(0, 10);
}
function parseHm(value) {
  const m = /^(\d{2}):(\d{2})(?::\d{2})?$/.exec(String(value || "").trim());
  if (!m) throw Error("Use meal times as HH:MM");
  const h = +m[1], min = +m[2];
  if (h > 23 || min > 59) throw Error("Use meal times as HH:MM");
  return h * 60 + min;
}
function inWindow(minutes, window) {
  const from = parseHm(window.from), to = parseHm(window.to);
  if (from === to) return false;
  if (from < to) return minutes >= from && minutes < to;
  return minutes >= from || minutes < to;
}
function ranges(window) {
  const from = parseHm(window.from), to = parseHm(window.to);
  if (from === to) throw Error("Meal start and end must differ");
  if (from < to) return [[from, to]];
  return [[from, 1440], [0, to]];
}
function assertNoOverlap(times) {
  const spans = [];
  for (const meal of MEALS) {
    for (const span of ranges(times[meal])) spans.push({ meal, span });
  }
  for (let i = 0; i < spans.length; i++) {
    for (let j = i + 1; j < spans.length; j++) {
      const a = spans[i].span, b = spans[j].span;
      if (a[0] < b[1] && b[0] < a[1]) throw Error("Meal times cannot overlap");
    }
  }
}

function init(s) {
  s.staffFoodProducts ||= [];
  s.staffFoodServes ||= [];
  s.staffFoodLimits ||= [];
  s.staffFoodTimes ||= structuredClone(DEFAULT_TIMES);
  s.staffFoodProgram ||= {};
  for (let d = 0; d < 7; d++) {
    s.staffFoodProgram[d] ||= { breakfast: null, lunch: null, dinner: null };
  }
  for (const meal of MEALS) {
    s.staffFoodTimes[meal] ||= { ...DEFAULT_TIMES[meal] };
  }
  for (const person of s.people || []) ensureLimit(s, person.id);
  return s;
}

function ensureLimit(s, personId) {
  let row = (s.staffFoodLimits || []).find((x) => x.person === personId);
  if (!row) {
    row = { person: personId, ...structuredClone(DEFAULT_LIMIT) };
    s.staffFoodLimits.push(row);
  }
  row.enabled = row.enabled !== false;
  row.perDay = Number.isInteger(row.perDay) ? row.perDay : DEFAULT_LIMIT.perDay;
  row.perWeek = Number.isInteger(row.perWeek) ? row.perWeek : DEFAULT_LIMIT.perWeek;
  row.days ||= {};
  return row;
}

function currentMeal(s, at = Date.now()) {
  init(s);
  const minutes = localMinutes(at);
  return MEALS.find((meal) => inWindow(minutes, s.staffFoodTimes[meal])) || null;
}

function productById(s, id) {
  return (s.staffFoodProducts || []).find((p) => p.id === +id) || null;
}

function programmedProduct(s, date, meal) {
  init(s);
  const id = s.staffFoodProgram[weekday(date)]?.[meal];
  const product = productById(s, id);
  return product && product.active !== false ? product : null;
}

function parseRecipe(s, recipe, canUse) {
  if (!Array.isArray(recipe) || !recipe.length) throw Error("Add ingredients");
  const entered = [];
  const rows = recipe.map(([id, qty, unit, location]) => {
    const mat = productsV2.source(s, id);
    const store = "StaffKitchen";
    if (location && location !== "StaffKitchen") throw Error("Staff food ingredients must come from Staff Kitchen");
    if (!inventory.locationsOf(s).includes(store)) throw Error("Choose a valid inventory for each ingredient");
    if (!canUse(store) || (mat.store && !canUse(mat.store))) throw Error("Permission denied for recipe inventory");
    const dest = productsV2.at(s, mat, store);
    const label = unit || mat.unit;
    if (label !== mat.unit && !(mat.packs || []).some((p) => p.label === label))
      throw Error("Choose a unit from this material’s hierarchy");
    const factor = units.unitFactorMilli(s, mat, label);
    const milli = Math.round(+qty * 1000);
    if (!/^\d+(\.\d{1,3})?$/.test(String(qty)) || !Number.isSafeInteger(milli * factor) ||
        (milli * factor) % 1000 || milli <= 0) throw Error("Check recipe quantity and precision");
    const q = milli * factor / 1000;
    if (dest.allowDecimal === false && q % 1000) throw Error("Enter a whole number for " + mat.name);
    entered.push({ qty: +qty, unit: label, store, factor });
    return [dest.id, q];
  });
  if (new Set(rows.map(([id]) => id)).size !== rows.length) throw Error("Combine repeated recipe lines");
  return { recipe: rows, recipeInputs: entered };
}

function saveProduct(s, c, canUse) {
  init(s);
  const name = String(c.name || "").trim().replace(/\s+/g, " ");
  if (name.length < 2 || name.length > 60) throw Error("Staff food name must be 2–60 characters");
  const prior = c.id ? productById(s, c.id) : null;
  if (c.id && !prior) throw Error("Staff food product not found");
  if (s.staffFoodProducts.some((p) => p.id !== prior?.id && p.name.toLowerCase() === name.toLowerCase()))
    throw Error("Staff food product already exists");
  const parsed = parseRecipe(s, c.recipe, canUse);
  if (prior) {
    prior.name = name;
    prior.recipe = parsed.recipe;
    prior.recipeInputs = parsed.recipeInputs;
    prior.active = c.active !== false && c.active !== "off";
    prior.revision = (prior.revision || 1) + 1;
    return prior.name;
  }
  s.staffFoodProducts.push({
    id: (s.staffFoodProducts.at(-1)?.id || 0) + 1,
    name,
    recipe: parsed.recipe,
    recipeInputs: parsed.recipeInputs,
    active: true,
    revision: 1,
  });
  return name;
}

function saveProgram(s, c) {
  init(s);
  const times = {};
  for (const meal of MEALS) {
    const from = String(c[meal + "From"] || c.times?.[meal]?.from || s.staffFoodTimes[meal].from);
    const to = String(c[meal + "To"] || c.times?.[meal]?.to || s.staffFoodTimes[meal].to);
    parseHm(from);
    parseHm(to);
    times[meal] = { from: from.slice(0, 5), to: to.slice(0, 5) };
  }
  assertNoOverlap(times);
  s.staffFoodTimes = times;
  const program = c.program || {};
  for (let d = 0; d < 7; d++) {
    const day = program[d] || program[String(d)] || s.staffFoodProgram[d] || {};
    const next = {};
    for (const meal of MEALS) {
      const id = day[meal] === "" || day[meal] == null ? null : +day[meal];
      if (id) {
        const product = productById(s, id);
        if (!product) throw Error("Choose a staff food product for " + MEAL_LABEL[meal]);
      }
      next[meal] = id || null;
    }
    s.staffFoodProgram[d] = next;
  }
  return "Staff food program";
}

function saveLimit(s, c) {
  init(s);
  const person = (s.people || []).find((p) => p.id === +c.person);
  if (!person) throw Error("Employee not found");
  const perDay = +c.perDay, perWeek = +c.perWeek;
  if (!Number.isInteger(perDay) || perDay < 0 || perDay > 3) throw Error("Meals per day must be 0–3");
  if (!Number.isInteger(perWeek) || perWeek < 0 || perWeek > 21) throw Error("Meals per week must be 0–21");
  const days = {};
  const raw = c.days || {};
  for (const [key, value] of Object.entries(raw)) {
    const n = +value;
    if (value === "" || value == null) continue;
    if (!Number.isInteger(+key) || +key < 0 || +key > 6) throw Error("Choose a weekday");
    if (!Number.isInteger(n) || n < 0 || n > 3) throw Error("Weekday meals must be 0–3");
    days[key] = n;
  }
  const row = ensureLimit(s, person.id);
  row.enabled = c.enabled !== false && c.enabled !== "off";
  row.perDay = perDay;
  row.perWeek = perWeek;
  row.days = days;
  return person.name;
}

function dayLimit(limit, date) {
  const over = limit.days?.[weekday(date)] ?? limit.days?.[String(weekday(date))];
  return over == null ? limit.perDay : +over;
}

function servesOn(s, person, date) {
  return (s.staffFoodServes || []).filter((x) => x.person === person && x.date === date);
}
function servesInWeek(s, person, date) {
  const start = weekStart(date);
  const endDate = new Date(start + "T00:00:00Z");
  endDate.setUTCDate(endDate.getUTCDate() + 6);
  const end = endDate.toISOString().slice(0, 10);
  return (s.staffFoodServes || []).filter((x) => x.person === person && x.date >= start && x.date <= end);
}

function mappingForDate(s, deviceUserId, date) {
  return (s.attendanceMappings || [])
    .filter((m) => m.deviceUserId === deviceUserId && (m.from || "2000-01-01") <= date && (!m.to || m.to >= date))
    .sort((a, b) => String(b.from || "").localeCompare(String(a.from || "")) || b.id - a.id)[0] || null;
}

function liveOnAttendance(s, personId, date) {
  const events = [];
  for (const row of s.attendance || []) {
    if (row.person !== personId || !row.time) continue;
    const stamp = attendance.localStampOf ? attendance.localStampOf(row.time) : new Date(Date.parse(row.time) + EAT_OFFSET_MS).toISOString().slice(0, 19);
    if (stamp.slice(0, 10) !== date) continue;
    events.push({ at: stamp, inn: row.type === "In" });
  }
  for (const row of s.attendancePunches || []) {
    if (!row.localAt || row.localAt.slice(0, 10) !== date) continue;
    const map = mappingForDate(s, row.deviceUserId, date);
    if (!map || map.person !== personId) continue;
    const mode = String(row.inOutMode || "").toLowerCase();
    const out = ["out", "1", "checkout", "check-out"].includes(mode);
    events.push({ at: row.localAt, inn: !out });
  }
  for (const row of s.attendanceCorrections || []) {
    if (row.person !== personId || !row.localAt || row.localAt.slice(0, 10) !== date) continue;
    events.push({ at: row.localAt, inn: true });
  }
  if (!events.length) return false;
  events.sort((a, b) => a.at.localeCompare(b.at));
  return events.at(-1).inn;
}

function onLeave(s, personId, date) {
  return (s.leaves || []).some((l) => l.person === personId && l.state === "Approved" && l.from <= date && l.to >= date);
}

function eligibility(s, person, date, meal, at = Date.now()) {
  init(s);
  if (!person || person.active === false) return { ok: false, status: "Inactive" };
  const limit = ensureLimit(s, person.id);
  if (!limit.enabled) return { ok: false, status: "Disabled" };
  const unavailable = workSchedule.unavailable(s, person.id, date);
  if (unavailable.unavailable) return { ok: false, status: unavailable.reason === "Leave" ? "Leave" : "Off" };
  if (!liveOnAttendance(s, person.id, date)) return { ok: false, status: "Not in" };
  if (!meal) return { ok: false, status: "Closed" };
  if (currentMeal(s, at) !== meal) return { ok: false, status: "Closed" };
  const today = servesOn(s, person.id, date);
  if (today.some((x) => x.meal === meal)) return { ok: false, status: "Taken", serve: today.find((x) => x.meal === meal) };
  if (today.length >= dayLimit(limit, date)) return { ok: false, status: "Quota" };
  if (servesInWeek(s, person.id, date).length >= limit.perWeek) return { ok: false, status: "Quota" };
  if (!programmedProduct(s, date, meal)) return { ok: false, status: "No dish" };
  return { ok: true, status: "Ready" };
}

function slipLine(name, meal, productName = "", time = "", date = "") {
  return [String(name || "").trim(), String(productName || "").trim(), MEAL_LABEL[meal] || "", time, date].filter(Boolean).join(" | ");
}

function serve(ctx) {
  const { s, c, d, user, check, find, movement, journal, stockAccount } = ctx;
  init(s);
  const at = Date.now();
  const date = localDate(at);
  const meal = currentMeal(s, at);
  const person = find(s.people, c.person);
  if (c.reprint) {
    const existing = servesOn(s, person.id, date).find((x) => x.meal === (c.meal || meal));
    check(existing, "No staff food slip to reprint");
    return { detail: existing.line, serve: existing, reprint: true };
  }
  check(meal, "Staff food is closed outside breakfast, lunch and dinner");
  const gate = eligibility(s, person, date, meal, at);
  check(gate.ok, gate.status === "Taken" ? "This meal is already issued" : "Staff food blocked: " + gate.status);
  const product = programmedProduct(s, date, meal);
  check(product, "No staff food is programmed for this meal");
  const used = [];
  let cost = 0;
  for (const [item, q] of product.recipe) {
    const scaled = Math.round(q);
    check(scaled > 0, "Check recipe quantity");
    const row = find(s.stock, item);
    check(row.store === "StaffKitchen", "Staff food ingredients must come from Staff Kitchen (" + row.name + " is in " + row.store + ")");
    check(row.q >= scaled, "Insufficient " + row.name + " at " + row.store);
    movement(item, -scaled, "Staff food · " + person.name, c.key);
    const taken = fifo.consume(s, row, scaled);
    cost += taken.value;
    used.push({ item, q: scaled, value: taken.value, store: row.store, layers: taken.layers });
  }
  if (cost) {
    const byStore = {};
    for (const z of used) {
      const acct = stockAccount(z.store);
      byStore[acct] = (byStore[acct] || 0) + z.value;
    }
    journal("Staff food · " + person.name + " · " + MEAL_LABEL[meal], [
      [5040, cost],
      ...Object.entries(byStore).map(([acct, value]) => [+acct, -value]),
    ]);
  }
  const timeLabel = localStamp(at).slice(11, 16);
  const rec = {
    id: (s.staffFoodServes.at(-1)?.id || 0) + 1,
    date,
    time: new Date(at).toISOString(),
    timeLabel,
    actor: user,
    person: person.id,
    name: person.name,
    employeeName: person.name,
    meal,
    mealLabel: MEAL_LABEL[meal],
    product: product.id,
    productName: product.name,
    recipe: product.recipe,
    used,
    cost,
    line: slipLine(person.name, meal, product.name, timeLabel, date),
  };
  s.staffFoodServes.push(rec);
  return { detail: rec.line, serve: rec, reprint: false };
}

function reprint(ctx) {
  return serve({ ...ctx, c: { ...ctx.c, reprint: true } });
}

function postRows(s, at = Date.now()) {
  init(s);
  const date = localDate(at);
  const meal = currentMeal(s, at);
  const product = meal ? programmedProduct(s, date, meal) : null;
  return {
    date,
    meal,
    mealLabel: meal ? MEAL_LABEL[meal] : "Closed",
    product: product ? { id: product.id, name: product.name, recipe: product.recipe, recipeInputs: product.recipeInputs || [] } : null,
    times: s.staffFoodTimes,
    employees: (s.people || []).map((p) => {
      const gate = eligibility(s, p, date, meal, at);
      const served = meal ? servesOn(s, p.id, date).find((x) => x.meal === meal) : null;
      return {
        id: p.id, name: p.name, code: p.code || "", status: gate.status, ready: gate.ok,
        taken: gate.status === "Taken", slip: served?.line || "",
        productName: served?.productName || product?.name || "",
        mealLabel: MEAL_LABEL[meal] || "",
        timeLabel: served?.timeLabel || localStamp(at).slice(11, 16),
        date,
      };
    }),
  };
}

function analysis(s, from, to) {
  init(s);
  const start = from || localDate();
  const end = to || start;
  const serves = (s.staffFoodServes || []).filter((x) => x.date >= start && x.date <= end);
  const byMeal = { breakfast: 0, lunch: 0, dinner: 0 };
  const byDish = {};
  let cost = 0;
  for (const row of serves) {
    byMeal[row.meal] = (byMeal[row.meal] || 0) + 1;
    byDish[row.productName] = (byDish[row.productName] || 0) + 1;
    cost += row.cost || 0;
  }
  const today = localDate();
  const meal = currentMeal(s);
  const employees = (s.people || []).map((p) => {
    const limit = ensureLimit(s, p.id);
    const takenToday = servesOn(s, p.id, today).length;
    const takenWeek = servesInWeek(s, p.id, today).length;
    const dayCap = dayLimit(limit, today);
    const gate = eligibility(s, p, today, meal);
    return {
      id: p.id,
      name: p.name,
      enabled: limit.enabled,
      perDay: limit.perDay,
      perWeek: limit.perWeek,
      days: limit.days,
      takenToday,
      takenWeek,
      remainingToday: Math.max(0, dayCap - takenToday),
      remainingWeek: Math.max(0, limit.perWeek - takenWeek),
      status: gate.status,
      history: serves.filter((x) => x.person === p.id),
    };
  });
  const remainingDemand = {};
  if (meal) {
    const product = programmedProduct(s, today, meal);
    const ready = employees.filter((e) => e.status === "Ready").length;
    if (product) {
      for (const [item, q] of product.recipe) {
        remainingDemand[item] = (remainingDemand[item] || 0) + Math.round(q) * ready;
      }
    }
  }
  const stock = Object.entries(remainingDemand).map(([item, need]) => {
    const row = (s.stock || []).find((i) => i.id === +item);
    return { item: +item, name: row?.name || "", store: row?.store || "", onHand: row?.q || 0, need, unit: row?.unit || "" };
  });
  return {
    from: start,
    to: end,
    served: serves.length,
    cost,
    byMeal,
    byDish,
    employees,
    blocked: employees.filter((e) => !["Ready", "Taken"].includes(e.status)).length,
    unusedQuota: employees.reduce((n, e) => n + e.remainingToday, 0),
    stock,
    serves,
  };
}

function project(s, role, canEdit, canPost, canAnalyze) {
  init(s);
  const post = postRows(s);
  const out = {
    times: s.staffFoodTimes,
    program: s.staffFoodProgram,
    products: (s.staffFoodProducts || []).map((p) => ({
      id: p.id,
      name: p.name,
      active: p.active !== false,
      recipe: p.recipe,
      recipeInputs: p.recipeInputs || [],
      revision: p.revision || 1,
    })),
    post,
    canEdit: !!canEdit,
    canPost: !!canPost,
    canAnalyze: !!canAnalyze,
  };
  if (canEdit || canAnalyze) {
    out.limits = (s.people || []).map((p) => ({ ...ensureLimit(s, p.id), name: p.name, active: p.active !== false }));
  }
  if (canAnalyze) out.analysis = analysis(s);
  if (role === "Staff Kitchen") {
    out.today = {
      date: post.date,
      meals: MEALS.map((meal) => {
        const product = programmedProduct(s, post.date, meal);
        return { meal, label: MEAL_LABEL[meal], product: product ? product.name : "" };
      }),
    };
  }
  return out;
}

module.exports = {
  MEALS,
  MEAL_LABEL,
  init,
  currentMeal,
  saveProduct,
  saveProgram,
  saveLimit,
  serve,
  reprint,
  eligibility,
  project,
  analysis,
  localDate,
  slipLine,
};
