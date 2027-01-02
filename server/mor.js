// Ministry of Revenue public TIN / taxpayer lookup.
// The public MOR QR page calls GET /website-api/invoices/{tin}.
// This module is server-only: browsers must not call MOR directly (CORS and trust).
const https = require("node:https");
const tls = require("node:tls");
const MOR_CA = require("./mor-ca");
const BASE = "https://www.mor.gov.et/website-api";
const LOOKUP_TTL_MS = 6 * 3600 * 1000;
const nativeFetch = globalThis.fetch;
const cache = new Map();

function digits(value) {
  return String(value ?? "").replace(/[\s-]/g, "").trim();
}
function validTin(value) {
  return /^\d{10}$/.test(digits(value));
}
function text(value, max = 200) {
  const s = String(value ?? "").replace(/\s+/g, " ").trim();
  return s ? s.slice(0, max) : null;
}
function normalizeResponse(tin, payload, fetchedAt = new Date().toISOString()) {
  const taxpayer = payload?.taxpayer || {};
  const orders = (Array.isArray(payload?.orders) ? payload.orders : []).map((o) => ({
    orderNumber: text(o?.ORDER_NUMBER ?? o?.orderNumber, 60),
    receiptType: text(o?.RECEIPT_TYPE ?? o?.receiptType, 80),
    fromTo: text(o?.FROM_TO ?? o?.fromTo, 80),
    pad: Number.isFinite(Number(o?.PAD ?? o?.pad)) ? Number(o?.PAD ?? o?.pad) : null,
    orderDate: text(o?.ORDER_DATE ?? o?.orderDate, 40),
    status: text(o?.STATUS ?? o?.status, 60) || "Not Printed",
  }));
  return {
    ok: true,
    found: true,
    status: "verified",
    tin: digits(tin),
    name: text(taxpayer.name, 200),
    nameAmharic: text(taxpayer.nameAmharic ?? taxpayer.amharicName, 200),
    taxAuthority: text(taxpayer.taxAuthority, 120),
    taxCenter: text(taxpayer.taxCenter, 120),
    region: text(taxpayer.region, 120),
    orders,
    source: BASE + "/invoices/" + digits(tin),
    fetchedAt,
  };
}
function morRequest(tin, timeoutMs) {
  return new Promise((resolve) => {
    const url = BASE + "/invoices/" + encodeURIComponent(tin);
    const ca = [...tls.rootCertificates, MOR_CA.intermediate, MOR_CA.root];
    const req = https.request(url, {
      method: "GET",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      ca,
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      let bytes = 0;
      res.on("data", (chunk) => {
        bytes += chunk.length;
        if (bytes > 2_000_000) { req.destroy(); resolve({ error: "invalid_response", errorMessage: "MOR response too large" }); return; }
        chunks.push(chunk);
      });
      res.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        let payload = null;
        try { payload = body ? JSON.parse(body) : null; } catch {}
        resolve({ status: res.statusCode, payload, body });
      });
    });
    req.on("timeout", () => req.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })));
    req.on("error", (error) => resolve({ error: error.code === "ETIMEDOUT" || /timeout/i.test(error.message) ? "timeout" : "network_error", errorMessage: error.message }));
    req.end();
  });
}
async function lookupTin(rawTin, options = {}) {
  const tin = digits(rawTin);
  if (!validTin(tin)) {
    return { ok: false, found: false, status: "invalid", error: "TIN must be exactly 10 digits" };
  }
  const now = Date.now();
  const cached = cache.get(tin);
  if (!options.fresh && cached && now - cached.at < LOOKUP_TTL_MS) {
    return { ...cached.value, cached: true };
  }
  if (options.cacheOnly) return null;
  const timeoutMs = Math.max(1000, Math.min(30000, Number(options.timeoutMs) || 12000));
  const injected = options.fetchImpl || (globalThis.fetch !== nativeFetch ? globalThis.fetch : null);
  let responseStatus = null, payload = null, failure = null;
  if (injected) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await injected(BASE + "/invoices/" + encodeURIComponent(tin), {
        method: "GET",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        signal: controller.signal,
      });
      responseStatus = res.status;
      if (res.status === 404) {
        return { ok: true, found: false, status: "not_found", tin, name: null, source: BASE + "/invoices/" + tin, fetchedAt: new Date().toISOString() };
      }
      if (!res.ok) failure = { status: "server_error", httpStatus: res.status, error: "MOR lookup failed (" + res.status + ")" };
      else {
        try { payload = await res.json(); }
        catch { failure = { status: "invalid_response", error: "MOR returned invalid JSON" }; }
      }
    } catch (error) {
      failure = { status: error?.name === "AbortError" ? "timeout" : "network_error", error: error?.name === "AbortError" ? "MOR lookup timed out" : "Could not reach the Ministry of Revenue" };
    } finally { clearTimeout(timer); }
  } else {
    const result = await morRequest(tin, timeoutMs);
    if (result.error) failure = { status: result.error, error: result.error === "timeout" ? "MOR lookup timed out" : result.error === "invalid_response" ? (result.errorMessage || "MOR returned invalid JSON") : "Could not reach the Ministry of Revenue", detail: result.errorMessage || null };
    else if (result.status === 404) {
      return { ok: true, found: false, status: "not_found", tin, name: null, source: BASE + "/invoices/" + tin, fetchedAt: new Date().toISOString() };
    } else if (result.status < 200 || result.status >= 300) {
      failure = { status: "server_error", httpStatus: result.status, error: "MOR lookup failed (" + result.status + ")" };
    } else if (!result.payload) {
      failure = { status: "invalid_response", error: "MOR returned invalid JSON" };
    } else payload = result.payload;
  }
  if (failure) return { ok: false, found: false, status: failure.status, tin, httpStatus: failure.httpStatus || null, error: failure.error, detail: failure.detail || null };
  const value = normalizeResponse(tin, payload);
  if (!value.name) {
    return { ok: false, found: false, status: "invalid_response", tin, error: "MOR response did not include a business name" };
  }
  cache.set(tin, { at: now, value });
  return value;
}
function verificationFromLookup(result, actor = "") {
  if (!result) return null;
  return {
    status: result.status || (result.found ? "verified" : "not_found"),
    tin: result.tin || null,
    name: result.name || null,
    nameAmharic: result.nameAmharic || null,
    taxAuthority: result.taxAuthority || null,
    taxCenter: result.taxCenter || null,
    region: result.region || null,
    orders: Array.isArray(result.orders) ? result.orders.slice(0, 50) : [],
    source: result.source || null,
    fetchedAt: result.fetchedAt || new Date().toISOString(),
    checkedBy: actor || null,
  };
}
function parseOrderRange(fromTo) {
  const raw = String(fromTo || "");
  const parts = raw.split(/\s*-\s*/).map((x) => x.replace(/\D/g, "")).filter(Boolean);
  if (parts.length !== 2) return null;
  const from = Number(parts[0]), to = Number(parts[1]);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return null;
  return { from, to, width: parts[0].length };
}
function validateFsNumber(verification, fs) {
  const orders = Array.isArray(verification?.orders) ? verification.orders : [];
  const ranges = orders.map((order) => ({ order, range: parseOrderRange(order.fromTo) })).filter((x) => x.range);
  if (!ranges.length) return { checked: false, ok: true, reason: null, matchingOrder: null };
  const raw = String(fs ?? "").replace(/\s/g, "").trim();
  if (!raw) return { checked: true, ok: false, reason: "FS No. is required to match the supplier's MOR receipt orders", matchingOrder: null };
  const digitsOnly = raw.replace(/\D/g, "");
  if (!digitsOnly || digitsOnly.length !== raw.length) return { checked: true, ok: false, reason: "FS No. must be numeric to match the supplier's MOR receipt orders", matchingOrder: null };
  const value = Number(digitsOnly);
  if (!Number.isFinite(value)) return { checked: true, ok: false, reason: "FS No. is not a valid number", matchingOrder: null };
  const hit = ranges.find(({ range }) => value >= range.from && value <= range.to);
  if (hit) return { checked: true, ok: true, reason: null, matchingOrder: hit.order.orderNumber || null };
  return { checked: true, ok: false, reason: "FS No. " + raw + " is not inside any receipt order assigned to this TIN at the Ministry of Revenue", matchingOrder: null };
}
function clearCache() {
  cache.clear();
}
module.exports = { BASE, lookupTin, normalizeResponse, verificationFromLookup, validateFsNumber, parseOrderRange, validTin, digits, clearCache };
