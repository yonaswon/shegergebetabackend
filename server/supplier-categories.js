const clean = value => String(value ?? "").trim().replace(/\s+/g, " ");
const key = value => clean(value).normalize("NFKC").toLowerCase();

// Older databases only stored the label on each supplier.
function list(s) {
  const names = new Map();
  for (const value of [...(s.supplierCategories || []), ...(s.suppliers || []).map(x => x.category)]) {
    if (key(value) && !names.has(key(value))) names.set(key(value), clean(value));
  }
  return [...names.values()].sort((a,b) => a.localeCompare(b));
}
function selected(s, value) {
  if (!clean(value)) return "";
  const name = list(s).find(x => key(x) === key(value));
  if (!name) throw Error("Supplier category changed. Refresh and choose a saved category.");
  return name;
}
function manage(s,c) {
  const names = list(s);
  const previous = c.op === "categoryCreate" ? "" : selected(s,c.previous);
  if (c.op !== "categoryCreate" && !previous) throw Error("Choose a supplier category");
  const name = c.op === "categoryDelete" ? "" : clean(c.name);
  if (c.op !== "categoryDelete" && (!name || name.length > 80))
    throw Error("Enter a category name of up to 80 characters");
  if (names.some(x => x !== previous && key(x) === key(name)))
    throw Error("Supplier category already exists");
  if (previous) {
    for (const supplier of s.suppliers) {
      if (key(supplier.category) === key(previous)) supplier.category = name;
    }
    for (const q of s.purchaseReviews || []) {
      if (["Pending","Returned"].includes(q.state) && q.draft?.supplierChoice === "new" &&
          key(q.draft.supplierCategory) === key(previous)) {
        q.draft.supplierCategory = name;
        if(q.workflow === 1) q.revision++;
      }
    }
  }
  s.supplierCategories = names.filter(x => x !== previous);
  if (name) s.supplierCategories.push(name);
  return "Supplier category " + [previous,name].filter(Boolean).join(" → ");
}
module.exports = {list,selected,manage};
