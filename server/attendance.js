// Attendance machines, shifts, lateness calculations and Ethiopian payroll periods.
// Raw punches are append-only. Day results are derived and can always be rebuilt.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const EC = require("../desktop/ui/ethiopian-calendar.js");
const workSchedule = require("./work-schedule");

const EAT_OFFSET_MS = 3 * 3600000;
const DAY_MS = 86400000;
const pad = (n) => String(n).padStart(2, "0");
const addDays = (iso, days) =>
  new Date(Date.parse(iso + "T00:00:00Z") + days * DAY_MS)
    .toISOString()
    .slice(0, 10);
const localStampOf = (iso) =>
  new Date(Date.parse(iso) + EAT_OFFSET_MS).toISOString().slice(0, 19);
const localDateOf = (iso) => localStampOf(iso).slice(0, 10);
const todayLocal = () => localDateOf(new Date().toISOString());
const localMsFromLocal = (localAt) =>
  Date.parse(normalizeLocal(localAt).replace(" ", "T") + "Z");
const nowLocalMinutes = () => {
  const t = localStampOf(new Date().toISOString());
  return +t.slice(11, 13) * 60 + +t.slice(14, 16);
};
function normalizeLocal(value) {
  const m =
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/.exec(
      String(value || "").trim(),
    );
  if (!m) return null;
  const s = m[1] + "-" + m[2] + "-" + m[3] + "T" + m[4] + ":" + m[5] + ":" + (m[6] || "00");
  return new Date(s + "Z").toISOString().slice(0, 19) === s ? s : null;
}
function localToUtc(localAt) {
  const local = normalizeLocal(localAt);
  return local ? new Date(local + "+03:00").toISOString() : null;
}
function eachDate(from, to, max = 500) {
  const out = [];
  if (!from || !to || from > to) return out;
  let t = Date.parse(from + "T00:00:00Z"),
    last = Date.parse(to + "T00:00:00Z"),
    guard = 0;
  while (t <= last && guard++ < max) {
    out.push(new Date(t).toISOString().slice(0, 10));
    t += DAY_MS;
  }
  return out;
}
const isDate = (v) =>
  /^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) &&
  new Date(v + "T00:00:00Z").toISOString().startsWith(v);
const text = (v, max = 80) => String(v ?? "").trim().slice(0, max);
const bool = (v) => v === true || v === "true" || v === "on" || v === "1" || v === 1;
const clampInt = (v, min, max, fallback = 0) => {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};
function centsFromInput(v, label, zero = true) {
  const raw = String(v ?? "").trim();
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(raw))
    throw Error("Enter " + label + " in ETB with up to two decimals");
  const n = Math.round(Number(raw) * 100);
  if (!zero && n <= 0) throw Error(label + " must be positive");
  return n;
}
const hashSecret = (secret) =>
  crypto.createHash("sha256").update(String(secret)).digest("hex");

const DEFAULT_POLICY = {
  effectiveFrom: "2000-01-01",
  graceLateMinutes: 5,
  graceEarlyMinutes: 0,
  matchBeforeMinutes: 120,
  matchAfterMinutes: 120,
  duplicateSeconds: 60,
  penaltyEnabled: false,
  lateMode: "none",
  lateAmount: 0,
  earlyMode: "none",
  earlyAmount: 0,
  missingMode: "none",
  missingAmount: 0,
  absenceMode: "none",
  absenceAmount: 0,
  maxDeductionPercent: 34,
  discipline: { late: 1, early: 1, missing: 2, absent: 5 },
};

function defaultPolicy(id = 1) {
  return { id, ...structuredClone(DEFAULT_POLICY) };
}

function init(s) {
  s.attendanceConfig ||= {};
  s.attendanceConfig.pagumeMode ||= "separate-prorated";
  if (!["separate-prorated", "separate-full"].includes(s.attendanceConfig.pagumeMode))
    s.attendanceConfig.pagumeMode = "separate-prorated";
  const col = (s.attendanceConfig.collector ||= {});
  col.activePcId ??= null;
  col.pcName ??= "";
  col.epoch ??= 0;
  col.status ||= "Disabled";
  col.agents ||= {};
  col.device ||= null;
  col.lastHeartbeatAt ??= null;
  col.lastSyncAt ??= null;
  col.lastError ??= "";
  col.enabledAt ??= null;
  col.enabledBy ??= null;
  for (const key of [
    "attendanceMappings",
    "attendanceGroups",
    "attendanceShifts",
    "attendanceAssignments",
    "attendancePolicies",
    "attendanceCorrections",
    "attendanceHolidays",
    "attendancePunches",
    "attendanceDays",
  ])
    s[key] ||= [];
  if (!s.attendancePolicies.length) s.attendancePolicies.push(defaultPolicy());
  // Keep derived values private to the server.
  const publicCollector = collectorView(s);
  return publicCollector;
}

function collectorView(s) {
  const c = s.attendanceConfig.collector;
  const active = !!c.activePcId;
  const stale =
    active &&
    c.lastHeartbeatAt &&
    Date.now() - Date.parse(c.lastHeartbeatAt) > 180000;
  const out = {
    activePcId: c.activePcId,
    pcName: c.pcName,
    epoch: c.epoch,
    status: !active ? "Disabled" : !c.lastHeartbeatAt ? "Waiting" : stale ? "Offline" : c.status,
    enabledAt: c.enabledAt,
    enabledBy: c.enabledBy,
    lastHeartbeatAt: c.lastHeartbeatAt,
    lastSyncAt: c.lastSyncAt,
    lastError: c.lastError,
    device: c.device,
    agents: undefined,
  };
  return out;
}

function deviceView(d) {
  if (!d || typeof d !== "object") return null;
  return {
    name: text(d.name, 80) || "Attendance machine",
    driver: text(d.driver, 40),
    model: text(d.model, 80),
    serial: text(d.serial, 80),
    firmware: text(d.firmware, 80),
    userIds: Array.isArray(d.userIds)
      ? d.userIds.map((x) => text(x, 40)).filter(Boolean).slice(0, 500)
      : [],
    clockDriftSeconds: Number.isFinite(Number(d.clockDriftSeconds))
      ? Math.round(Number(d.clockDriftSeconds))
      : null,
    logCount: Number.isFinite(Number(d.logCount)) ? Math.round(Number(d.logCount)) : null,
  };
}

function policyFor(s, date) {
  init(s);
  const list = s.attendancePolicies
    .filter((p) => (p.effectiveFrom || "2000-01-01") <= date)
    .sort((a, b) =>
      String(b.effectiveFrom).localeCompare(String(a.effectiveFrom)) || b.id - a.id,
    );
  const p = list[0] || defaultPolicy(0);
  return { ...DEFAULT_POLICY, ...p, discipline: { ...DEFAULT_POLICY.discipline, ...(p.discipline || {}) } };
}

function normalizePolicy(c, id) {
  const mode = (v, allowed, label) => {
    const x = String(v || "none");
    if (!allowed.includes(x)) throw Error("Choose a valid " + label + " mode");
    return x;
  };
  const raw = (v) => (v === "" || v === undefined || v === null ? "0" : v);
  const lateMode = mode(c.lateMode, ["none", "fixed", "per-minute", "salary-minute"], "late");
  const earlyMode = mode(c.earlyMode, ["none", "fixed", "per-minute", "salary-minute"], "early leave");
  const missingMode = mode(c.missingMode, ["none", "fixed"], "missing punch");
  const absenceMode = mode(c.absenceMode, ["none", "fixed", "deduct-day"], "absence");
  const effectiveFrom = String(c.effectiveFrom || "").slice(0, 10);
  if (!isDate(effectiveFrom)) throw Error("Choose a valid policy effective date");
  const amount = (m, v, label) => {
    if (m === "none" || m === "deduct-day" || (label !== "absence" && m === "salary-minute"))
      return 0;
    return centsFromInput(raw(v), label + " amount", true);
  };
  return {
    id: id || 0,
    effectiveFrom,
    graceLateMinutes: clampInt(c.graceLateMinutes ?? 5, 0, 240, 5),
    graceEarlyMinutes: clampInt(c.graceEarlyMinutes ?? 0, 0, 240, 0),
    matchBeforeMinutes: clampInt(c.matchBeforeMinutes ?? 120, 5, 720, 120),
    matchAfterMinutes: clampInt(c.matchAfterMinutes ?? 120, 5, 720, 120),
    duplicateSeconds: clampInt(c.duplicateSeconds ?? 60, 0, 3600, 60),
    penaltyEnabled: bool(c.penaltyEnabled),
    lateMode,
    lateAmount: amount(lateMode, c.lateAmount, "late"),
    earlyMode,
    earlyAmount: amount(earlyMode, c.earlyAmount, "early leave"),
    missingMode,
    missingAmount: amount(missingMode, c.missingAmount, "missing punch"),
    absenceMode,
    absenceAmount: amount(absenceMode, c.absenceAmount, "absence"),
    maxDeductionPercent: clampInt(c.maxDeductionPercent ?? 34, 0, 100, 34),
    discipline: {
      late: clampInt(c.lateWeight ?? c.discipline?.late ?? 1, 0, 100, 1),
      early: clampInt(c.earlyWeight ?? c.discipline?.early ?? 1, 0, 100, 1),
      missing: clampInt(c.missingWeight ?? c.discipline?.missing ?? 2, 0, 100, 2),
      absent: clampInt(c.absentWeight ?? c.discipline?.absent ?? 5, 0, 100, 5),
    },
  };
}

// ---------------------------------------------------------------------------
// Configuration commands
// ---------------------------------------------------------------------------

function saveShift(s, c) {
  if (c.op === "delete") {
    const id = +c.id;
    if (!s.attendanceShifts.some((x) => x.id === id)) throw Error("Shift not found");
    if (s.attendanceAssignments.some((a) => a.shift === id && (!a.to || a.to >= todayLocal())))
      throw Error("Remove or change current shift assignments before deleting this shift");
    s.attendanceShifts = s.attendanceShifts.filter((x) => x.id !== id);
    recalculate(s, { force: true });
    return "Shift removed";
  }
  const name = text(c.name, 80);
  if (!name) throw Error("Enter a shift name");
  if (s.attendanceShifts.some((x) => x.id !== +c.id && x.name.toLowerCase() === name.toLowerCase()))
    throw Error("A shift with this name already exists");
  let rawSegments = c.segments;
  if (typeof rawSegments === "string") {
    try {
      rawSegments = JSON.parse(rawSegments);
    } catch {
      throw Error("Shift segments are invalid");
    }
  }
  if (!Array.isArray(rawSegments)) rawSegments = [];
  // The desktop form submits four optional IN/OUT pairs.
  if (!rawSegments.length && (c.in1 || c.out1 || c.in2 || c.out2)) {
    rawSegments = [];
    for (let i = 1; i <= 4; i++)
      if (c["in" + i] || c["out" + i])
        rawSegments.push({ start: c["in" + i], end: c["out" + i], days: c.days });
  }
  const segments = rawSegments
    .filter((x) => x && (x.start || x.end))
    .map((x) => {
      const start = String(x.start || "").slice(0, 5),
        end = String(x.end || "").slice(0, 5);
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(start) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(end))
        throw Error("Enter segment times as HH:MM");
      if (start === end) throw Error("A shift segment must have different IN and OUT times");
      const days = [...new Set((Array.isArray(x.days) ? x.days : String(x.days || "").split(","))
        .map(Number)
        .filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))];
      if (!days.length) throw Error("Choose at least one working day for each segment");
      return { start, end, days: days.sort() };
    })
    .sort((a, b) => a.start.localeCompare(b.start) || a.end.localeCompare(b.end));
  if (!segments.length) throw Error("Add at least one IN/OUT segment");
  if (segments.length > 6) throw Error("Use at most six segments per shift");
  let shift;
  if (c.id) {
    shift = s.attendanceShifts.find((x) => x.id === +c.id);
    if (!shift) throw Error("Shift not found");
    Object.assign(shift, { name, segments, active: c.active !== false });
  } else {
    shift = {
      id: (s.attendanceShifts.at(-1)?.id || 0) + 1,
      name,
      segments,
      active: c.active !== false,
    };
    s.attendanceShifts.push(shift);
  }
  recalculate(s, { force: true });
  return name + " · " + segments.length + " segment(s)";
}

function saveGroup(s, c) {
  if (c.op === "delete") {
    const id = +c.id;
    if (s.attendanceAssignments.some((a) => a.targetType === "group" && a.target === id && (!a.to || a.to >= todayLocal())))
      throw Error("Remove current shift assignments for this group before deleting it");
    s.attendanceGroups = s.attendanceGroups.filter((x) => x.id !== id);
    recalculate(s, { force: true });
    return "Group removed";
  }
  const name = text(c.name, 80);
  if (!name) throw Error("Enter a group name");
  if (s.attendanceGroups.some((x) => x.id !== +c.id && x.name.toLowerCase() === name.toLowerCase()))
    throw Error("A group with this name already exists");
  const ids = [...new Set((Array.isArray(c.members) ? c.members : [c.members])
    .flatMap((x) => String(x || "").split(","))
    .map(Number)
    .filter(Boolean))];
  for (const id of ids)
    if (!s.people.some((p) => p.id === id)) throw Error("Choose valid employees for the group");
  const today = todayLocal();
  const memberFrom = c.from ? String(c.from).slice(0, 10) : today;
  if (!isDate(memberFrom)) throw Error("Choose a valid membership start date");
  let group = c.id ? s.attendanceGroups.find((x) => x.id === +c.id) : null;
  if (!group) {
    group = { id: (s.attendanceGroups.at(-1)?.id || 0) + 1, name, members: [] };
    s.attendanceGroups.push(group);
  }
  group.name = name;
  group.members ||= [];
  const current = group.members.filter((m) => (!m.from || m.from <= today) && (!m.to || m.to >= today));
  for (const m of current) {
    if (!ids.includes(m.person)) {
      if (!m.from || m.from < today) m.to = addDays(today, -1);
      else group.members = group.members.filter((x) => x !== m);
    }
  }
  for (const id of ids) {
    if (group.members.some((m) => m.person === id && (!m.from || m.from <= today) && (!m.to || m.to >= today)))
      continue;
    group.members.push({ person: id, from: memberFrom, to: null });
  }
  recalculate(s, { force: true });
  return name + " · " + ids.length + " member(s)";
}

function saveAssignment(s, c) {
  if (c.op === "delete") {
    const id = +c.id;
    if (!s.attendanceAssignments.some((x) => x.id === id)) throw Error("Assignment not found");
    s.attendanceAssignments = s.attendanceAssignments.filter((x) => x.id !== id);
    recalculate(s, { force: true });
    return "Assignment removed";
  }
  const targetType = c.targetType === "group" ? "group" : "person";
  const target = +c.target;
  const shift = s.attendanceShifts.find((x) => x.id === +c.shift);
  if (!shift) throw Error("Choose a shift");
  if (targetType === "person" && !s.people.some((p) => p.id === target))
    throw Error("Choose an employee");
  if (targetType === "group" && !s.attendanceGroups.some((g) => g.id === target))
    throw Error("Choose a group");
  const from = String(c.from || todayLocal()).slice(0, 10);
  const to = c.to ? String(c.to).slice(0, 10) : null;
  if (!isDate(from) || (to && !isDate(to)) || (to && to < from))
    throw Error("Choose a valid effective date range");
  const overlap = s.attendanceAssignments.some(
    (a) =>
      a.id !== +c.id &&
      a.targetType === targetType &&
      a.target === target &&
      a.from <= (to || "9999-12-31") &&
      (a.to || "9999-12-31") >= from,
  );
  if (overlap) throw Error("This employee or group already has a shift in that date range");
  let row;
  if (c.id) {
    row = s.attendanceAssignments.find((x) => x.id === +c.id);
    if (!row) throw Error("Assignment not found");
    Object.assign(row, { targetType, target, shift: shift.id, from, to });
  } else {
    row = {
      id: (s.attendanceAssignments.at(-1)?.id || 0) + 1,
      targetType,
      target,
      shift: shift.id,
      from,
      to,
    };
    s.attendanceAssignments.push(row);
  }
  recalculate(s, { force: true });
  return shift.name + " · " + from + (to ? " to " + to : " onward");
}

function saveMapping(s, c) {
  if (c.op === "delete") {
    const id = +c.id;
    if (!s.attendanceMappings.some((x) => x.id === id)) throw Error("Mapping not found");
    s.attendanceMappings = s.attendanceMappings.filter((x) => x.id !== id);
    recalculate(s, { force: true });
    return "Mapping removed";
  }
  const person = s.people.find((p) => p.id === +c.person);
  if (!person) throw Error("Choose an employee");
  const deviceUserId = text(c.deviceUserId, 40);
  if (!deviceUserId || /\s/.test(deviceUserId))
    throw Error("Enter the device user/enrollment number without spaces");
  const from = String(c.from || "2000-01-01").slice(0, 10);
  const to = c.to ? String(c.to).slice(0, 10) : null;
  if (!isDate(from) || (to && (!isDate(to) || to < from)))
    throw Error("Choose a valid mapping date range");
  const overlap = s.attendanceMappings.some(
    (m) =>
      m.id !== +c.id &&
      m.deviceUserId === deviceUserId &&
      (m.from || "2000-01-01") <= (to || "9999-12-31") &&
      (m.to || "9999-12-31") >= from,
  );
  if (overlap) throw Error("That device user number is already mapped in this date range");
  if (c.id) {
    const m = s.attendanceMappings.find((x) => x.id === +c.id);
    if (!m) throw Error("Mapping not found");
    Object.assign(m, { person: person.id, personName: person.name, deviceUserId, from, to });
  } else {
    s.attendanceMappings.push({
      id: (s.attendanceMappings.at(-1)?.id || 0) + 1,
      person: person.id,
      personName: person.name,
      deviceUserId,
      from,
      to,
    });
  }
  recalculate(s, { force: true });
  return person.name + " ↔ device user " + deviceUserId;
}

function savePolicy(s, c) {
  let id = c.id ? +c.id : 0;
  const effectiveFrom = String(c.effectiveFrom || "").slice(0, 10);
  if (!id && isDate(effectiveFrom)) {
    const same = s.attendancePolicies.find((p) => p.effectiveFrom === effectiveFrom);
    if (same) id = same.id;
  }
  const policy = normalizePolicy(c, id);
  const duplicate = s.attendancePolicies.find(
    (p) => p.id !== id && p.effectiveFrom === policy.effectiveFrom,
  );
  if (duplicate) throw Error("A policy already takes effect on that date");
  if (id) {
    const current = s.attendancePolicies.find((p) => p.id === id);
    if (!current) throw Error("Policy version not found");
    Object.assign(current, policy);
  } else {
    policy.id = (s.attendancePolicies.at(-1)?.id || 0) + 1;
    s.attendancePolicies.push(policy);
  }
  s.attendancePolicies.sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom) || a.id - b.id);
  if (c.pagumeMode) {
    if (!["separate-prorated", "separate-full"].includes(c.pagumeMode))
      throw Error("Choose a valid Pagume payroll treatment");
    s.attendanceConfig.pagumeMode = c.pagumeMode;
  }
  recalculate(s, { force: true });
  return "Effective " + policy.effectiveFrom + (policy.penaltyEnabled ? " · penalties on" : " · penalties off");
}

function saveCorrection(s, c, actor) {
  const person = s.people.find((p) => p.id === +c.person);
  if (!person) throw Error("Choose an employee");
  const localAt = normalizeLocal(c.localAt);
  if (!localAt) throw Error("Choose a valid punch date and time");
  const reason = text(c.reason, 200);
  if (!reason) throw Error("Enter a reason for the correction");
  s.attendanceCorrections.push({
    id: (s.attendanceCorrections.at(-1)?.id || 0) + 1,
    person: person.id,
    personName: person.name,
    localAt,
    reason,
    actor,
    at: new Date().toISOString(),
  });
  recalculate(s, { force: true });
  return person.name + " · " + localAt.replace("T", " ") + " · " + reason;
}

function saveHoliday(s, c) {
  const dateValue = String(c.holidayDate || c.holiday || c.date || "").slice(0, 10);
  if (c.op === "delete") {
    if (!isDate(dateValue)) throw Error("Choose a holiday date");
    s.attendanceHolidays = s.attendanceHolidays.filter((x) => x.date !== dateValue);
    recalculate(s, { force: true });
    return "Holiday removed";
  }
  const date = dateValue;
  if (!isDate(date)) throw Error("Choose a holiday date");
  const label = text(c.name, 80) || "Holiday";
  const existing = s.attendanceHolidays.find((x) => x.date === date);
  if (existing) existing.name = label;
  else s.attendanceHolidays.push({ date, name: label });
  s.attendanceHolidays.sort((a, b) => a.date.localeCompare(b.date));
  recalculate(s, { force: true });
  return date + " · " + label;
}

function collectorEnable(s, c, user) {
  const col = s.attendanceConfig.collector;
  const pcId = text(c.pcId, 64);
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(pcId)) throw Error("Invalid attendance computer ID");
  const secretHash = String(c.secretHash || "");
  if (!/^[a-f0-9]{64}$/.test(secretHash)) throw Error("Invalid attendance computer credential");
  const pcName = text(c.pcName, 80) || "Windows PC";
  const previous = col.activePcId;
  col.epoch = (col.epoch || 0) + 1;
  col.activePcId = pcId;
  col.pcName = pcName;
  col.agents = { [pcId]: { secretHash } };
  col.status = "Waiting";
  col.enabledAt = new Date().toISOString();
  col.enabledBy = user;
  col.lastHeartbeatAt = null;
  col.lastSyncAt = null;
  col.lastError = "";
  if (c.device) col.device = deviceView(c.device);
  return (
    pcName +
    " is now the attendance computer" +
    (previous && previous !== pcId ? " · previous computer revoked" : "")
  );
}

function collectorDisable(s, c) {
  const col = s.attendanceConfig.collector;
  const who = col.pcName || "Attendance computer";
  col.epoch = (col.epoch || 0) + 1;
  col.activePcId = null;
  col.pcName = "";
  col.agents = {};
  col.status = "Disabled";
  col.lastError = "";
  return "Disabled · " + who;
}

// ---------------------------------------------------------------------------
// Device ingestion
// ---------------------------------------------------------------------------

function normalizeIncomingPunch(p, col) {
  if (!p || typeof p !== "object") throw Error("Invalid punch");
  const deviceUserId = text(p.deviceUserId ?? p.userId ?? p.enrollNumber, 40);
  if (!deviceUserId || /\s/.test(deviceUserId)) throw Error("Punch has no device user number");
  let atUtc = null,
    localAt = null;
  if (p.atUtc) {
    const t = Date.parse(p.atUtc);
    if (!Number.isFinite(t)) throw Error("Punch has an invalid UTC time");
    atUtc = new Date(t).toISOString();
    localAt = localStampOf(atUtc);
  } else {
    localAt = normalizeLocal(p.localAt || p.at);
    if (!localAt) throw Error("Punch has an invalid local time");
    atUtc = localToUtc(localAt);
  }
  const verifyMode = text(p.verifyMode ?? p.verify ?? "", 16);
  const inOutMode = text(p.inOutMode ?? p.inOut ?? "", 16);
  const status = text(p.status ?? verifyMode, 24);
  const deviceId = text(col.device?.serial || p.deviceId || "default", 80).toLowerCase();
  const dedupeKey = crypto
    .createHash("sha256")
    .update([deviceId, deviceUserId, localAt, status, verifyMode, inOutMode].join("|"))
    .digest("hex");
  return {
    dedupeKey,
    clientId: text(p.eventId ?? p.clientId ?? "", 160),
    deviceId,
    deviceUserId,
    atUtc,
    localAt,
    localDate: localAt.slice(0, 10),
    localTime: localAt.slice(11, 19),
    status,
    verifyMode,
    inOutMode,
    source: text(p.source, 30) || "fkattend",
  };
}

function ingest(s, punches, col) {
  if (!Array.isArray(punches)) throw Error("Punch batch must be an array");
  if (punches.length > 1500) throw Error("Send at most 1500 punches per batch");
  const existing = new Set(s.attendancePunches.map((p) => p.dedupeKey));
  const acceptedClientIds = [],
    rejected = [];
  let accepted = 0,
    duplicates = 0;
  const receivedAt = new Date().toISOString();
  for (const raw of punches) {
    const clientId = text(raw?.eventId ?? raw?.clientId ?? "", 160);
    try {
      const p = normalizeIncomingPunch(raw, col);
      if (existing.has(p.dedupeKey)) {
        duplicates++;
        if (clientId) acceptedClientIds.push(clientId);
        continue;
      }
      existing.add(p.dedupeKey);
      const row = {
        id: (s.attendancePunches.at(-1)?.id || 0) + 1,
        ...p,
        receivedAt,
        collectorPcId: col.activePcId,
        epoch: col.epoch,
      };
      s.attendancePunches.push(row);
      accepted++;
      if (clientId) acceptedClientIds.push(clientId);
    } catch (e) {
      rejected.push({ eventId: clientId, error: e.message });
    }
  }
  return { accepted, duplicates, acceptedClientIds, rejected };
}

function agent(s, c) {
  init(s);
  const col = s.attendanceConfig.collector;
  const pcId = text(c.pcId, 64);
  if (!col.activePcId || col.activePcId !== pcId || !col.agents?.[pcId])
    throw Error("Attendance collector is not active on this PC");
  const expected = col.agents[pcId].secretHash;
  const got = hashSecret(c.secret || "");
  if (
    expected.length !== got.length ||
    !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(got))
  )
    throw Error("Attendance agent credentials are invalid");
  const now = new Date().toISOString();
  col.lastHeartbeatAt = now;
  if (c.device) {
    const clean = deviceView(c.device);
    col.device = { ...(col.device || {}), ...clean };
  }
  const result = {
    ok: true,
    active: true,
    epoch: col.epoch,
    pcName: col.pcName,
    accepted: 0,
    duplicates: 0,
    acceptedClientIds: [],
    rejected: [],
  };
  if (Array.isArray(c.punches) && c.punches.length) {
    const out = ingest(s, c.punches, col);
    Object.assign(result, out);
    if (out.accepted) recalculate(s, { force: false });
  }
  col.lastSyncAt = now;
  col.status = "Connected";
  col.lastError = result.rejected.length
    ? "Rejected " + result.rejected.length + " invalid punch(es): " + result.rejected[0].error
    : "";
  result.changed = result.accepted > 0 || (c.device && !!c.deviceChanged);
  result.version = s.version;
  return result;
}

// ---------------------------------------------------------------------------
// Calculation engine
// ---------------------------------------------------------------------------

function mappingForDate(s, deviceUserId, date) {
  return (
    s.attendanceMappings
      .filter(
        (m) =>
          m.deviceUserId === deviceUserId &&
          (m.from || "2000-01-01") <= date &&
          (!m.to || m.to >= date),
      )
      .sort((a, b) => String(b.from || "").localeCompare(String(a.from || "")) || b.id - a.id)[0] ||
    null
  );
}

function groupMemberActive(group, person, date) {
  return (group.members || []).some(
    (m) => m.person === person && (!m.from || m.from <= date) && (!m.to || m.to >= date),
  );
}

function resolveShift(s, person, date) {
  // A personal work calendar/time schedule overrides the shared shift templates.
  const personal = workSchedule.attendanceShift(s, person, date);
  if (personal) return { shift: personal, source: "Employee schedule" };
  const direct = s.attendanceAssignments
    .filter(
      (a) =>
        a.targetType === "person" &&
        a.target === person &&
        a.from <= date &&
        (!a.to || a.to >= date),
    )
    .sort((a, b) => String(b.from).localeCompare(String(a.from)) || b.id - a.id);
  if (direct.length) {
    const shift = s.attendanceShifts.find((x) => x.id === direct[0].shift);
    if (shift && shift.active !== false) return { shift, source: "Employee" };
    return null;
  }
  const groupIds = s.attendanceGroups
    .filter((g) => groupMemberActive(g, person, date))
    .map((g) => g.id);
  const rows = s.attendanceAssignments
    .filter(
      (a) =>
        a.targetType === "group" &&
        groupIds.includes(a.target) &&
        a.from <= date &&
        (!a.to || a.to >= date),
    )
    .sort((a, b) => String(b.from).localeCompare(String(a.from)) || b.id - a.id);
  const shiftIds = [...new Set(rows.map((a) => a.shift))];
  if (shiftIds.length > 1)
    return { conflict: true, shiftIds, source: "Group" };
  if (!shiftIds.length) return null;
  const shift = s.attendanceShifts.find((x) => x.id === shiftIds[0]);
  if (!shift || shift.active === false) return null;
  return { shift, source: "Group" };
}

function leaveFor(s, person, date) {
  return (
    (s.leaves || []).find(
      (l) =>
        l.person === person &&
        l.state === "Approved" &&
        l.from <= date &&
        l.to >= date,
    ) || null
  );
}

function buildPunches(s, from, to) {
  const low = addDays(from, -1),
    high = addDays(to, 1);
  const list = [];
  for (const raw of s.attendancePunches) {
    const localDate = raw.localAt.slice(0, 10);
    if (localDate < low || localDate > high) continue;
    const map = mappingForDate(s, raw.deviceUserId, localDate);
    if (!map) continue;
    list.push({
      id: "raw:" + raw.id,
      person: map.person,
      localMs: localMsFromLocal(raw.localAt),
      localDate,
      source: raw.source || "device",
    });
  }
  for (const [i, m] of (s.attendance || []).entries()) {
    if (!m.person || !m.time) continue;
    const localAt = localStampOf(m.time),
      localDate = localAt.slice(0, 10);
    if (localDate < low || localDate > high) continue;
    list.push({
      id: "manual:" + i,
      person: m.person,
      localMs: localMsFromLocal(localAt),
      localDate,
      source: "manual",
    });
  }
  for (const c of s.attendanceCorrections) {
    const localDate = c.localAt.slice(0, 10);
    if (localDate < low || localDate > high) continue;
    list.push({
      id: "correction:" + c.id,
      person: c.person,
      localMs: localMsFromLocal(c.localAt),
      localDate,
      source: "correction",
    });
  }
  return list;
}

function moneyFor(minutes, mode, amount, salary, scheduledMinutes) {
  if (!minutes || minutes <= 0 || mode === "none") return 0;
  if (mode === "fixed") return Math.max(0, Math.round(amount || 0));
  if (mode === "per-minute") return Math.max(0, Math.round((amount || 0) * minutes));
  if (mode === "salary-minute") {
    if (!(salary > 0) || !(scheduledMinutes > 0)) return 0;
    return Math.max(0, Math.round(((salary / 30) / scheduledMinutes) * minutes));
  }
  return 0;
}

function emptyDay(person, date, policy) {
  return {
    person: person.id,
    personName: person.name,
    date,
    weekday: new Date(date + "T00:00:00Z").getUTCDay(),
    shiftId: null,
    shiftName: "",
    expectedSegments: 0,
    workedSegments: 0,
    scheduledMinutes: 0,
    workedMinutes: 0,
    lateMinutes: 0,
    earlyMinutes: 0,
    overtimeMinutes: 0,
    missingPunches: 0,
    absentDays: 0,
    unpaidAbsenceDays: 0,
    extraPunches: 0,
    status: "No schedule",
    leaveType: "",
    issues: [],
    segments: [],
    deductionLines: [],
    deduction: 0,
    policyId: policy.id,
  };
}

function calculateRange(s, from, to, options = {}) {
  init(s);
  if (!isDate(from) || !isDate(to) || from > to) return [];
  const dates = eachDate(from, to);
  if (!dates.length) return [];
  const people = s.people || [];
  const personById = new Map(people.map((p) => [p.id, p]));
  const policyByDate = new Map(dates.map((d) => [d, policyFor(s, d)]));
  const holidayByDate = new Map((s.attendanceHolidays || []).map((h) => [h.date, h]));

  // Expand expected boundary slots.
  const slots = [];
  const shiftInfo = new Map();
  for (const date of dates) {
    for (const p of people) {
      const res = resolveShift(s, p.id, date);
      shiftInfo.set(p.id + "|" + date, res);
      if (!res || !res.shift) continue;
      const wd = new Date(date + "T00:00:00Z").getUTCDay();
      const segs = (res.shift.segments || [])
        .filter((seg) => (seg.days || []).includes(wd))
        .slice()
        .sort((a, b) => a.start.localeCompare(b.start) || a.end.localeCompare(b.end));
      if (!segs.length) continue;
      const base = Date.parse(date + "T00:00:00Z");
      let prevEnd = -1;
      segs.forEach((seg, idx) => {
        const [sh, sm] = seg.start.split(":").map(Number);
        const [eh, em] = seg.end.split(":").map(Number);
        const startMin = sh * 60 + sm;
        let endMin = eh * 60 + em;
        if (endMin <= startMin || endMin <= prevEnd) endMin += 1440;
        prevEnd = endMin;
        const meta = {
          id: p.id + "|" + date + "|" + idx,
          person: p.id,
          date,
          index: idx,
          startMin,
          endMin,
          slotIn: base + startMin * 60000,
          slotOut: base + endMin * 60000,
        };
        slots.push({ ...meta, id: meta.id + "|In", type: "In", slotMs: meta.slotIn });
        slots.push({ ...meta, id: meta.id + "|Out", type: "Out", slotMs: meta.slotOut });
      });
    }
  }

  // Punches and duplicate collapse per employee.
  const rawPunches = buildPunches(s, from, to);
  const byPerson = new Map();
  for (const punch of rawPunches) {
    if (!byPerson.has(punch.person)) byPerson.set(punch.person, []);
    byPerson.get(punch.person).push(punch);
  }
  const collapsed = [];
  for (const [person, list] of byPerson) {
    list.sort((a, b) => a.localMs - b.localMs || a.id.localeCompare(b.id));
    let previous = null;
    for (const p of list) {
      const date = new Date(p.localMs).toISOString().slice(0, 10);
      const policy = policyByDate.get(date) || policyFor(s, date);
      const dupMs = Math.max(0, policy.duplicateSeconds || 0) * 1000;
      if (previous && previous.person === person && p.localMs - previous.localMs <= dupMs)
        continue;
      collapsed.push(p);
      previous = p;
    }
  }

  // Match punches to scheduled slots from nearest to farthest.
  const candidates = [];
  for (const slot of slots) {
    const policy = policyByDate.get(slot.date);
    const beforeMs = policy.matchBeforeMinutes * 60000,
      afterMs = policy.matchAfterMinutes * 60000;
    for (const punch of collapsed) {
      if (punch.person !== slot.person) continue;
      const delta = punch.localMs - slot.slotMs;
      if (delta < -beforeMs || delta > afterMs) continue;
      candidates.push({ slot, punch, distance: Math.abs(delta) });
    }
  }
  candidates.sort(
    (a, b) =>
      a.distance - b.distance ||
      a.slot.slotMs - b.slot.slotMs ||
      a.slot.type.localeCompare(b.slot.type) ||
      a.punch.localMs - b.punch.localMs ||
      a.punch.id.localeCompare(b.punch.id),
  );
  const filled = new Map(),
    usedPunch = new Set();
  for (const c of candidates) {
    if (filled.has(c.slot.id) || usedPunch.has(c.punch.id)) continue;
    filled.set(c.slot.id, c.punch);
    usedPunch.add(c.punch.id);
  }
  const extraByKey = new Map();
  for (const p of collapsed) {
    if (usedPunch.has(p.id)) continue;
    const key = p.person + "|" + p.localDate;
    if (!extraByKey.has(key)) extraByKey.set(key, []);
    extraByKey.get(key).push(p);
  }

  const results = [];
  const addResult = (r) => {
    if (r) results.push(r);
  };
  const today = todayLocal();
  const currentMinute = nowLocalMinutes();

  for (const date of dates) {
    const policy = policyByDate.get(date);
    const holiday = holidayByDate.get(date);
    for (const person of people) {
      const info = shiftInfo.get(person.id + "|" + date);
      const key = person.id + "|" + date;
      const extras = extraByKey.get(key) || [];
      if (info?.conflict) {
        const r = emptyDay(person, date, policy);
        r.status = "Conflict";
        r.issues.push(
          "Multiple group shifts apply (" + info.shiftIds.join(", ") + "). Assign an employee shift.",
        );
        r.extraPunches = extras.length;
        addResult(r);
        continue;
      }
      if (!info || !info.shift) {
        if (extras.length) {
          const r = emptyDay(person, date, policy);
          r.extraPunches = extras.length;
          r.status = "No schedule";
          r.issues.push("Punch recorded without an assigned shift");
          addResult(r);
        }
        continue;
      }
      const wd = new Date(date + "T00:00:00Z").getUTCDay();
      const segments = (info.shift.segments || [])
        .filter((seg) => (seg.days || []).includes(wd))
        .slice()
        .sort((a, b) => a.start.localeCompare(b.start) || a.end.localeCompare(b.end));
      if (!segments.length || holiday) {
        if (extras.length) {
          const r = emptyDay(person, date, policy);
          r.shiftId = info.shift.id;
          r.shiftName = info.shift.name;
          r.extraPunches = extras.length;
          r.status = holiday ? "Off · holiday work" : "Off";
          r.issues.push(holiday ? "Worked on holiday " + holiday.name : "Punch recorded on a weekly off day");
          addResult(r);
        }
        continue;
      }

      // Do not invent absence for today's shift before it can have finished.
      const base = Date.parse(date + "T00:00:00Z");
      let prevEnd = -1;
      const expanded = [];
      for (const seg of segments) {
        const [sh, sm] = seg.start.split(":").map(Number);
        const [eh, em] = seg.end.split(":").map(Number);
        const startMin = sh * 60 + sm;
        let endMin = eh * 60 + em;
        if (endMin <= startMin || endMin <= prevEnd) endMin += 1440;
        prevEnd = endMin;
        expanded.push({ startMin, endMin });
      }
      const lastEndMin = expanded.at(-1).endMin;
      const dayPunches = collapsed.filter(
        (p) => p.person === person.id && p.localDate === date,
      );
      if (
        options.suppressOpenToday &&
        date === today &&
        currentMinute < lastEndMin + policy.matchAfterMinutes &&
        !dayPunches.length
      )
        continue;

      const r = emptyDay(person, date, policy);
      r.shiftId = info.shift.id;
      r.shiftName = info.shift.name;
      r.expectedSegments = expanded.length;
      r.scheduledMinutes = expanded.reduce((n, x) => n + (x.endMin - x.startMin), 0);
      const leave = leaveFor(s, person.id, date);
      const graceLateMs = policy.graceLateMinutes * 60000,
        graceEarlyMs = policy.graceEarlyMinutes * 60000;
      let totalIn = 0,
        totalOut = 0,
        totalPunches = 0,
        bothMissingSegments = 0,
        workedSegments = 0;
      expanded.forEach((seg, idx) => {
        const inPunch = filled.get(person.id + "|" + date + "|" + idx + "|In");
        const outPunch = filled.get(person.id + "|" + date + "|" + idx + "|Out");
        totalIn += inPunch ? 1 : 0;
        totalOut += outPunch ? 1 : 0;
        totalPunches += (inPunch ? 1 : 0) + (outPunch ? 1 : 0);
        const slotInMs = base + seg.startMin * 60000;
        const slotOutMs = base + seg.endMin * 60000;
        const segment = {
          start: pad(Math.floor(seg.startMin / 60) % 24) + ":" + pad(seg.startMin % 60),
          end: pad(Math.floor(seg.endMin / 60) % 24) + ":" + pad(seg.endMin % 60),
          inLocal: inPunch ? new Date(inPunch.localMs).toISOString().slice(0, 19) : null,
          outLocal: outPunch ? new Date(outPunch.localMs).toISOString().slice(0, 19) : null,
          workedMinutes: 0,
          lateMinutes: 0,
          earlyMinutes: 0,
          overtimeMinutes: 0,
        };
        if (!inPunch && !outPunch) {
          bothMissingSegments++;
        } else if (!inPunch || !outPunch) {
          if (inPunch) {
            segment.lateMinutes = Math.max(
              0,
              Math.floor((inPunch.localMs - slotInMs - graceLateMs) / 60000),
            );
          }
          if (outPunch) {
            segment.earlyMinutes = Math.max(
              0,
              Math.floor((slotOutMs - outPunch.localMs - graceEarlyMs) / 60000),
            );
          }
        } else if (outPunch.localMs < inPunch.localMs) {
          r.issues.push("OUT punch is before IN punch for segment " + (idx + 1));
        } else {
          workedSegments++;
          if(s.dailyConfig)segment.businessHours=require("./business").split(inPunch.localMs-10800000,outPunch.localMs-10800000,s.dailyConfig.cutoff);
          segment.workedMinutes = Math.floor((outPunch.localMs - inPunch.localMs) / 60000);
          segment.lateMinutes = Math.max(
            0,
            Math.floor((inPunch.localMs - slotInMs - graceLateMs) / 60000),
          );
          segment.earlyMinutes = Math.max(
            0,
            Math.floor((slotOutMs - outPunch.localMs - graceEarlyMs) / 60000),
          );
          segment.overtimeMinutes = Math.max(
            0,
            Math.floor((outPunch.localMs - slotOutMs) / 60000),
          );
        }
        r.workedMinutes += segment.workedMinutes;
        r.lateMinutes += segment.lateMinutes;
        r.earlyMinutes += segment.earlyMinutes;
        r.overtimeMinutes += segment.overtimeMinutes;
        r.segments.push(segment);
      });

      // Approved leave suppresses absence and penalties when no work was recorded.
      if (leave && totalPunches === 0) {
        r.status = "Leave";
        r.leaveType = leave.type;
        r.workedSegments = 0;
        r.lateMinutes = 0;
        r.earlyMinutes = 0;
        r.overtimeMinutes = 0;
        r.workedMinutes = 0;
        r.missingPunches = 0;
        r.absentDays = 0;
        addResult(r);
        continue;
      }
      if (leave && totalPunches > 0) r.issues.push("Worked during approved " + leave.type.toLowerCase() + " leave");
      r.workedSegments = workedSegments;
      if (totalPunches === 0) {
        r.absentDays = 1;
        r.missingPunches = 0;
        r.issues.push("Absent · no punches");
      } else {
        r.missingPunches = expanded.length * 2 - totalPunches;
        // Every unfilled slot counts as a missing punch; a full day with no
        // punches is handled as absence above.
        if (bothMissingSegments && totalPunches > 0)
          r.issues.push(bothMissingSegments + " segment(s) missing both punches");
        if (r.missingPunches) r.issues.push(r.missingPunches + " missing punch(es)");
      }
      if (r.workedSegments === 0 && totalPunches > 0) r.status = "Missing punch";
      else if (r.absentDays) r.status = "Absent";
      else if (r.missingPunches) r.status = "Missing punch";
      else if (r.lateMinutes && r.earlyMinutes) r.status = "Late & early";
      else if (r.lateMinutes) r.status = "Late";
      else if (r.earlyMinutes) r.status = "Early leave";
      else r.status = "Present";
      if (extras.length) {
        r.extraPunches = extras.length;
        r.issues.push(extras.length + " unscheduled punch(es)");
      }

      // Unpaid absence days and monetary penalty lines.
      if (policy.absenceMode === "deduct-day" && r.absentDays > 0)
        r.unpaidAbsenceDays = r.absentDays;
      if (policy.penaltyEnabled) {
        const addLine = (type, qtyValue, unitLabel, amount) => {
          if (amount > 0)
            r.deductionLines.push({
              date,
              type,
              quantity: qtyValue,
              unit: unitLabel,
              amount: Math.round(amount),
            });
        };
        addLine(
          "Late arrival",
          r.lateMinutes,
          "min",
          moneyFor(r.lateMinutes, policy.lateMode, policy.lateAmount, person.salary || 0, r.scheduledMinutes),
        );
        addLine(
          "Early leave",
          r.earlyMinutes,
          "min",
          moneyFor(r.earlyMinutes, policy.earlyMode, policy.earlyAmount, person.salary || 0, r.scheduledMinutes),
        );
        if (r.missingPunches > 0 && policy.missingMode === "fixed")
          addLine("Missing punch", r.missingPunches, "punch", policy.missingAmount * r.missingPunches);
        if (r.absentDays > 0 && policy.absenceMode === "fixed")
          addLine("Absence", r.absentDays, "day", policy.absenceAmount * r.absentDays);
        r.deduction = r.deductionLines.reduce((n, l) => n + l.amount, 0);
      }
      if (r.segments.length) r.segments = r.segments;
      addResult(r);
    }
  }
  return results;
}

function earliestConfigDate(s) {
  const candidates = [];
  for (const a of s.attendanceAssignments) candidates.push(a.from);
  for (const p of s.attendancePunches) if (p.localAt) candidates.push(p.localAt.slice(0, 10));
  for (const c of s.attendanceCorrections) candidates.push(c.localAt.slice(0, 10));
  for (const l of s.leaves || []) if (l.state === "Approved") candidates.push(l.from);
  const sorted = candidates.filter(isDate).sort();
  return sorted[0] || addDays(todayLocal(), -60);
}

function recalculate(s, opts = {}) {
  init(s);
  const today = todayLocal();
  const punchDates = s.attendancePunches.map((p) => p.localAt.slice(0, 10)).filter(isDate).sort();
  const start = opts.from || earliestConfigDate(s);
  const maxPunch = punchDates.at(-1);
  const end = opts.to || (maxPunch && maxPunch > addDays(today, 1) ? maxPunch : addDays(today, 1));
  // Avoid unbounded first-time computations for very old devices; 400 days is
  // more than a full Ethiopian payroll year plus history.
  let from = start;
  const minFrom = addDays(today, -400);
  if (from < minFrom) from = minFrom;
  const fresh = calculateRange(s, from, end, { suppressOpenToday: false });
  s.attendanceDays = (s.attendanceDays || [])
    .filter((d) => d.date < from || d.date > end)
    .concat(fresh)
    .sort((a, b) => b.date.localeCompare(a.date) || a.person - b.person);
  return fresh;
}

// ---------------------------------------------------------------------------
// Ethiopian payroll periods and summaries
// ---------------------------------------------------------------------------

function parsePeriod(value) {
  const raw = String(value || "").trim();
  let m = /^ET-(\d{4})-(\d{2})$/.exec(raw);
  if (m) {
    const year = +m[1],
      month = +m[2];
    if (year < 1900 || year > 2200 || month < 1 || month > 13)
      throw Error("Choose a valid Ethiopian payroll month");
    const days = EC.daysInMonth(year, month);
    const start = EC.fromEthiopian(year, month, 1);
    const end = addDays(start, days - 1);
    return {
      key: raw,
      calendar: "Ethiopian",
      year,
      month,
      days,
      start,
      end,
      label: EC.MONTHS[month - 1] + " " + year + " EC",
      labelWithDays: EC.MONTHS[month - 1] + " " + year + " EC · " + days + " day" + (days === 1 ? "" : "s"),
    };
  }
  m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(raw);
  if (!m) throw Error("Choose the payroll month");
  const year = +m[1],
    month = +m[2];
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const start = raw + "-01";
  const end = raw + "-" + pad(days);
  return {
    key: raw,
    calendar: "Gregorian",
    year,
    month,
    days,
    start,
    end,
    label: new Date(Date.UTC(year, month - 1, 1)).toLocaleString("en-US", {
      month: "long",
      year: "numeric",
      timeZone: "UTC",
    }),
    labelWithDays: raw + " · " + days + " days",
  };
}

function payrollRange(row) {
  if (isDate(row.periodStart) && isDate(row.periodEnd))
    return { start: row.periodStart, end: row.periodEnd };
  try {
    const p = parsePeriod(row.period);
    return { start: p.start, end: p.end };
  } catch {
    return null;
  }
}

function payrollSummary(s, person, period, options = {}) {
  const today = todayLocal();
  const calcEnd = period.end < today ? period.end : today;
  const days = calcEnd >= period.start ? calculateRange(s, period.start, calcEnd, { suppressOpenToday: true }) : [];
  const own = days.filter((d) => d.person === person.id);
  const summary = {
    calendar: period.calendar,
    period: period.key,
    periodLabel: period.label,
    periodStart: period.start,
    periodEnd: period.end,
    periodDays: period.days,
    enabled: !!options.includeAttendance,
    penalties: !!options.applyPenalties,
    cutoff: calcEnd >= period.start ? calcEnd : null,
    days: own.length,
    scheduledDays: own.filter((d) => d.expectedSegments > 0).length,
    workedDays: own.filter((d) => d.workedSegments > 0).length,
    scheduledMinutes: own.reduce((n, d) => n + d.scheduledMinutes, 0),
    workedMinutes: own.reduce((n, d) => n + d.workedMinutes, 0),
    lateMinutes: own.reduce((n, d) => n + d.lateMinutes, 0),
    earlyMinutes: own.reduce((n, d) => n + d.earlyMinutes, 0),
    overtimeMinutes: own.reduce((n, d) => n + d.overtimeMinutes, 0),
    missingPunches: own.reduce((n, d) => n + d.missingPunches, 0),
    absentDays: own.reduce((n, d) => n + d.absentDays, 0),
    unpaidAbsenceDays: own.reduce((n, d) => n + d.unpaidAbsenceDays, 0),
    deductionComputed: 0,
    deduction: 0,
    capApplied: false,
    lines: [],
  };
  if (options.includeAttendance) {
    const rawLines = own.flatMap((d) => d.deductionLines || []);
    summary.deductionComputed = rawLines.reduce((n, l) => n + l.amount, 0);
    if (options.applyPenalties) {
      summary.lines = rawLines;
      summary.deduction = summary.deductionComputed;
    }
  }
  return summary;
}

function capDeduction(summary, gross, percent) {
  if (!summary || !summary.deductionComputed || summary.deductionComputed <= 0) return summary;
  const cap = Math.max(0, Math.round((gross * Math.max(0, percent || 0)) / 100));
  if (summary.deductionComputed <= cap) {
    summary.deduction = summary.deductionComputed;
    return summary;
  }
  let remaining = cap;
  const lines = [];
  for (const line of summary.deductionComputedLines || summary.lines || []) {
    const amount = Math.min(line.amount, remaining);
    if (amount > 0) lines.push({ ...line, amount });
    remaining -= amount;
    if (remaining <= 0) break;
  }
  summary.lines = lines;
  summary.deduction = cap;
  summary.capApplied = true;
  return summary;
}

// ---------------------------------------------------------------------------
// Read-only projections
// ---------------------------------------------------------------------------

function viewFor(s, access) {
  init(s);
  const admin = access.admin;
  const views = access.views || [];
  const actions = access.actions || [];
  const hasView = (...list) => admin || list.some((x) => views.includes(x));
  const hasAction = (...list) => admin || list.some((x) => actions.includes(x));
  const canSee = hasView("attendance", "payroll", "employees") || hasAction("attendanceMapping", "attendanceSchedule", "attendancePolicy", "attendanceCorrection", "payroll");
  if (!canSee) return {};
  const out = {
    attendanceCollector: collectorView(s),
    attendanceDays: (s.attendanceDays || []).slice(),
    attendanceSettings: {
      pagumeMode: s.attendanceConfig.pagumeMode,
      today: todayLocal(),
    },
  };
  if (
    hasView("attendance") ||
    hasAction("attendanceMapping", "attendanceSchedule", "attendancePolicy", "attendanceCorrection")
  ) {
    out.attendancePunches = s.attendancePunches.slice(-1500).slice().reverse();
    const mapped = new Set();
    const unmapped = new Map();
    for (const p of s.attendancePunches.slice(-2000)) {
      const map = mappingForDate(s, p.deviceUserId, p.localDate);
      if (map) mapped.add(p.deviceUserId);
      else if (!unmapped.has(p.deviceUserId))
        unmapped.set(p.deviceUserId, {
          deviceUserId: p.deviceUserId,
          lastPunchAt: p.atUtc,
          punches: 0,
        });
      if (!map && unmapped.has(p.deviceUserId)) unmapped.get(p.deviceUserId).punches++;
    }
    out.attendanceMappings = s.attendanceMappings;
    out.attendanceGroups = s.attendanceGroups;
    out.attendanceShifts = s.attendanceShifts;
    out.attendanceAssignments = s.attendanceAssignments;
    out.attendancePolicies = s.attendancePolicies;
    out.attendanceCorrections = s.attendanceCorrections;
    out.attendanceHolidays = s.attendanceHolidays;
    out.attendanceUnmapped = [...unmapped.values()];
  }
  return out;
}

module.exports = {
  init,
  defaultPolicy,
  policyFor,
  normalizePolicy,
  saveShift,
  saveGroup,
  saveAssignment,
  saveMapping,
  savePolicy,
  saveCorrection,
  saveHoliday,
  collectorEnable,
  collectorDisable,
  agent,
  calculateRange,
  recalculate,
  parsePeriod,
  payrollRange,
  payrollSummary,
  capDeduction,
  viewFor,
  collectorView,
  mappingForDate,
  resolveShift,
  localStampOf,
  localDateOf,
  localToUtc,
  normalizeLocal,
  todayLocal,
  addDays,
  hashSecret,
  EC,
};
