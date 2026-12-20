// The former trackKitchen flag controlled ticket creation, not progress.
function tracked(settings, ticket) {
  if (!["Kitchen", "Bar"].includes(ticket.station)) return true;
  const key = "progress" + ticket.station;
  return settings[key] === true && ticket.date >= (settings[key + "From"] || "");
}

function progressSettings(previous, input, day) {
  const next = {};
  for (const station of ["Kitchen", "Bar"]) {
    const key = "progress" + station;
    const value = input[key];
    next[key] = value === undefined ? previous[key] === true : value === true || value === "on";
    if (next[key]) next[key + "From"] = previous[key + "From"] || day;
  }
  return next;
}

module.exports = { tracked, progressSettings };
