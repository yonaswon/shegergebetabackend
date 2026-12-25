"use strict";

// Runtime compatibility for the Windows 7/8 legacy shell (Electron 22 / Node 16)
// and for older Node runtimes. On modern Node this module only feature-detects
// and leaves native behavior untouched.

(function installCompatibility() {
  const g = globalThis;

  if (!Array.prototype.findLast) {
    Object.defineProperty(Array.prototype, "findLast", {
      configurable: true,
      writable: true,
      value: function findLast(predicate, thisArg) {
        if (typeof predicate !== "function") throw new TypeError("predicate must be a function");
        for (let i = this.length - 1; i >= 0; i--) {
          const value = this[i];
          if (predicate.call(thisArg, value, i, this)) return value;
        }
        return undefined;
      },
    });
  }
  if (!Array.prototype.findLastIndex) {
    Object.defineProperty(Array.prototype, "findLastIndex", {
      configurable: true,
      writable: true,
      value: function findLastIndex(predicate, thisArg) {
        if (typeof predicate !== "function") throw new TypeError("predicate must be a function");
        for (let i = this.length - 1; i >= 0; i--) {
          if (predicate.call(thisArg, this[i], i, this)) return i;
        }
        return -1;
      },
    });
  }
  if (!Array.prototype.at) {
    Object.defineProperty(Array.prototype, "at", {
      configurable: true,
      writable: true,
      value: function at(index) {
        const length = this.length;
        const relative = Math.trunc(Number(index)) || 0;
        const position = relative < 0 ? length + relative : relative;
        if (position < 0 || position >= length) return undefined;
        return this[position];
      },
    });
  }
  if (!String.prototype.at) {
    Object.defineProperty(String.prototype, "at", {
      configurable: true,
      writable: true,
      value: function at(index) {
        const length = this.length;
        const relative = Math.trunc(Number(index)) || 0;
        const position = relative < 0 ? length + relative : relative;
        return position < 0 || position >= length ? undefined : this.charAt(position);
      },
    });
  }
  if (!String.prototype.replaceAll) {
    Object.defineProperty(String.prototype, "replaceAll", {
      configurable: true,
      writable: true,
      value: function replaceAll(search, replacement) {
        const text = String(this);
        if (search instanceof RegExp) {
          if (!search.global) throw new TypeError("replaceAll must be called with a global RegExp");
          return text.replace(search, replacement);
        }
        const find = String(search);
        if (find === "") return String(replacement) + text.split("").join(String(replacement)) + String(replacement);
        return text.split(find).join(String(replacement));
      },
    });
  }
  if (!Object.hasOwn) {
    Object.defineProperty(Object, "hasOwn", {
      configurable: true,
      writable: true,
      value: function hasOwn(object, property) {
        return object != null && Object.prototype.hasOwnProperty.call(Object(object), property);
      },
    });
  }
  if (!Object.groupBy) {
    Object.defineProperty(Object, "groupBy", {
      configurable: true,
      writable: true,
      value: function groupBy(items, callback) {
        if (items == null) throw new TypeError("items must not be null or undefined");
        if (typeof callback !== "function") throw new TypeError("callback must be a function");
        const out = Object.create(null);
        let index = 0;
        for (const item of items) {
          const key = String(callback(item, index++));
          if (!Object.prototype.hasOwnProperty.call(out, key)) out[key] = [];
          out[key].push(item);
        }
        return out;
      },
    });
  }
  if (!Map.groupBy) {
    Object.defineProperty(Map, "groupBy", {
      configurable: true,
      writable: true,
      value: function groupBy(items, callback) {
        if (items == null) throw new TypeError("items must not be null or undefined");
        if (typeof callback !== "function") throw new TypeError("callback must be a function");
        const out = new Map();
        let index = 0;
        for (const item of items) {
          const key = callback(item, index++);
          if (!out.has(key)) out.set(key, []);
          out.get(key).push(item);
        }
        return out;
      },
    });
  }
  if (!g.structuredClone) {
    const v8 = require("node:v8");
    g.structuredClone = function structuredClone(value) {
      return v8.deserialize(v8.serialize(value));
    };
  }
  if (!g.AbortSignal) {
    const { EventEmitter } = require("node:events");
    g.AbortSignal = class AbortSignal extends EventEmitter {
      constructor() {
        super();
        this.aborted = false;
        this.reason = undefined;
      }
    };
  }
  if (!g.AbortController) {
    g.AbortController = class AbortController {
      constructor() {
        this.signal = new g.AbortSignal();
      }
      abort(reason) {
        const signal = this.signal;
        if (signal.aborted) return;
        signal.aborted = true;
        signal.reason = reason === undefined ? Object.assign(new Error("This operation was aborted"), { name: "AbortError" }) : reason;
        signal.emit("abort", { type: "abort", target: signal });
      }
    };
  }
  function abortError(name, message) {
    const error = new Error(message);
    error.name = name;
    return error;
  }
  if (!g.AbortSignal.timeout) {
    Object.defineProperty(g.AbortSignal, "timeout", {
      configurable: true,
      writable: true,
      value: function timeout(milliseconds) {
        const controller = new g.AbortController();
        const ms = Number(milliseconds);
        const timer = setTimeout(() => {
          controller.abort(abortError("TimeoutError", "The operation was aborted due to timeout"));
        }, Number.isFinite(ms) && ms >= 0 ? ms : 0);
        if (timer && typeof timer.unref === "function") timer.unref();
        const signal = controller.signal;
        if (typeof signal.addEventListener === "function" && typeof timer !== "number") {
          signal.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
            },
            { once: true },
          );
        }
        return signal;
      },
    });
  }
  if (!g.AbortSignal.any) {
    Object.defineProperty(g.AbortSignal, "any", {
      configurable: true,
      writable: true,
      value: function any(signals) {
        const list = Array.from(signals || []);
        const controller = new g.AbortController();
        const aborted = list.find((signal) => signal && signal.aborted);
        if (aborted) {
          controller.abort(aborted.reason);
          return controller.signal;
        }
        const listeners = [];
        for (const signal of list) {
          if (!signal || typeof signal.addEventListener !== "function") continue;
          const listener = () => controller.abort(signal.reason);
          signal.addEventListener("abort", listener, { once: true });
          listeners.push([signal, listener]);
        }
        const result = controller.signal;
        if (typeof result.addEventListener === "function") {
          result.addEventListener(
            "abort",
            () => {
              for (const [signal, listener] of listeners) {
                try {
                  signal.removeEventListener("abort", listener);
                } catch {}
              }
            },
            { once: true },
          );
        }
        return result;
      },
    });
  }
  if (!g.crypto) g.crypto = require("node:crypto");
  if (g.crypto && !g.crypto.randomUUID) {
    const nodeCrypto = require("node:crypto");
    Object.defineProperty(g.crypto, "randomUUID", {
      configurable: true,
      writable: true,
      value: function randomUUID() {
        const bytes = nodeCrypto.randomBytes(16);
        bytes[6] = (bytes[6] & 0x0f) | 0x40;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;
        const hex = bytes.toString("hex");
        return (
          hex.slice(0, 8) +
          "-" +
          hex.slice(8, 12) +
          "-" +
          hex.slice(12, 16) +
          "-" +
          hex.slice(16, 20) +
          "-" +
          hex.slice(20)
        );
      },
    });
  }
  const fs = require("node:fs");
  if (!fs.rmSync) {
    fs.rmSync = function rmSync(target, options) {
      options = options || {};
      let stat;
      try {
        stat = fs.lstatSync(target);
      } catch (error) {
        if (options.force) return;
        throw error;
      }
      if (stat.isDirectory() && !stat.isSymbolicLink()) {
        if (options.recursive) {
          for (const name of fs.readdirSync(target)) {
            fs.rmSync(require("node:path").join(target, name), options);
          }
          fs.rmdirSync(target);
        } else {
          fs.rmdirSync(target);
        }
      } else {
        fs.unlinkSync(target);
      }
    };
  }

  // Minimal fetch implementation for Node 16 / Electron-as-Node builds that do
  // not expose a global fetch. Supports JSON/text/binary requests, headers,
  // redirects, AbortSignal timeouts and async-iterable response bodies.
  if (typeof g.fetch !== "function") {
    const http = require("node:http");
    const https = require("node:https");
    const zlib = require("node:zlib");
    const URL = require("node:url").URL;
    const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 16 });
    const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 16 });
    class CompatHeaders {
      constructor(init) {
        this._map = new Map();
        if (!init) return;
        if (typeof init.forEach === "function") {
          init.forEach((value, key) => this.append(key, value));
        } else if (Array.isArray(init)) {
          for (const [key, value] of init) this.append(key, value);
        } else {
          for (const [key, value] of Object.entries(init)) this.append(key, value);
        }
      }
      append(name, value) {
        const key = String(name).toLowerCase();
        const existing = this._map.get(key);
        const text = String(value);
        if (existing !== undefined && key !== "set-cookie") this._map.set(key, existing + ", " + text);
        else this._map.set(key, text);
      }
      set(name, value) {
        this._map.set(String(name).toLowerCase(), String(value));
      }
      get(name) {
        const value = this._map.get(String(name).toLowerCase());
        return value === undefined ? null : value;
      }
      has(name) {
        return this._map.has(String(name).toLowerCase());
      }
      entries() {
        return this._map.entries();
      }
      forEach(callback) {
        this._map.forEach((value, key) => callback(value, key, this));
      }
    }
    class CompatResponse {
      constructor(url, status, statusText, headers, stream, request) {
        this.url = url;
        this.status = status;
        this.statusText = statusText || "";
        this.ok = status >= 200 && status < 300;
        this.headers = headers;
        this._stream = stream;
        this._request = request;
        const iterator = stream ? stream[Symbol.asyncIterator].bind(stream) : null;
        const requestRef = request;
        this.body = stream
          ? {
              [Symbol.asyncIterator]: () => iterator(),
              cancel: () => {
                try {
                  if (requestRef) requestRef.destroy();
                } catch {}
                return Promise.resolve();
              },
            }
          : null;
      }
      async arrayBuffer() {
        const chunks = [];
        if (!this._stream) return new ArrayBuffer(0);
        for await (const chunk of this._stream) chunks.push(Buffer.from(chunk));
        const buffer = Buffer.concat(chunks);
        return buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
      }
      async text() {
        return Buffer.from(await this.arrayBuffer()).toString("utf8");
      }
      async json() {
        return JSON.parse(await this.text());
      }
    }
    function normalizeBody(body) {
      if (body == null) return null;
      if (Buffer.isBuffer(body) || typeof body === "string") return body;
      if (body instanceof Uint8Array) return Buffer.from(body);
      if (body instanceof ArrayBuffer) return Buffer.from(body);
      return String(body);
    }
    function makeAbortError(signal) {
      if (signal && signal.reason) return signal.reason;
      return abortError("AbortError", "This operation was aborted");
    }
    async function fetchCompat(input, init) {
      const options = init || {};
      let url;
      try {
        url = input instanceof URL ? input : new URL(String(input));
      } catch {
        throw new TypeError("Invalid URL");
      }
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new TypeError("Unsupported protocol: " + url.protocol);
      }
      let method = String(options.method || "GET").toUpperCase();
      let body = normalizeBody(options.body);
      const signal = options.signal;
      if (signal && signal.aborted) throw makeAbortError(signal);
      const headers = new CompatHeaders(options.headers);
      if (body != null && !headers.has("content-length")) {
        headers.set("content-length", Buffer.byteLength(body));
      }
      const redirectMode = options.redirect || "follow";
      let redirectCount = 0;
      while (true) {
        const requestBody = body;
        const requestHeaders = new CompatHeaders(headers);
        const response = await new Promise((resolve, reject) => {
          const transport = url.protocol === "https:" ? https : http;
          const request = transport.request(
            {
              protocol: url.protocol,
              hostname: url.hostname,
              port: url.port || undefined,
              path: url.pathname + url.search,
              method,
              agent: url.protocol === "https:" ? httpsAgent : httpAgent,
              headers: Object.fromEntries(requestHeaders.entries()),
            },
            (res) => {
              const responseHeaders = new CompatHeaders(res.headers);
              const encoding = String(responseHeaders.get("content-encoding") || "").toLowerCase();
              let stream = res;
              if (encoding === "gzip" || encoding === "deflate" || encoding === "br") {
                const decoder =
                  encoding === "br"
                    ? zlib.createBrotliDecompress()
                    : encoding === "gzip"
                      ? zlib.createGunzip()
                      : zlib.createInflate();
                res.pipe(decoder);
                stream = decoder;
              }
              if (signal && typeof signal.removeEventListener === "function") {
                res.once("close", () => signal.removeEventListener("abort", onAbort));
              }
              resolve(
                new CompatResponse(
                  url.toString(),
                  res.statusCode || 0,
                  res.statusMessage,
                  responseHeaders,
                  stream,
                  request,
                ),
              );
            },
          );
          const onAbort = () => {
            if (signal && typeof signal.removeEventListener === "function") {
              signal.removeEventListener("abort", onAbort);
            }
            request.destroy(makeAbortError(signal));
          };
          if (signal && typeof signal.addEventListener === "function") {
            signal.addEventListener("abort", onAbort, { once: true });
          }
          request.on("error", (error) => {
            if (signal && typeof signal.removeEventListener === "function") {
              signal.removeEventListener("abort", onAbort);
            }
            if (signal && signal.aborted) reject(makeAbortError(signal));
            else reject(error);
          });
          if (requestBody != null) request.write(requestBody);
          request.end();
        });
        if (
          response.status >= 300 &&
          response.status < 400 &&
          response.headers.has("location") &&
          redirectMode !== "manual"
        ) {
          if (redirectMode === "error") {
            try {
              response.body?.cancel?.();
            } catch {}
            throw new TypeError("Redirect encountered while redirect mode is set to error");
          }
          if (redirectCount++ >= 5) throw new TypeError("Too many redirects");
          const next = new URL(response.headers.get("location"), url);
          try {
            response.body?.cancel?.();
          } catch {}
          const changeToGet =
            response.status === 303 ||
            ((response.status === 301 || response.status === 302) && method === "POST");
          if (changeToGet) {
            method = "GET";
            body = null;
            headers.set("content-length", "0");
          }
          url = next;
          continue;
        }
        return response;
      }
    }
    Object.defineProperty(g, "fetch", {
      configurable: true,
      writable: true,
      value: fetchCompat,
    });
  }
})();

module.exports = {
  ready: true,
};
