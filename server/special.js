// All values are integer cents. Sales keep their original lines and stock movements.
function review({ s, c, d, user, check, find, journal, notify, add }) {
  const x = find(s.sales, c.id),
    r = x.special;
  check(
    x.date <= d && r?.status === "Pending" && x.state === "Settled",
    "This request is no longer pending on a settled receipt",
  );
  check(["Approved", "Rejected"].includes(c.decision), "Choose a decision");
  const reason = String(c.reason || "")
    .trim()
    .slice(0, 200);
  check(c.decision === "Approved" || reason, "Give a rejection reason");
  Object.assign(r, {
    status: c.decision,
    reviewedBy: user,
    reviewDate: d,
    reviewedAt: new Date().toISOString(),
    response: reason,
  });
  if (r.status === "Approved") x.discount = r.amount;
  else {
    const extra = r.amount;
    const tax = r.fullTax - x.tax;
    const drink = r.fullDrink - r.paidDrink;
    const j = journal("Rejected special discount #" + x.id, [
      [1060, extra],
      [4000, -extra + tax + drink],
      [4010, -drink],
      [2010, -tax],
    ]);
    r.journal = j.id;
    if (x.date < d) x.managedDate = d;
    x.state="Pending";
    x.due += extra;
    x.tax += tax;
    r.outstanding=extra;
    add(s.cashEvents, {
      kind: "Rejected discount · awaiting payment",
      sale: x.id,
      waiter: x.waiter,
      amount: 0,
      cash: 0,
      drawer: x.drawer,
      time: r.reviewedAt,
    });
  }
  notify(
    s.ops,
    [x.terminal + " cashier"],
    "Special discount #" +
      x.id +
      " · " +
      c.decision +
      " · ETB " +
      r.amount / 100 +
      (reason ? " · " + reason : ""),
    d,
  );
  return "#" + x.id + " · " + c.decision + " · " + reason;
}
function match({
  s,
  c,
  d,
  user,
  u,
  check,
  find,
  journal,
  add,
  verified,
  money,
  balance,
}) {
  const x = find(s.sales, c.ids[0]);
  check(
    c.ids.length === 1 &&
      x.date === d &&
      x.special &&
      (x.state === "Settled"||x.special.outstanding>0) &&
      !x.reimbursed &&
      !x.tipPaid &&
      (!x.bank || !x.replaced || x.mode !== "float") &&
      (u.role === "Admin" || u.role === x.terminal + " cashier"),
    "Choose an eligible special discount receipt",
  );
  const cash = money(c.cash, true),
    bank = (x.special.outstanding||x.cash) - cash;
  check(
    s.payproof &&
      verified?.state === "Verified" &&
      verified.provider === String(c.provider) &&
      bank > 0,
    "Select a verified transfer",
  );
  const amount = money(verified.amount),
    tip = amount - bank;
  check(
    amount === money(c.confirmedAmount) &&
      tip >= 0 &&
      (!tip || +c.tipWaiter === x.waiter),
    "Check the amount and tip recipient",
  );
  const old = s.proofs.find((p) => p.provider === verified.provider);
  check(
    (!old || old.state === "Verified") &&
      !s.proofs.some(
        (p) => p !== old && p.ref === verified.ref && p.bank === verified.bank,
      ),
    "Already connected or under review",
  );
  const fields = {
    ...verified,
    amount,
    state: "Connected",
    sale: x.id,
    sales: [x.id],
    paymentKey: c.key,
  };
  const proof = old ? Object.assign(old, fields) : add(s.proofs, fields);
  const outstanding=x.special.outstanding||0;
  const float = !outstanding&&x.mode === "float";
  if (float) {
    const w = find(s.people, x.waiter);
    check(
      !x.shift || s.ops.shifts.some((t) => t.id === x.shift && !t.end),
      "Waiter shift is closed",
    );
    w.cash -= bank;
  } else if(!outstanding) check(balance(x.drawer) >= bank, "Reconcile drawer first");
  const j = journal("Special receipt transfer #" + x.id, [
    [1050, amount],
    [2020, -tip],
    [outstanding?1060:float ? 1030 : x.drawer, -bank],
  ]);
  const time = new Date().toISOString();
  (x.special.matches ??= []).push({
    proof: proof.id,
    bank,
    tip,
    user,
    time,
    journal: j.id,
  });
  if(outstanding){x.special.outstanding-=bank;if(!x.special.outstanding)x.state="Settled"}else x.cash = cash;
  x.bank += bank;
  x.tip += tip;
  x.proof = proof.id;
  x.replaced = !float;
  x.special.defaultCash = Math.max(0, (x.special.defaultCash || 0) - bank);
  add(s.cashEvents, {
    kind: "Special receipt bank payment",
    sale: x.id,
    waiter: x.waiter,
    amount: float ? -bank : 0,
    drawer: x.drawer,
    bank,
    tip,
    proof: proof.id,
    time,
  });
  return "#" + x.id + " · " + verified.ref;
}
module.exports = { review, match };
