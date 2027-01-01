// Build work from its authoritative source. An alert read receipt never closes a task.
const { rights, locationsOf } = require("./inventory");

function project(s, u, access, today) {
  if (s.opsReplica) return s.inboxReplica || { items: [], alerts: [] };
  const o = s.ops;
  const role = u.role,
    user = u.user,
    admin = role === "Admin",
    can = (a) => admin || access.actions.includes(a),
    audit = admin || can("dailyAudit"),
    customRole = !["Admin","Finance & Accounting","Main cashier","Butcher cashier","Bar","Chef","F&B","Stock","HR","Waiter"].includes(role),
    main = admin || role === "Main cashier" || (customRole && (can("receiveCash") || can("dayOps"))),
    butcher = admin || role === "Butcher cashier" || (customRole && (can("dispatchCash") || can("submitCount"))),
    grants = rights(u,s),
    items = [];
  if (admin)
    for (const r of s.wastageRecords || []) {
      if (!r.overThreshold) continue;
      put(
        "wastage",
        r,
        r.name + " wastage is more than its threshold · " + r.store,
        "Stock",
        r.state === "Pending" ? "wastageApprove" : null,
        {
          amount: r.wastageValue,
          details:
            r.wastagePercent +
            "% · threshold " +
            r.threshold +
            "% · used " +
            r.used / 1000 +
            " " +
            r.unit +
            " · waste " +
            r.wastage / 1000 +
            " " +
            r.unit +
            " · food " +
            r.foodCount,
          state: r.state,
          done: r.state !== "Pending",
        },
      );
    }
  if (!o) return { items, alerts: [] };

  function put(kind, r, title, category, action, extra = {}) {
    const row = typeof r === "string" ? { date: r } : r || {};
    const id = row.id ?? row.date;
    items.push({
      key: kind + ":" + id,
      kind,
      id,
      date: row.requestDate || row.date,
      requestedAt: row.requestedAt || row.createdAt || row.time || row.closed || row.opened,
      reviewedAt: row.special?.reviewedAt || row.reviewedAt || row.decidedAt || row.reviewed,
      title,
      category,
      action: action || null,
      actor: row.actor,
      state: row.state || row.status,
      ...extra,
    });
  }

  if (admin) {
    for (const r of o.reports || []) {
      if (r.food !== "extra") continue;
      const pending = r.status === "Pending";
      put("foodWaste", r, "Butcher wastage · " + r.name + " · " + (-r.diff / 1000) + " " + r.unit,
        "Inventory approvals", pending ? "resolveWaste" : null,
        { done: !pending, reviewer: r.reviewer, details: [r.reason, r.decision].filter(Boolean).join(" · ") });
    }
    for (const b of s.processing?.batches || []) {
      if (!b.submitted || (!b.extras.length && Math.abs(b.reported-b.process.expected)<=b.process.tolerance)) continue;
      const pending = b.state === "Pending";
      put("foodYield", b, b.process.name + " #" + b.id + " · " + ((b.actual ?? b.reported) / 1000) + " " + b.process.unit,
        "Inventory approvals", pending ? "finalize" : null,
        { done: !pending, requestedAt:b.submitted, actor:b.submittedBy, reviewer:b.finishedBy,
          details: b.process.outputName + " · " + b.process.destination });
    }
  }
  if(admin)for(const e of s.fixedAssets?.events||[]){
    if(e.kind!=="Damage" || e.penalty)continue;
    const pending=e.state==="Pending";
    const cashPending=pending && e.route==="cash";
    put("assetDamage",e,"Fixed asset damage · "+e.item,"Stock",pending && !cashPending ? "fixedAsset" : null,{
      amount:e.loss??e.amount??e.estimate,done:!pending,reviewer:e.reviewer,note:e.rejection,
      route:e.route,paidBy:e.paidBy,employee:e.employee,
      details:e.qty+" pcs · "+e.location+" · "+(cashPending?"Paid by "+(e.paidBy==="employee"?(e.employee||"Employee"):"Customer")+" · awaiting Main cashier":
        pending?"Estimated loss":"Reported damage")+(e.note?" · "+e.note:"")
    });
  }
  for (const q of o.auditLosses || []) {
    if (!admin && !(role === "F&B" || (role === "Finance & Accounting" && q.actor === user))) continue;
    const pending=["Pending","Penalty required","Cash pending"].includes(q.status);
    const cashPending=q.status==="Cash pending";
    put("auditLoss",q,(cashPending?"Cash payment · ":q.kind==="cash"?"Cash shortage · ":"Stock shortage · ")+q.location,
      cashPending?"Cash":q.kind==="cash"?"Cash":"Stock",admin && pending && !cashPending ? "decideLoss" : null,{
        date:q.businessDay,amount:q.amount,mine:q.actor===user,done:!pending,
        location:q.location,
        state:q.status,
        details:[q.reason,(q.lines||[]).map(l=>l.name+" × "+l.qty/1000+" "+l.unit).join(", "),
          cashPending?"Paid by "+(q.paidBy==="employee"?(q.employee||"Employee"):"Customer")+" · awaiting Main cashier":""]
          .filter(Boolean).join(" · ")+(q.rejection?" · "+q.rejection:"")+(q.employee&&!cashPending?" · "+q.employee:""),
        reviewer:q.reviewer,note:q.rejection || q.employee
      });
  }
  for (const q of o.walletDeposits || []) {
    if (!admin && !(["F&B","Finance & Accounting"].includes(role) && q.actor === user)) continue;
    if(q.destination==="Main")continue;
    const pending = q.status === "Pending";
    put("walletDeposit",q,q.destination==="Admin"?"F&B transfer to Admin":"Finance & Accounting deposit · " + q.bank,"Cash",admin && pending ? "reviewDeposit" : null,{
      amount:q.amount, mine:q.actor===user, done:!pending, details:q.bank+" · "+q.ref,
      reviewer:q.reviewer, note:q.reason, photo:q.photo
    });
  }
  for(const q of s.deliveryLinks||[]){
    if(!admin&&q.actor!==user)continue;
    const pending=q.status==="Under review";
    put("deliveryReview",q,"Delivery settlement · "+q.name,"Delivery",admin&&pending?"deliveryReview":null,
     {amount:q.amount,mine:q.actor===user,done:!pending,details:q.paidDate+" · "+q.ref+" · Expected "+q.due/100+" · Difference "+(q.due-q.amount)/100,reviewer:q.reviewer,note:q.reason});
  }
  for(const q of s.purchaseReviews||[]){
    const reviewer=admin || (role==="F&B" && q.workflow===1 && can("purchase"));
    const returned=q.state==="Returned" && q.actor===user;
    if(!reviewer&&q.actor!==user)continue;
    const pending=q.state==="Pending";
    const supplier=s.suppliers.find(x=>x.id===+q.draft?.supplierId)?.name||q.draft?.supplier||q.analysis?.supplier?.name||"Supplier";
    const purchaseType=q.draft?.documentsPending?"Not attached yet":q.workflow?(q.draft?.voucher?"Purchase voucher":q.draft?.undocumented?"Undocumented purchase":(q.draft?.invoice==="Invoice"?"Invoice":"Without invoice")):"";
    const ref=q.draft?.ref||q.analysis?.fs||q.analysis?.reference||"";
    const invoiceLines=(q.analysis?.lines||[]).slice(0,8).map(l=>({name:l.description||l.printedDescription||"Item",qty:l.qty??l.quantity,unit:l.unit||l.printedUnit||"",total:l.total??l.receiptCents??null}));
    const title=q.kind==="Bank slip"?"Verify bank slip · purchase #"+q.purchaseId:q.kind==="Attachment"?"Review invoice · purchase #"+q.purchaseId:q.kind==="Request"?"Purchase request #"+q.id:q.workflow===1&&pending?"Send payment · Purchase #"+q.id:"Review purchase #"+q.id;
    put("purchaseReview",q,title,"Purchase",(reviewer&&pending)||returned?"purchaseReview":null,
      {amount:q.draft?.requested??q.amount,mine:q.actor===user,role:q.requestRole||q.actorRole||"",supplier,purchaseType,ref,invoiceLines,done:!pending&&!returned,
       details:[supplier,purchaseType,ref?"FS / Ref "+ref:"",q.classification?"TIN approved · "+(q.classification==="Invoice"?"Invoice":"Without invoice"):q.draft?.tinMismatch?"Buyer TIN mismatch":"",q.conflict?"Duplicate · "+q.conflict:q.reason].filter(Boolean).join(" · "),reviewer:q.reviewedBy});
  }
  if (role === "F&B" || role === "Admin") {
    const ptRecords = [
      ...(s.pt?.costs || []).map((x) => ({ ...x, recordKind: "cost" })),
      ...(s.pt?.purchases || []).map((x) => ({ ...x, recordKind: "purchase" })),
    ];
    for (const r of ptRecords) {
      const stage = r.status === "Pending F&B" ? "F&B" : r.status === "Pending Admin" ? "Admin" : null;
      const mineStage = (stage === "F&B" && role === "F&B") || (stage === "Admin" && role === "Admin");
      if (!stage) {
        if (role === "F&B" && !(r.approvals || []).some((a) => a.stage === "F&B")) continue;
        if (role === "Admin" && !(r.approvals || []).length && r.status !== "Approved") continue;
      }
      const label = r.recordKind === "purchase"
        ? "PT purchase · " + (r.materialName || "") + " · " + (r.vendor || "")
        : "PT cost · " + (r.categoryName || "") + " · " + (r.payee || "");
      const last = r.recordKind === "purchase" && r.materialId
        ? require("./pt").purchaseHistory(s, r.materialId).lastBought
        : null;
      const details = [
        r.recordKind === "purchase" ? r.qty + " " + r.unit + " · " + ((r.unitPrice || 0) / 100).toFixed(2) + " each" : r.reason,
        r.reference ? "Ref " + r.reference : "",
        last ? "Last bought " + last.date + " from " + last.vendor + " · " + (last.amount / 100).toFixed(2) : "",
        r.rejectReason ? "Rejected: " + r.rejectReason : "",
      ].filter(Boolean).join(" · ");
      put("ptApproval", { ...r, id: r.recordKind + ":" + r.id, date: r.date }, r.no + " · " + label, "PT cost approvals",
        mineStage ? "ptApprove" : null, {
          ptId: r.id, recordKind: r.recordKind, amount: r.amount, mine: r.actor === user,
          done: !mineStage, state: r.status, details,
          requestedAt: r.createdAt || r.requestedAt || r.date,
          reviewer: r.approvedBy || r.fbApprovedBy || r.reviewedBy,
          note: r.rejectReason || "",
        });
    }
  }
  for(const x of s.sales.filter(x=>x.special&&x.state!=="Cancelled"&&(admin||role==="F&B"||x.actor===user&&(role===x.terminal+" cashier"||customRole||can("reviewSpecial"))))){
    const r=x.special
    put("special",x,"Special discount #"+x.id+" · "+x.terminal,"Discounts",admin&&r.status==="Pending"?"reviewSpecial":null,{
      date:require("./business").saleDate(s.dailyConfig,x),terminal:x.terminal,amount:r.amount,state:r.status,mine:x.actor===user,done:r.status!=="Pending",reviewer:r.reviewedBy,note:r.response,
      details:[x.table,x.name,"Bill ETB "+x.total/100,"Paid ETB "+r.paid/100,r.reason].filter(Boolean).join(" · ")
    })
  }
  if(admin)for(const p of s.products.filter(p=>p.reviewRecipe))put("recipe",p,"Review converted recipe · "+p.name,"Stock","products",{done:false,state:"Review"})
  function request(
    kind,
    r,
    title,
    category,
    action,
    pending,
    allowed,
    extra = {},
  ) {
    const mine =
      r.actor === user && (!r.requestRole || r.requestRole === role);
    if (!allowed && !mine) return;
    put(kind, r, title, category, pending && allowed ? action : null, {
      mine,
      done: !pending,
      reviewer:
        r.reviewedBy || r.approvedBy || r.reviewer || r.receiver || undefined,
      note: r.reviewNote || r.response || undefined,
      ...extra,
    });
  }

  const definitions = [
    ["order", s.orders || [], "Purchase order", "Purchasing", "approveOrder", "Draft", "order"],
    ["budget", s.budgets || [], "Budget", "Finance", "approveBudget", "Draft", "budget"],
    ["leave", s.leaves || [], "Leave", "Staff", "reviewLeave", "Requested", "leave"],
    ["penalty", s.penalties || [], "Penalty", "Staff", "approvePenalty", "Draft", "penalty"],
    ["journal", (s.journals || []).filter((j) => j.manual), "Journal", "Finance", "post", "Draft", "draft"],
    ["payroll", s.payroll || [], "Payroll", "Staff", "release", "Draft", "payroll"],
  ];
  for (const [kind, list, title, category, action, state, create] of definitions) {
    for (const r of list) {
      const own = r.actor === user;
      if (own && !can(create)) continue;
      if (
        !own &&
        !can(action) &&
        !(kind === "journal" && can("reject"))
      )
        continue;
      const decision = kind === "journal" && !can("post") ? "reject" : action;
      request(
        kind,
        r,
        title +
          " #" +
          r.id +
          " · " +
          (r.name || r.memo || r.supplier || r.period || ""),
        category,
        decision,
        r.state === state,
        !own && can(decision),
        {
          amount: r.amount ?? r.net ?? r.total,
          details: [
            r.type,
            r.year,
            r.from,
            r.to,
            r.period,
            r.reason,
            r.memo,
            r.lines
              ?.map((l) =>
                Array.isArray(l)
                  ? l[0] + " " + l[1] / 100
                  : (l.name || l.item) + " · " + l.qty / 1000,
              )
              .join(", "),
          ]
            .filter(Boolean)
            .join(" · "),
        },
      );
    }
  }

  for (const r of s.requests || []) {
    if(role==="F&B") continue;
    const lines = Array.isArray(r.lines) && r.lines.length ? r.lines : null;
    const item = (s.stock || []).find((x) => x.id === r.item);
    const legacyAllowed =
      can("transfer") &&
      (grants[r.store] === "write" || role==="F&B"&&grants[r.store]==="read") &&
      (s.stock || []).some(
        (i) =>
          i.name === r.name &&
          i.store !== r.store &&
          grants[i.store] === "write" &&
          i.unit === item?.unit,
      );
    const approveAllowed = can("approveRequest");
    const visible =
      grants[r.store] !== "none" || approveAllowed || r.actor === user || admin;
    if (!visible) continue;
    const mine = r.actor === user && (!r.requestRole || r.requestRole === role);
    const action = lines || approveAllowed ? "approveRequest" : "transfer";
    const allowed = lines ? approveAllowed : legacyAllowed || approveAllowed;
    const availableOf = (l) => {
      const line = (s.stock || []).find(
        (i) => i.store === "Store" && i.materialId === l.materialId,
      );
      return line ? line.q : 0;
    };
    const title = lines
      ? r.store + " requests · " + lines.map((l) => l.name + " × " + l.qty / 1000 + " " + (l.unit || "") + " (available " + (l.available ?? availableOf(l)) / 1000 + ")").join(", ")
      : r.store + " requests · " + r.name + " × " + r.qty / 1000;
    request(
      "supply",
      r,
      title,
      "Stock",
      action,
      r.state === "Requested",
      allowed,
      { item: r.item, qty: r.qty, mine, lines: lines ? lines.length : 0, location: r.store, from: r.from || "Store" },
    );
  }

  for (const r of s.returns || []) {
    const sale = (s.sales || []).find((x) => x.id === r.sale);
    const terminal = (sale && sale.terminal) || r.terminal || "";
    const station = r.station || ((r.lines || [])[0] || {}).station || "";
    const isCashier = String(role || "").endsWith("cashier");
    const cashierMatch = isCashier && role === terminal + " cashier";
    const requester =
      r.actor === user ||
      (r.requestRole && r.requestRole === role) ||
      (isCashier && r.requestRole === role);
    const auditor = role === "F&B";
    if (!(admin || cashierMatch || auditor || requester || (station && role === station))) continue;
    const pending = r.state === "Received";
    const rejected = r.state === "Rejected";
    const items = (r.lines || []).map(
      (l) =>
        l.name +
        " × " +
        l.n +
        (l.condition === "Damaged" ? " (damaged)" : "") +
        (l.restockStores?.length ? " ← " + l.restockStores.join(", ") : ""),
    );
    put(
      "refund",
      r,
      (pending ? "Refund requested" : rejected ? "Refund rejected" : "Refund paid") +
        " · sale #" + r.sale + (station ? " · " + station : ""),
      "Refunds",
      (admin || cashierMatch) && pending ? "refund" : null,
      {
        date: r.date,
        amount: r.amount || 0,
        state: pending ? "Awaiting cashier" : rejected ? "Rejected" : r.state,
        mine: requester,
        done: !pending,
        location: station,
        terminal,
        sale: r.sale,
        refundId: r.id,
        requestedBy: r.actor,
        details: [
          items.join(", "),
          r.waiterName ? "Waiter " + r.waiterName : "",
          r.reason ? "Reason " + r.reason : "",
          rejected && r.rejectReason ? "Rejected: " + r.rejectReason : "",
          r.refundedBy ? "Paid by " + r.refundedBy : "",
        ]
          .filter(Boolean)
          .join(" · "),
        reviewer: r.refundedBy || r.rejectedBy || r.reviewedBy,
        note: r.rejectReason || r.reason,
      },
    );
  }

  for (const r of o.transfers || []) {
    const v2 = r.version === 2;
    const active = v2 ? r.status === "Pending" : ["Disputed", "In transit"].includes(r.status);
    const mine =
      r.actor === user && (!r.requestRole || r.requestRole === role);
    const reverse = v2 && r.from === "Main";
    const direction = reverse ? "Main → Butcher #" : "Butcher → Main #";
    const canReceive =
      (admin || (reverse ? role === "Butcher cashier" && can("dispatchCash") : role === "Main cashier" && can("receiveCash"))) && active;
    const label = v2 ? r.status : r.status === "Received" ? "Accepted" : r.status;
    const details = [r.note || r.reason, v2 ? null : "Older workflow"].filter(Boolean).join(" · ");
    if (canReceive)
      put("transfer", r, direction + r.id, "Cash", v2 ? "acceptTransfer" : "receive", {
        mine,
        done: false,
        state: label,
        amount: r.amount,
        details,
        receiver: r.decidedBy || r.receiver,
        legacyTransfer: !v2,
      });
    else if (mine && v2 && r.status === "Pending")
      put("transfer", r, direction + r.id, "Cash", "cancelTransfer", {
        mine: true,
        done: false,
        state: label,
        amount: r.amount,
        details,
        canCancelOnly: true,
      });
    else if (mine && active && !v2 && r.status === "Disputed" && role === "Butcher cashier")
      put("transfer", r, direction + r.id, "Cash", "opDrawer", {
        mine: true,
        done: false,
        state: label,
        amount: r.amount,
        details,
        receiver: r.receiver,
      });
    else if (mine)
      put("transfer", r, direction + r.id, "Cash", null, {
        mine: true,
        done: !active,
        state: label,
        amount: r.amount,
        details: mine && v2 && r.status === "Pending" ? "Waiting for " + (r.to || "Main") + " cashier" : details,
        receiver: r.decidedBy || r.receiver,
      });
    else if (!active && (main || butcher || audit))
      put("transfer", r, direction + r.id, "Cash", null, {
        done: true,
        state: label,
        amount: r.amount,
        details,
        receiver: r.decidedBy || r.receiver,
      });
  }

  for (const r of o.differences || []) {
    const assigned =
      admin ||
      (role === r.counter + " cashier" &&
        can(r.counter === "Main" ? "dayOps" : "dispatchCash"));
    if (!assigned && !audit) continue;
    request(
      "recount",
      r,
      r.counter + " cash difference",
      "Cash",
      "recount",
      !r.resolved,
      !r.resolved && assigned,
      {
        amount: r.expected,
        details: r.reason + " · Presented ETB " + r.amount / 100,
        counter: r.counter,
        state: r.resolved ? "Corrected" : "Recount",
      },
    );
  }

  for (const r of o.reports || []) {
    if(r.food)continue;
    if (grants[r.store] === "none") continue;
    if (
      !(
        audit ||
        (r.store === "Bar" && role === "Bar") ||
        (r.store === "Butcher" && role === "Butcher cashier")
      )
    )
      continue;
    request(
      "waste",
      r,
      r.store + " · " + r.name + " · " + r.diff / 1000 + " " + r.unit,
      "Stock",
      "review",
      r.status === "Pending",
      r.status === "Pending" &&
        audit &&
        can("approveStock") &&
        grants[r.store] === "write" &&
        r.actor !== user,
      {
        details: [r.reason, r.notes].filter(Boolean).join(" · "),
        amount: r.diff
          ? Math.round((Math.abs(r.diff) * (r.cost || 0)) / 1000)
          : undefined,
      },
    );
  }

  if (audit)
    for (const t of o.shifts || [])
      if (t.unverified)
        request(
          "return",
          { ...t, date: t.date, state: "Unverified" },
          "Automatic return · " + t.name,
          "Cash",
          "resolve",
          true,
          can("dailyAudit"),
          {
            amount: t.actual,
            details:
              "Shift #" +
              t.id +
              " · Expected ETB " +
              (t.expectedReturn || 0) / 100,
          },
        );

  for (const x of s.sales || []) {
    if (!(x.assumed && !x.corrected && x.state === "Settled")) continue;
    const businessDate = x.managedDate || x.date;
    const day = (o.days || []).find((d) => d.date === businessDate);
    if (!day || !["Closed", "Review"].includes(day.status)) continue;
    if ((day.checks || {})[x.terminal + " cash"]) continue;
    request(
      "correct",
      {
        ...x,
        id: x.id,
        date: businessDate,
        state: "Assumed cash",
      },
      "Correct assumed cash #" + x.id,
      "Cash",
      "correct",
      true,
      audit && can("dailyAudit") && x.actor !== user,
      {
        amount: x.due,
        details: (x.terminal || "") + " · " + (x.name || x.table || ""),
      },
    );
  }

  for (const d of o.days || []) {
    const checks = d.checks || {};
    if (d.status === "Open") {
      if (main && can("dayOps"))
        put("day", d, "Close business day", "Operations", "ops");
      if (audit && can("approveStock") && d.automaticSales)
        for (const store of locationsOf(s)) {
          if (grants[store] === "none" && role !== "F&B" && !admin) continue;
          const done = checks[store];
          if (done) continue;
          put(
            "stock" + store,
            d,
            (store === "Store" ? "Main Store" : store) + " stock audit",
            "Stock",
            role === "F&B" ? "opAudit" : "opStock",
            {
              date: d.date,
              done: false,
              state: "Pending",
              location: store,
            },
          );
        }
      continue;
    }
    if (audit && can("approveStock"))
      for (const store of locationsOf(s)) {
        if (grants[store] === "none" && role !== "F&B" && !admin) continue;
        const done = checks[store];
        put(
          "stock" + store,
          d,
          (store === "Store" ? "Main Store" : store) + " stock audit",
          "Stock",
          done ? null : role === "F&B" ? "opAudit" : "opStock",
          {
            date: d.date,
            done: !!done,
            state: done ? "Completed" : "Pending",
            location: store,
            reviewer: done?.user,
          },
        );
      }
    if (
      butcher &&
      can("submitCount") &&
      grants.Butcher === "write" &&
      !checks.Butcher &&
      d.snapshot?.some((i) => i.store === "Butcher") &&
      (!d.count ||
        (o.reports || []).some(
          (x) =>
            x.batch === d.count && ["Rejected", "Recount"].includes(x.status),
        ))
    )
      put("count", d, "Butcher closing count", "Stock", "opStock");
    if (!audit) continue;
    if (d.automaticSales && !d.handover) continue;
    if (d.assignment?.to === user)
      put(
        "custody",
        d,
        "Accept F&B custody",
        "Cash",
        "takeCustody",
        { amount: d.assignment.amount, done: false, state: "Pending" },
      );
    if (d.status === "Audited")
      put("closed", d, "Financial audit confirmed", "Cash", null, {
        done: true,
        state: "Audited",
        amount: d.hold,
        reviewer: d.admin,
      });
    for (const [account, amount] of d.reserved || []) {
      const counter = account === 1010 ? "Main" : "Butcher";
      const receipt = checks[counter + " cash"];
      if (receipt) {
        put(
          "receive" + counter,
          d,
          counter + " cashier receipt",
          "Cash",
          null,
          {
            counter,
            amount: receipt.amount ?? amount,
            done: true,
            state: "Accepted",
            reviewer: receipt.user,
            mine: receipt.user === user,
          },
        );
        continue;
      }
      if (
        !["Closed", "Review"].includes(d.status) ||
        d.assignment ||
        (d.owner && d.owner !== user)
      )
        continue;
      const problem = (o.differences || []).some(
        (x) => x.date === d.date && x.counter === counter && !x.resolved,
      );
      const allowed =
        !problem &&
        can("dailyAudit") &&
        (!d.owner || d.owner === user);
      put(
        "receive" + counter,
        d,
        counter + " cashier receipt",
        "Cash",
        allowed ? "cash" : null,
        {
          counter,
          amount,
          done: false,
          state: problem ? "Recount pending" : "Pending",
        },
      );
    }
    if (
      ["Closed", "Review"].includes(d.status) &&
      !d.assignment &&
      (!d.owner || d.owner === user)
    ) {
      const mealReview=s.sales.some(x=>x.mealInfo&&x.date===d.date&&x.state!=="Cancelled")
      const ready = ["Sales", "Bank", "Waiters", "Main cash", "Butcher cash",...(mealReview?["Employee allowances"]:[])].every(
        (k) => checks[k],
      );
      const allowed =
        ready && can("handover") && (!d.owner || d.owner === user);
      put(
        "finance",
        d,
        ready ? "Submit revenue handover" : mealReview&&!checks["Employee allowances"]?"Review employee allowances":"Financial review",
        "Cash",
        allowed ? "submit" : "opAudit",
        {
          amount: d.hold,
          done: false,
          state: ready ? "Ready" : "Pending",
        },
      );
    }
  }

  if (audit) {
    for (const e of o.late || [])
      if (!e.resolved)
        put(
          "late",
          { ...e, date: e.original.date },
          "Late offline voucher · " + e.original.date,
          "Cash",
          "opAudit",
          {
            done: false,
            state: "Review",
            details: (e.original.action || "") + " · " + (e.original.key || ""),
          },
        );
    for (const d of new Set([
      ...(s.closed || []),
      ...(s.sales || []).map((x) => x.date),
    ])) {
      if (d >= today || (o.days || []).some((x) => x.date === d)) continue;
      const a = (o.archives || []).find((x) => x.date === d);
      if (a?.status === "Audited") continue;
      if (
        a?.status === "Submitted"
          ? admin && a.submittedBy !== user
          : !a?.owner || a.owner === user
      )
        put(
          "archive",
          { date: d, state: a?.status || "Unaudited", owner: a?.owner },
          "Historical financial review · " + d,
          "Cash",
          "opAudit",
          { mine: a?.owner === user, done: false, date: d },
        );
    }
  }

  for (const h of o.handovers || []) {
    const pending = ["Submitted", "Disputed"].includes(h.status);
    const mine =
      h.actor === user && (!h.requestRole || h.requestRole === role);
    const canConfirm =
      h.status === "Submitted" &&
      admin &&
      h.actor !== user &&
      (h.parts || []).every((p) => p.bank || p.admin === user);
    const canResubmit =
      h.status === "Disputed" && !admin && h.actor === user && can("handover");
    const reviewDispute =
      h.status === "Disputed" && (admin || audit);
    const allowed = canConfirm || canResubmit || reviewDispute;
    if (!allowed && !mine) continue;
    const action = canConfirm
      ? "confirm"
      : canResubmit
        ? "submit"
        : reviewDispute
          ? "opAudit"
          : null;
    put(
      "handover",
      h,
      h.status === "Disputed"
        ? "Disputed revenue handover"
        : "Revenue handover",
      "Cash",
      action,
      {
        mine,
        done: !pending,
        state: h.status,
        amount: h.amount,
        details: h.reason || h.notes,
        reviewer: h.receiver,
      },
    );
  }

  const routine = (kind, title, rows, action) => {
    if (rows.length)
      put(kind, { date: today }, title + " · " + rows.length, "Routine", action);
  };
  if (can("settle"))
    routine(
      "payments",
      "Pending payments",
      (s.sales || []).filter(
        (x) =>
          x.state === "Pending" &&
          (!role.endsWith("cashier") ||
            role === x.terminal + " cashier"),
      ),
      "sales",
    );
  if (!admin && can("ticket"))
    routine(
      "tickets",
      "Station tickets",
      (s.tickets || []).filter(
        (x) =>
          require("./tickets").tracked(s.settings,x) && !["Handed over", "Cancelled"].includes(x.state) &&
          (role !== "Bar" || x.station === "Bar") &&
          (role !== "Chef" || x.station === "Kitchen"),
      ),
      "tickets",
    );
  if (can("receiveOrder"))
    routine(
      "deliveries",
      "Orders awaiting delivery",
      (s.orders || []).filter((x) =>
        ["Approved", "Partially received"].includes(x.state),
      ),
      "orders",
    );

  const alerts = (o.alerts || [])
    .filter(
      (a) =>
        a.who?.includes(role) ||
        (a.person === user && (!a.forRole || a.forRole === role)),
    )
    .map(({ id, text, date, read, time }) => ({
      id,
      requestedAt: time,
      text,
      date,
      read:
        Array.isArray(read) &&
        (read.includes(user) || read.includes(user + "|" + role)),
    }));
  items.sort(
    (a, b) =>
      String(b.date || "").localeCompare(String(a.date || "")) ||
      (Date.parse(b.requestedAt) || 0) - (Date.parse(a.requestedAt) || 0) ||
      (Number(b.id) || 0) - (Number(a.id) || 0),
  );
  return { items, alerts };
}
module.exports = { project };
