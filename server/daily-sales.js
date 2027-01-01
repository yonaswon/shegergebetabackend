const prices = require("./staff-prices"),
  delivery = require("./delivery"),
  business = require("./business"),
  attendance = require("./attendance");
const sum = (a, fn) => a.reduce((n, x) => n + fn(x), 0);
const clone = (v) => (v === undefined ? undefined : structuredClone(v));
function nextRuleId(cfg) {
  cfg.nextRuleId = Math.max(1, +cfg.nextRuleId || 1);
  return cfg.nextRuleId++;
}
function freshRules(cfg, rules) {
  return (rules || []).map((r) => ({ ...clone(r), id: nextRuleId(cfg) }));
}
function ensureAssignment(cfg, id) {
  cfg.assignments ??= {};
  const a = (cfg.assignments[id] ??= {
    money: 0,
    sections: [],
    limits: [],
    overrides: {},
  });
  a.money ??= 0;
  a.sections ??= [];
  a.limits ??= [];
  a.overrides ??= {};
  return a;
}
function initial(s) {
  return {
    cutoff: 6,
    mode: "money",
    groups: [],
    limits: [],
    assignments: Object.fromEntries(
      s.people.map((p) => [p.id, { money: p.meal || 0 }]),
    ),
    overrides: {},
    waiters: {},
    Main: "",
    Butcher: "",
    allowanceSchema: 3,
    nextRuleId: 1,
  };
}
function migrate(s, cfg = s.dailyConfig || s.allowanceConfig) {
  if (!cfg) return false;
  let changed = false;
  if ((cfg.allowanceSchema || 0) < 2) {
    cfg.groups = Array.isArray(cfg.groups) ? cfg.groups : [];
    cfg.limits = Array.isArray(cfg.limits) ? cfg.limits : [];
    cfg.overrides = cfg.overrides || {};
    cfg.assignments = cfg.assignments || {};
    const legacyLimits = clone(cfg.limits);
    const legacyOverrides = clone(cfg.overrides);
    let max = 0;
    const seen = (rules) => {
      for (const r of rules || []) max = Math.max(max, +r.id || 0);
    };
    seen(cfg.limits);
    for (const g of cfg.groups) {
      g.sections = Array.isArray(g.sections) ? g.sections : [];
      if (!Array.isArray(g.limits)) g.limits = clone(legacyLimits);
      if (!g.overrides) g.overrides = clone(legacyOverrides);
      seen(g.sections);
      seen(g.limits);
    }
    const migrateAssignment = (id, cur = {}) => {
      const group = cfg.groups.find((g) => g.id === cur.group) || null;
      cur.mode = cur.mode ?? cfg.mode ?? "money";
      cur.money = cur.money ?? 0;
      if (cur.sections === undefined) {
        cur.sections = clone(group?.sections || []);
        cur.limits = clone(group?.limits ?? legacyLimits);
        cur.overrides = clone(group?.overrides ?? legacyOverrides);
        cur.templateId = group?.id ?? null;
        cur.templateName = group?.name ?? "";
      } else {
        cur.limits ??= clone(legacyLimits);
        cur.overrides ??= clone(legacyOverrides);
      }
      seen(cur.sections);
      seen(cur.limits);
      delete cur.group;
      cfg.assignments[id] = cur;
    };
    for (const p of s.people || [])
      migrateAssignment(p.id, cfg.assignments[p.id]);
    for (const [id, cur] of Object.entries(cfg.assignments))
      if (cur && cur.sections === undefined) migrateAssignment(id, cur);
    cfg.nextRuleId = Math.max(+cfg.nextRuleId || 0, max + 1);
    cfg.allowanceSchema = 2;
    changed = true;
  }
  if ((cfg.allowanceSchema || 0) < 3) {
    for (const a of Object.values(cfg.assignments || {})) {
      if (!a) continue;
      if (!a.mode || a.mode === "inherit" || a.mode === cfg.mode)
        a.mode = "inherit";
    }
    cfg.allowanceSchema = 3;
    changed = true;
  }
  return changed;
}
function propagateLegacyLimits(cfg) {
  for (const [id, a] of Object.entries(cfg.assignments || {})) {
    const next = ensureAssignment(cfg, id);
    next.limits = clone(cfg.limits || []);
  }
}
function propagateLegacyOverride(cfg, productId, amount) {
  if (amount) cfg.overrides[productId] = amount;
  else delete cfg.overrides[productId];
  for (const [id, a] of Object.entries(cfg.assignments || {})) {
    const next = ensureAssignment(cfg, id);
    if (amount) next.overrides[productId] = amount;
    else delete next.overrides[productId];
  }
}
function migrateCash(s, day, journal) {
  const cfg = s.dailyConfig;
  if (!cfg || s.opsReplica || cfg.cashSchema === 2) return false;
  const o = s.ops;
  if (!o || !Array.isArray(s.people)) {
    cfg.cashSchema = 2;
    return true;
  }
  o.shifts ??= [];
  o.events ??= [];
  s.journals ??= [];
  s.accounts ??= {};
  s.accounts[1030] ??= "Waiter cash";
  s.accounts[5080] ??= "Cash differences";
  const time = new Date().toISOString();
  const nextId = (list) => list.reduce((m, x) => Math.max(m, +x.id || 0), 0) + 1;
  const close = (open, fields) =>
    open.forEach((t) =>
      Object.assign(t, { end: time, closedBy: "Migration", imported: true, ...fields }),
    );
  for (const p of s.people) {
    if (p.role !== "Waiter") continue;
    const open = o.shifts.filter((t) => t.waiter === p.id && !t.end);
    const before = p.cash || 0;
    if (before < 0) {
      close(open, {
        available: 0,
        expectedReturn: 0,
        actual: 0,
        diff: 0,
        reason: "Legacy negative working cash cleared",
      });
      p.cash = 0;
      const amount = -before,
        lines = [[1030, amount], [5080, -amount]],
        memo = "Working cash migration · " + p.name;
      if (journal) journal(memo, lines);
      else
        s.journals.push({
          id: nextId(s.journals),
          date: day,
          actor: "Migration",
          memo,
          lines,
          state: "Posted",
        });
      o.events.push({
        id: nextId(o.events),
        date: day,
        actor: "Migration",
        kind: "Legacy adjustment",
        waiter: p.id,
        time,
        amount: -before,
        balance: 0,
      });
    } else if (before > 0) {
      const current = open.find((t) => t.date === day);
      close(
        open.filter((t) => t !== current),
        {
          available: before,
          expectedReturn: before,
          actual: 0,
          diff: 0,
          reason: "Migrated to carried working cash",
        },
      );
      if (!current)
        o.shifts.push({
          id: nextId(o.shifts),
          date: day,
          actor: "Migration",
          waiter: p.id,
          name: p.name,
          start: time,
          issued: before,
          initial: before,
          imported: true,
          carried: true,
        });
    } else if (open.length)
      close(open, {
        available: 0,
        expectedReturn: 0,
        actual: 0,
        diff: 0,
        reason: "Legacy open shift closed during migration",
      });
  }
  cfg.cashSchema = 2;
  return true;
}
function apply(ctx) {
  const { s, c, d, u, admin, check, find, add, journal, balance, money } = ctx;
  const requirePerm =
    ctx.requirePerm || ((key) => check(admin, "Permission denied: " + key));
  const main = admin || u.role === "Main cashier",
    time = new Date().toISOString();
  const cfg = s.dailyConfig || s.allowanceConfig || initial(s);
  migrate(s, cfg);
  const log = (text, role) =>
    require("./operations").notify(s.ops, [role], text, d);
  if (c.op === "settings") {
    check(admin, "Administrator required");
    const wasEnabled = !!s.dailyConfig;
    const mode = c.mode ?? cfg.mode ?? "money";
    check(
      [0, 6].includes(+c.cutoff) && ["money", "product"].includes(mode),
      "Invalid settings",
    );
    const ids = [c.Main, c.Butcher].map((x) => String(x || ""));
    check(
      ids.every((x) => /^\d*$/.test(x)) && (!ids[0] || ids[0] !== ids[1]),
      "Select different employees",
    );
    if (!wasEnabled) cfg.cutoffs = [{ at: 0, value: +c.cutoff }];
    else if (cfg.cutoff !== +c.cutoff) {
      const now = Date.now();
      const effective =
        business.dateAt(now, cfg.cutoff) > business.dateAt(now, +c.cutoff)
          ? business.start(business.dateAt(now, 0), 6)
          : now;
      cfg.pendingCutoff =
        effective > now ? { at: effective, value: +c.cutoff } : null;
      (cfg.cutoffs ??= [{ at: 0, value: cfg.cutoff }]).push({
        at: effective,
        value: +c.cutoff,
      });
    }
    Object.assign(cfg, {
      cutoff: business.cutoffAt(cfg, Date.now()),
      mode,
      Main: ids[0],
      Butcher: ids[1],
    });
    cfg.since ??= business.dateAt(Date.now(), cfg.cutoff);
    s.dailyConfig = cfg;
    delete s.allowanceConfig;
    if (!wasEnabled) attendance.recalculate(s);
    migrateCash(s, d, journal);
    business.open(s, business.dateAt(Date.now(), cfg.cutoff));
    return;
  }
  if(!s.dailyConfig){
    check(["mode","group","rule","assign","override"].includes(c.op),"Enable daily operations first");
    s.allowanceConfig=cfg;
  }
  if (c.op === "mode") {
    requirePerm("allowances.plan.manage");
    check(["money", "product"].includes(c.mode), "Invalid allowance mode");
    cfg.mode = c.mode;
    return;
  }
  if (c.op === "cash") {
    check(main, "Main cashier required");
    const p = find(s.people, c.id);
    check(p.role === "Waiter" && p.active, "Choose an active waiter");
    const existing = s.ops.shifts.find((t) => t.waiter === p.id && !t.end);
    const kind = c.kind;
    check(
      ["Issue", "Increase", "Decrease", "Return"].includes(kind),
      "Invalid movement",
    );
    if (kind === "Issue") {
      check(p.cash === 0 && !existing, "Use Increase to add to working cash");
      const amount = money(c.amount);
      check((business.mainMoney(s, d)?.available ?? balance(1010)) >= amount, "Insufficient drawer cash");
      const shift = add(s.ops.shifts, {
        waiter: p.id,
        name: p.name,
        start: time,
        issued: amount,
        initial: amount,
      });
      p.cash = amount;
      journal("Issue working money ? " + p.name, [
        [1010, -amount],
        [1030, amount],
      ]);
      add(s.ops.events, {
        kind,
        waiter: p.id,
        shift: shift.id,
        time,
        amount,
        balance: p.cash,
      });
      return;
    }
    check(existing, "Issue working money to this waiter first");
    if (kind === "Increase") {
      check(existing.date === d, "Pending return");
      const amount = money(c.amount);
      check((business.mainMoney(s, d)?.available ?? balance(1010)) >= amount, "Insufficient drawer cash");
      existing.issued = (existing.issued || 0) + amount;
      p.cash += amount;
      journal("Increase working money ? " + p.name, [
        [1010, -amount],
        [1030, amount],
      ]);
      add(s.ops.events, {
        kind,
        waiter: p.id,
        shift: existing.id,
        time,
        amount,
        balance: p.cash,
      });
      return;
    }
    check(p.cash > 0, "No working cash to reduce");
    const amount = kind === "Return" ? p.cash : money(c.amount);
    check(amount > 0, "Enter a positive amount");
    check(
      amount <= p.cash,
      kind === "Return"
        ? "Review working cash balance"
        : "Amount exceeds waiter's working cash",
    );
    p.cash -= amount;
    if (kind === "Return" || p.cash === 0)
      Object.assign(existing, {
        end: time,
        returned: amount,
        closedBy: u.user,
      });
    journal(kind + " working money ? " + p.name, [
      [1010, amount],
      [1030, -amount],
    ]);
    add(s.ops.events, {
      kind,
      waiter: p.id,
      shift: existing.id,
      time,
      amount: -amount,
      balance: p.cash,
    });
    return;
  }
  if (c.op === "link" || c.op === "review") {
    check(main, "Main cashier required");
    const links = (s.deliveryLinks ??= []);
    let match;
    if (c.op === "link") {
      const app = find(s.deliveryApps, c.app);
      const feed = s.transferFeed?.[c.paidDate]?.Main;
      const row = feed?.rows.find((x) => x.provider === String(c.provider));
      check(
        row &&
          feed.id === cfg.Main &&
          !links.some(
            (x) => x.provider === row.provider && x.status !== "Rejected",
          ) &&
          !s.proofs.some(
            (x) => x.provider === row.provider && x.state !== "Verified",
          ),
        "Transfer unavailable",
      );
      const dates = [...new Set(c.dates || [])];
      const due = delivery.outstanding(s, app.id, dates);
      check(
        dates.length && row.amount <= due && due > 0,
        "Check selected dates and payment",
      );
      match = add(links, {
        app: app.id,
        name: app.name,
        dates,
        due,
        amount: row.amount,
        paidDate: row.date,
        provider: row.provider,
        ref: row.ref,
        status: "Under review",
        time,
      });
      check(
        feed.posted >= row.amount,
        "Refresh transfer totals before matching",
      );
      feed.posted -= row.amount;
      journal("Reclassify delivery transfer · " + app.name, [
        [1010, row.amount],
        [1050, -row.amount],
      ]);
      if (row.amount < due) {
        log(
          "Review delivery payment · " +
            app.name +
            " · " +
            row.amount / 100 +
            " of " +
            due / 100,
          "Admin",
        );
        return;
      }
    } else {
      check(admin, "Administrator required");
      match = find(links, c.id);
      check(match.status === "Under review", "Already reviewed");
      if (c.reject) {
        check(String(c.reason || "").trim(), "Give a rejection reason");
        Object.assign(match, {
          status: "Rejected",
          reason: String(c.reason).slice(0, 300),
          reviewer: u.user,
          reviewed: time,
        });
        s.transferFeed[match.paidDate].Main.posted += match.amount;
        journal("Release delivery transfer · " + match.name, [
          [1010, -match.amount],
          [1050, match.amount],
        ]);
        log(
          "Delivery payment released · " + match.name + " · " + match.reason,
          "Main cashier",
        );
        return;
      }
    }
    const app = find(s.deliveryApps, match.app);
    const allocations = delivery.applySettlement(
      s,
      app,
      match.dates,
      match.amount,
    );
    Object.assign(match, {
      status: "Confirmed",
      reviewer: u.user,
      reviewed: time,
    });
    add(s.deliverySettlements, {
      app: app.id,
      name: app.name,
      amount: match.amount,
      dates: match.dates,
      allocations,
      ref: match.ref,
      date: match.paidDate,
      confirmed: time,
    });
    journal("Delivery settlement · " + app.name, [
      [1040, match.amount],
      [1070, -match.amount],
    ]);
    return;
  }
  switch (c.op) {
    case "rates": {
      requirePerm("delivery_apps.configure");
      const app = find(s.deliveryApps, c.id);
      check(
        [+c.markup, +c.commission].every((x) => Number.isFinite(x) && x >= 0) &&
          +c.commission < 100 &&
          +c.markup <= 1000,
        "Invalid percentages",
      );
      Object.assign(app, { markup: +c.markup, commission: +c.commission });
      break;
    }
    case "group": {
      requirePerm("allowances.plan.manage");
      if (c.id && c.remove) {
        const i = cfg.groups.findIndex((g) => String(g.id) === String(c.id));
        check(i >= 0, "Missing template");
        cfg.groups.splice(i, 1);
        break;
      }
      const label = String(c.name || "").trim();
      const current = c.id ? find(cfg.groups, c.id) : null;
      check(
        label && !cfg.groups.some((g) => g !== current && g.name === label),
        "Choose a unique name",
      );
      if (current) current.name = label;
      else
        cfg.groups.push({
          id: cfg.groups.reduce((m, g) => Math.max(m, +g.id || 0), 0) + 1,
          name: label,
          sections: [],
          limits: [],
          overrides: {},
        });
      break;
    }
    case "rule": {
      const employeeTarget = c.employee != null;
      const groupTarget = c.group != null;
      const isLimit = employeeTarget
        ? !!c.limit
        : groupTarget
          ? !!c.limit
          : true;
      let list;
      let legacy = false;
      if (employeeTarget) {
        requirePerm("allowances.assign");
        const p = find(s.people, c.employee);
        const a = ensureAssignment(cfg, p.id);
        list = isLimit ? a.limits : a.sections;
        if (!isLimit) a.mode = a.mode && a.mode !== "none" ? a.mode : "product";
      } else if (groupTarget) {
        requirePerm("allowances.plan.manage");
        const g = find(cfg.groups, c.group);
        g.sections ??= [];
        g.limits ??= [];
        list = isLimit ? g.limits : g.sections;
      } else {
        requirePerm("allowances.plan.manage");
        list = cfg.limits;
        legacy = true;
      }
      if (c.remove) {
        const i = list.findIndex((x) => String(x.id) === String(c.remove));
        check(i >= 0, "Missing rule");
        list.splice(i, 1);
        if (legacy) propagateLegacyLimits(cfg);
        break;
      }
      const current = c.id
        ? list.find((x) => String(x.id) === String(c.id))
        : null;
      check(!c.id || current, "Missing rule");
      const rule = {
        id: current?.id ?? nextRuleId(cfg),
        name: String(c.name || "").trim(),
        period: c.period,
        from: c.from,
        to: c.to,
        products: (c.products || []).map((id) => find(s.products, id).id),
        categories: (c.categories || []).map((id) =>
          find(s.categories, id).id,
        ),
        all: !!c.all,
        qty: +c.qty || 0,
        money: money(c.money || 0, true),
      };
      check(
        rule.name &&
          Number.isFinite(rule.qty) &&
          rule.qty >= 0 &&
          (rule.qty || (isLimit && rule.money)) &&
          (rule.all || rule.products.length || rule.categories.length),
        "Select products and a limit",
      );
      check(
        ["daily", "weekly", "monthly", "custom"].includes(rule.period) &&
          (rule.period !== "custom" ||
            (rule.from && rule.to && rule.from <= rule.to)),
        "Choose a valid period",
      );
      if (current) Object.assign(current, rule);
      else list.push(rule);
      if (legacy) propagateLegacyLimits(cfg);
      break;
    }
    case "assign": {
      requirePerm("allowances.assign");
      const p = find(s.people, c.id);
      const a = ensureAssignment(cfg, p.id);
      if (c.clear) {
        a.mode = "none";
        a.money = 0;
        a.sections = [];
        a.limits = [];
        a.overrides = {};
        a.templateId = null;
        a.templateName = "";
      } else {
        const templateId = c.template ?? c.group;
        if (templateId) {
          const g = find(cfg.groups, templateId);
          a.templateId = g.id;
          a.templateName = g.name;
          a.sections = freshRules(cfg, g.sections || []);
          a.limits = freshRules(cfg, g.limits || []);
          a.overrides = clone(g.overrides || {});
          a.mode = c.mode || "product";
        } else if (c.mode) {
          check(
            ["money", "product", "none", "inherit"].includes(c.mode),
            "Choose a valid allowance type",
          );
          a.mode = c.mode;
        }
        if (c.money !== undefined) a.money = money(c.money || 0, true);
      }
      a.updatedAt = time;
      break;
    }
    case "override": {
      const amount = money(c.amount || 0, true);
      if (c.employee != null) {
        requirePerm("allowances.assign");
        const p = find(s.people, c.employee);
        const a = ensureAssignment(cfg, p.id);
        const product = find(s.products, c.id);
        if (amount) a.overrides[product.id] = amount;
        else delete a.overrides[product.id];
      } else if (c.group != null) {
        requirePerm("allowances.plan.manage");
        const g = find(cfg.groups, c.group);
        g.overrides ??= {};
        const product = find(s.products, c.id);
        if (amount) g.overrides[product.id] = amount;
        else delete g.overrides[product.id];
      } else {
        requirePerm("allowances.plan.manage");
        propagateLegacyOverride(cfg, find(s.products, c.id).id, amount);
      }
      break;
    }
    case "staff": {
      const p = find(s.people, c.id);
      if (c.role || c.login !== undefined) requirePerm("employees.edit.basic");
      if (c.segments?.length || c.shift) requirePerm("attendance.shift.manage");
      check(
        c.role && (!p.cash || c.role === p.role),
        "Return working money first",
      );
      p.role = String(c.role).slice(0, 60);
      if (c.login !== undefined) {
        if (c.login)
          check(
            s.users.some(
              (x) =>
                x.user === c.login && (x.roles || [x.role]).includes("Waiter"),
            ),
            "Select a waiter login",
          );
        for (const [login, id] of Object.entries(cfg.waiters))
          if (id === p.id) delete cfg.waiters[login];
        if (c.login) {
          check(
            p.role === "Waiter",
            "Choose the Waiter role for a waiter account",
          );
          cfg.waiters[c.login] = p.id;
        }
      }
      if (c.segments?.length || c.shift) {
        let shift = +c.shift;
        if (c.segments?.length) {
          attendance.saveShift(s, {
            name: p.name + " - " + c.key.slice(-8),
            segments: c.segments,
          });
          shift = s.attendanceShifts.at(-1).id;
        }
        const from = c.from || d;
        const prior = s.attendanceAssignments.find(
          (a) =>
            a.targetType === "person" &&
            a.target === p.id &&
            a.from <= from &&
            (!a.to || a.to >= from),
        );
        if (prior && prior.from < from) prior.to = attendance.addDays(from, -1);
        attendance.saveAssignment(s, {
          id: prior?.from === from ? prior.id : undefined,
          targetType: "person",
          target: p.id,
          shift,
          from,
          to: c.to || null,
        });
      }
      break;
    }
    default:
      throw Error("Unknown operation");
  }
  prices.validate(s, cfg);
}

function validateConfig(s) {
  const cfg = s.dailyConfig || s.allowanceConfig;
  if (!cfg) return;
  migrate(s, cfg);
  prices.validate(s, cfg);
}

// Receipt quantities for sales reports without access to inventory or cost layers.
function receiptLine({product, categoryId, category, name, n, unit, price, amount, covered}) {
  return {product, categoryId, category, name, n, unit, price, amount, covered};
}
function project(s, u, out, report, receipts, balance) {
  if (s.dailyReplica) return s.dailyReplica;
  if (s.dailyConfig) migrate(s, s.dailyConfig);
  else if (s.allowanceConfig) migrate(s, s.allowanceConfig);
  const cfg = s.dailyConfig,
    admin = u.role === "Admin",
    main = admin || u.role === "Main cashier",
    waiter = u.role === "Waiter",
    cashier = main || u.role === "Butcher cashier";

  const canPerm = (key) =>
    admin || (out.permissionKeys || []).includes(key);
  const allowanceAccess =
    admin ||
    canPerm("allowances.view") ||
    canPerm("allowances.plan.manage") ||
    canPerm("allowances.assign");
  if(!cfg){
    if(s.allowanceConfig&&out.meals&&!s.opsReplica)
      for(const a of out.meals.accounts||[])Object.assign(a,prices.account(s,a.id,out.day));
    if(!allowanceAccess)return s.allowanceConfig?{allowances:true}:null;
    return {setup:admin,allowances:!!s.allowanceConfig,config:s.allowanceConfig||initial(s),
      canManagePlans:canPerm("allowances.plan.manage"),canAssign:canPerm("allowances.assign"),
      employees:s.people.map(({id,name,role,department,active})=>({id,name,role,department,active}))};
  }
  const audit = admin || u.role === "Finance & Accounting" || (out.actions || []).includes("dailyAudit");
  if (!audit && !report && !waiter && !cashier && !allowanceAccess)
    return { enabled: true };
  const day = business.dateAt(Date.now(), cfg.cutoff);
  const previousDay = new Date(Date.parse(day + "T00:00:00Z") - 86400000).toISOString().slice(0, 10);
  const result = { enabled: true, main, cashier, report, cutoff: cfg.cutoff, businessDay: day, previousDay };
  if (audit) result.custody = require("./cashier-audit").project(s, u, day);
  if (allowanceAccess)
    Object.assign(result, {
      config: cfg,
      canManagePlans: admin || canPerm("allowances.plan.manage"),
      canAssign: admin || canPerm("allowances.assign"),
      logins: admin
        ? s.users
            .filter((x) => x.active && (x.roles || [x.role]).includes("Waiter"))
            .map((x) => x.user)
        : undefined,
      shifts: admin ? s.attendanceShifts : undefined,
      employees: s.people.map(({ id, name, role, department, active }) => ({
        active,
        id,
        name,
        role,
        department,
      })),
    });
  if (waiter || main) {
    const people = s.people.filter(
      (p) => p.role === "Waiter" && (main || cfg.waiters[u.user] === p.id),
    );
    result.waiters = people.map((p) => ({
      id: p.id,
      name: p.name,
      cash: p.cash,
      pending:
        !!p.cash &&
        s.ops?.shifts.some((t) => t.waiter === p.id && !t.end && t.date < day),
      events: (s.ops?.events || []).filter(
        (e) => e.waiter === p.id && e.amount != null,
      ),
    }));
  }
  if (waiter && !report) {
    // Resolve the link on the server. Never match on a display name or a missing ID.
    const owner = result.waiters[0]?.id;
    result.ownSales = owner == null ? [] : s.sales
      .filter((x) => x.waiter === owner && x.state !== "Cancelled")
      .map((x) => ({
        id: x.id, code: x.code, date: business.saleDate(cfg, x), time: x.time, actor: x.actor,
        name: x.name, terminal: x.terminal, table: x.table, invoice: x.invoice,
        dailyVersion: x.dailyVersion, state: x.state, mode: x.mode,
        deliveryApp: x.deliveryApp, deliveryAppId: x.deliveryAppId,
        deliveryDue: x.deliveryDue, deliverySettled: x.deliverySettled,
        employee: x.mealInfo?.name, employeeId: x.employee,
        total: x.total, covered: x.covered, discount: x.discount, due: x.due,
        tax: x.tax, cash: x.cash, bank: x.bank, refundedAmount: x.refundedAmount,
        lines: x.lines.map(receiptLine),
      }));
    const ownIds = new Set(result.ownSales.map((x) => x.id));
    result.ownReturns = (s.returns || [])
      .filter((r) => ownIds.has(r.sale) && !["Cancelled", "Rejected"].includes(r.state))
      .map(({sale, state, lines}) => ({
        sale, state, lines: lines?.map(({product, n}) => ({product, n})),
      }));
  }
  if (!cashier && !report) return result;
  result.scheduled = business.scheduled(s);
  if (out.meals && !s.opsReplica)
    for (const a of out.meals.accounts || [])
      Object.assign(a, prices.account(s, a.id, day));
  const links = s.deliveryLinks || [];
  const rows = s.sales.filter((x) => x.state !== "Cancelled")
    .map(x => ({ ...x, date: business.saleDate(cfg, x) }));
  // Only the unpaid portion is provisional. Rejection already adds it to due.
  const unapproved = x => admin && x.special?.status === "Pending" ? x.special.amount : 0;
  if (report && !out.reportsDeferred)
    result.sales = rows.map((x) => ({
      id: x.id,
      code: x.code || null,
      lines: out.sales ? undefined : x.lines.map(receiptLine),
      dailyVersion: x.dailyVersion,
      net: x.deliveryAppId
        ? (x.deliverySettled || 0) - (x.refundedAmount || 0)
        : x.due - (x.refundedAmount || 0),
      buying: sum(
        x.lines,
        (l) => l.buyingValue ?? l.used?.reduce((n, z) => n + z.value, 0) ?? 0,
      ),
      date: x.date,
      time: x.time,
      terminal: x.terminal,
      person: x.name,
      actor: x.actor,
      employee: x.mealInfo?.name,
      employeeId: x.employee || null,
      plan: x.mealInfo?.planName || "",
      app: x.deliveryApp,
      mode: x.mode || "",
      state: x.state || "",
      invoice: x.invoice || "",
      table: x.table || "",
      quantity: sum(x.lines, (l) => Number(l.n) || 0),
      retail: sum(x.lines, (l) =>
        Math.round((l.catalogPrice ?? l.price) * l.n),
      ),
      orderTotal: x.total,
      ...(admin ? { unapprovedCash: unapproved(x) } : {}),
      discount: x.discount || 0,
      cost: x.cost,
      covered: x.covered,
      due: x.due,
      cash: x.cash || 0,
      bank: x.bank || 0,
      deliveryDue: x.deliveryDue || 0,
      deliverySettled: x.deliverySettled || 0,
      refund: x.refundedAmount || 0,
      products: [...new Set(x.lines.map((l) => l.product).filter(Boolean))],
      categories: [...new Set(x.lines.map((l) => l.categoryId).filter(Boolean))],
      items: x.lines.map((l) => l.name + " x" + l.n).join(", "),
    }));
  if (main) {
    result.links = links;
    result.apps = delivery.project(s, u.role).apps.map((a) => ({
      ...a,
      last: links
        .filter((l) => l.app === a.id && l.status === "Confirmed")
        .map((l) => l.reviewed)
        .sort()
        .at(-1),
    }));
    result.available = Object.values(s.transferFeed || {})
      .flatMap((f) => (f.Main?.id === cfg.Main ? f.Main.rows : []))
      .filter(
        (row) =>
          !links.some(
            (l) => l.provider === row.provider && l.status !== "Rejected",
          ) &&
          !s.proofs.some(
            (p) => p.provider === row.provider && p.state !== "Verified",
          ),
      );
  }
  const damageByDay = new Map();
  if (admin) for (const record of s.damageRecoveries || []) {
    if (!damageByDay.has(record.date)) damageByDay.set(record.date, []);
    damageByDay.get(record.date).push(record);
  }
  const shortageByDay = new Map();
  if (admin) for (const record of s.shortageRecoveries || []) {
    if (!shortageByDay.has(record.date)) shortageByDay.set(record.date, []);
    shortageByDay.get(record.date).push(record);
  }
  const dates = new Set([
    day,
    ...damageByDay.keys(),
    ...shortageByDay.keys(),
    ...rows.map((x) => x.date),
    ...Object.keys(s.transferFeed || {}),
    ...(s.returns || []).map((x) => x.businessDate).filter(Boolean),
  ]);
  // Include older Cenet receipt days so backfilled invoices stay visible.
  for (const row of (receipts.totals ? receipts.totals() : []))
    if (row?.day) dates.add(row.day);
  const salesByDay = new Map();
  for (const row of rows) {
    if (!salesByDay.has(row.date)) salesByDay.set(row.date, []);
    salesByDay.get(row.date).push(row);
  }
  const movements=admin?business.counterTransfers(s):new Map();
  for(const date of movements.keys())if(date>=cfg.since)dates.add(date);
  const working=admin?business.workingDays(s,day):new Map();
  const funds=admin?business.mainMoney(s,day,working):null;
  for(const date of working.keys()) dates.add(date);
  result.days = [];
  for (const date of dates) {
    const sales = salesByDay.get(date) || [],
      invoice = receipts.summary(date);
    const unapprovedCash = sum(sales, unapproved);
    const total = sum(sales, (x) => x.due) + unapprovedCash;
    const summary = {
      date,
      ...(damageByDay.has(date) ? {damageRecords:damageByDay.get(date)} : {}),
      ...(shortageByDay.has(date) ? {shortageRecords:shortageByDay.get(date)} : {}),
      total,
      ...(admin ? { unapprovedCash } : {}),
      vouchers: sales.length,
      quantity: sum(sales, (x) => sum(x.lines || [], (l) => Number(l.n) || 0)),
      refunds: sum(sales, (x) => x.refundedAmount || 0),
      net: sum(sales, (x) => (x.due || 0) - (x.refundedAmount || 0)),
      cash: sum(sales, (x) => x.cash || 0),
      bank: sum(sales, (x) => x.bank || 0),
      invoice,
      other:
        invoice.synced && date >= cfg.since ? total - invoice.amount : null,
      terminals: [],
    };
    const row=working.get(date);
    if(row) {
      summary.mainWorking={opening:row.opening,advances:row.advances,adjustments:row.adjustments,fromWallet:row.fromWallet||0,
        total:row.total,deficit:row.deficit,closing:row.closing,
        ...(date===day && funds?{issued:funds.issued,onHand:funds.working}:{})};
    }
    const derivedPayments = [];
    let payproofActual = null;
    for (const terminal of ["Main", "Butcher"]) {
      if (!report && u.role !== terminal + " cashier") continue;
      const own = sales.filter((x) => x.terminal === terminal);
      const unapprovedCash = sum(own, unapproved);
      const payable = sum(
        own.filter((x) => !x.deliveryAppId),
        (x) => x.due,
      );
      const f = s.transferFeed?.[date]?.[terminal];
      const feed = f?.id === cfg[terminal] ? f : null;
      const transfers = feed?.synced ? sum(feed.rows, (x) => x.amount) : null;
      if (transfers != null) payproofActual = (payproofActual || 0) + transfers;
      const matched =
        terminal === "Main"
          ? links.filter((x) => x.paidDate === date && x.status !== "Rejected")
          : [];
      const deliveryTotal = sum(
          matched.filter((x) => x.status === "Confirmed"),
          (x) => x.amount,
        ),
        pending = sum(matched, (x) => x.amount) - deliveryTotal;
      const refunds = sum(
        (s.returns || []).filter(
          (x) =>
            x.refundedAt &&
            (x.businessDate ||
              business.dateAt(Date.parse(x.refundedAt), cfg.cutoff)) === date &&
            s.sales.some((y) => y.id === x.sale && y.terminal === terminal),
        ),
        (x) => x.refundAmount ?? x.amount ?? 0,
      );
      const deliveryGroups = new Map();
      for (const l of matched.filter((x) => x.status === "Confirmed")) {
        const name = String(l.name ?? "");
        if (!deliveryGroups.has(name)) deliveryGroups.set(name, []);
        deliveryGroups.get(name).push(l);
      }
      const movement=movements.get(date)?.[terminal];
      summary.terminals.push({
        ...movement,
        ...(admin && !cfg[terminal]?{unmapped:true}:{}),
        terminal,
        deliveryByApp: [...deliveryGroups.entries()].map(([name, list]) => ({ name, amount: sum(list, (l) => l.amount) })),
        payable: payable + unapprovedCash,
        ...(admin ? { unapprovedCash } : {}),
        transfers,
        deliveryTotal,
        pending,
        refunds,
        cash:
          transfers == null
            ? null
            : payable - transfers + pending + deliveryTotal,
        synced: feed?.synced,
        stale:
          !feed?.synced ||
          feed.failed ||
          (date === day && Date.now() - feed.synced > 15000),
        drawer:
          date === day ? (terminal === "Main" ? business.mainMoney(s, day)?.available ?? balance(1010) : balance(1020)) : null,
      });
      // Daily-settlement counters record cash and PayProof bank transfers at
      // the day/counter level instead of on each voucher.
      if (
        transfers != null &&
        own.length &&
        own.every((x) => x.dailyVersion || x.deliveryAppId) &&
        own.some((x) => x.dailyVersion)
      )
        derivedPayments.push({
          terminal,
          cash: payable - transfers + pending + deliveryTotal,
          bank: transfers,
        });
    }
    summary.payproofActual = payproofActual;
    if (derivedPayments.length) {
      const derivedTerminals = new Set(derivedPayments.map((t) => t.terminal));
      const base = sales.filter((x) => !derivedTerminals.has(x.terminal));
      summary.cash =
        sum(base, (x) => x.cash || 0) + sum(derivedPayments, (t) => t.cash || 0);
      summary.bank =
        sum(base, (x) => x.bank || 0) + sum(derivedPayments, (t) => t.bank || 0);
    }
    result.days.push(summary);
  }
  return result;
}
module.exports = { apply, project, initial, migrate, migrateCash, validateConfig };
