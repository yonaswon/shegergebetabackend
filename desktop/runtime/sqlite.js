"use strict";

const fs = require("node:fs");
const path = require("node:path");

// SQLite compatibility layer.
// - Standard Windows 10/11 runtime: uses built-in node:sqlite (unchanged).
// - Legacy Windows 7/8 runtime (Electron 22 / Node 16): uses better-sqlite3
//   when present, otherwise the pure WebAssembly node-sqlite3-wasm package.
//   Both keep the standard SQLite file format.

require("./legacy-compat");

function normalizeParam(value) {
  if (value === undefined) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  return value;
}

// node-sqlite3-wasm implements SQLite locks with a "<database>.lock"
// directory. If the legacy process is killed during a write, that directory
// remains on disk and every later connection fails with "database is locked"
// until it is removed. Clear unowned leftovers before opening the database.
const openWasmPaths = new Map();
function wasmLockKey(file) {
  if (
    typeof file !== "string" ||
    !file ||
    file === ":memory:" ||
    /^file:/i.test(file)
  )
    return null;
  return path.resolve(file);
}
function clearStaleWasmLocks(file) {
  const key = wasmLockKey(file);
  if (!key || (openWasmPaths.get(key) || 0) > 0) return;
  for (const candidate of new Set([file, key])) {
    for (const suffix of [".lock", "-journal.lock", "-wal.lock", "-shm.lock"]) {
      const lock = candidate + suffix;
      try {
        if (!fs.lstatSync(lock).isDirectory()) continue;
        if (fs.readdirSync(lock).length) continue;
        fs.rmdirSync(lock);
      } catch {}
    }
  }
}

function sleepSync(milliseconds) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
  } catch {
    const end = Date.now() + milliseconds;
    while (Date.now() < end) {
      // Best-effort busy wait when Atomics.wait is unavailable.
    }
  }
}

function isBusyError(error) {
  return /database is locked|database table is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(
    String((error && error.message) || error || ""),
  );
}

function retryBusy(operation, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let delay = 5;
  for (;;) {
    try {
      return operation();
    } catch (error) {
      if (!isBusyError(error) || Date.now() >= deadline) throw error;
      sleepSync(delay);
      delay = Math.min(50, delay * 2);
    }
  }
}

function normalizeArgs(args) {
  if (!args.length) return undefined;
  if (args.length === 1) {
    const only = args[0];
    if (Array.isArray(only)) return only.map(normalizeParam);
    if (only && typeof only === "object" && !Buffer.isBuffer(only) && !(only instanceof Uint8Array)) {
      const out = {};
      for (const [key, value] of Object.entries(only)) out[key] = normalizeParam(value);
      return out;
    }
    return normalizeParam(only);
  }
  return args.map(normalizeParam);
}

class NativeStatement {
  constructor(statement) {
    this.statement = statement;
  }
  get(...args) {
    const values = args.map(normalizeParam);
    return retryBusy(() => this.statement.get(...values));
  }
  all(...args) {
    const values = args.map(normalizeParam);
    return retryBusy(() => this.statement.all(...values));
  }
  run(...args) {
    const values = args.map(normalizeParam);
    const result = retryBusy(() => this.statement.run(...values));
    if (result && typeof result === "object") {
      return {
        ...result,
        changes: Number(result.changes || 0),
        lastInsertRowid: result.lastInsertRowid,
      };
    }
    return result;
  }
  iterate(...args) {
    const values = args.map(normalizeParam);
    if (typeof this.statement.iterate === "function") return retryBusy(() => this.statement.iterate(...values));
    throw new Error("Prepared statement iteration is not supported by this SQLite provider");
  }
  finalize() {
    if (typeof this.statement.finalize === "function") this.statement.finalize();
  }
}

class NativeDatabaseSync {
  constructor(file, options) {
    this.database = new this.constructor.Driver(file, options);
    this.statements = new Map();
  }
  get inTransaction() {
    return !!(this.database && (this.database.inTransaction || this.database.isTransaction));
  }
  prepare(sql) {
    // Repeated prepares used to retain every copy and its last bound
    // values (including the entire snapshot) until this database closed.
    const cached = this.statements.get(sql);
    if (cached) return cached;
    const statement = new NativeStatement(retryBusy(() => this.database.prepare(sql)));
    this.statements.set(sql, statement);
    return statement;
  }
  exec(sql) {
    return retryBusy(() => this.database.exec(sql));
  }
  close() {
    for (const statement of this.statements.values()) {
      try {
        statement.finalize();
      } catch {}
    }
    this.statements.clear();
    return this.database.close();
  }
}

class WasmStatement {
  constructor(database, statement) {
    this.database = database;
    this.statement = statement;
  }
  get(...args) {
    const values = normalizeArgs(args);
    return retryBusy(() =>
      values === undefined ? this.statement.get() : this.statement.get(values),
    );
  }
  all(...args) {
    const values = normalizeArgs(args);
    return retryBusy(() =>
      values === undefined ? this.statement.all() : this.statement.all(values),
    );
  }
  run(...args) {
    const values = normalizeArgs(args);
    const result = retryBusy(() =>
      values === undefined ? this.statement.run() : this.statement.run(values),
    );
    return {
      changes: Number((result && result.changes) || 0),
      lastInsertRowid: result ? result.lastInsertRowid : undefined,
    };
  }
  iterate(...args) {
    const values = normalizeArgs(args);
    return retryBusy(() =>
      values === undefined ? this.statement.iterate() : this.statement.iterate(values),
    );
  }
  finalize() {
    if (this.statement && !this.statement.isFinalized) this.statement.finalize();
  }
}

class WasmDatabaseSync {
  constructor(file, options) {
    clearStaleWasmLocks(file);
    if (options && (options.readOnly || options.readonly)) {
      this.database = new this.constructor.Driver(file || ":memory:", { readOnly: true });
    } else {
      this.database = new this.constructor.Driver(file || ":memory:");
    }
    this.statements = new Map();
    this.lockKey = wasmLockKey(file);
    this.closed = false;
    if (this.lockKey)
      openWasmPaths.set(
        this.lockKey,
        (openWasmPaths.get(this.lockKey) || 0) + 1,
      );
  }
  prepare(sql) {
    // SQLite cannot VACUUM while other prepared statements are still active.
    // Finalize cached statements before starting a VACUUM statement.
    if (/^\s*vacuum\b/i.test(sql)) {
      for (const open of this.statements.values()) {
        try {
          open.finalize();
        } catch {}
      }
      this.statements.clear();
    }
    // Repeated prepares used to retain every copy and its last bound
    // values (including the entire snapshot) until this database closed.
    const cached = this.statements.get(sql);
    if (cached) return cached;
    const statement = new WasmStatement(
      this.database,
      retryBusy(() => this.database.prepare(sql)),
    );
    this.statements.set(sql, statement);
    return statement;
  }
  exec(sql) {
    if (/(^|;)\s*vacuum\b/i.test(sql)) {
      for (const open of this.statements.values()) {
        try {
          open.finalize();
        } catch {}
      }
      this.statements.clear();
    }
    return retryBusy(() => this.database.exec(sql));
  }
  close() {
    if (this.closed) return false;
    this.closed = true;
    for (const statement of this.statements.values()) {
      try {
        statement.finalize();
      } catch {}
    }
    this.statements.clear();
    try {
      return this.database.close();
    } finally {
      if (this.lockKey) {
        const remaining = (openWasmPaths.get(this.lockKey) || 1) - 1;
        if (remaining > 0) openWasmPaths.set(this.lockKey, remaining);
        else openWasmPaths.delete(this.lockKey);
      }
    }
  }
}

let cachedProvider = null;

function selectProvider() {
  if (cachedProvider) return cachedProvider;
  const forced = String(process.env.SG_SQLITE_PROVIDER || "").toLowerCase();
  if (forced !== "wasm" && forced !== "wasm:node-sqlite3-wasm") {
    try {
      const native = require("node:sqlite");
      if (native && typeof native.DatabaseSync === "function") {
        class NodeDatabaseSync extends NativeDatabaseSync {}
        NodeDatabaseSync.Driver = function Driver(file, options) {
          return options === undefined
            ? new native.DatabaseSync(file)
            : new native.DatabaseSync(file, options);
        };
        cachedProvider = { name: "node:sqlite", DatabaseSync: NodeDatabaseSync };
        return cachedProvider;
      }
    } catch {
      // Older Node (Electron 22 / Node 16) has no node:sqlite.
    }
  }
  if (forced !== "wasm" && forced !== "wasm:node-sqlite3-wasm" && forced !== "node" && forced !== "node:sqlite") {
    try {
      const BetterSqlite3 = require("better-sqlite3");
      if (typeof BetterSqlite3 === "function") {
        class BetterDatabaseSync extends NativeDatabaseSync {}
        BetterDatabaseSync.Driver = function Driver(file, options) {
          return options === undefined
            ? new BetterSqlite3(file)
            : new BetterSqlite3(file, options);
        };
        cachedProvider = { name: "better-sqlite3", DatabaseSync: BetterDatabaseSync };
        return cachedProvider;
      }
    } catch {
      // better-sqlite3 is optional; fall through to WASM.
    }
  }
  try {
    const wasm = require("node-sqlite3-wasm");
    if (wasm && typeof wasm.Database === "function") {
      class WasmProviderDatabaseSync extends WasmDatabaseSync {}
      WasmProviderDatabaseSync.Driver = wasm.Database;
      cachedProvider = { name: "node-sqlite3-wasm", DatabaseSync: WasmProviderDatabaseSync };
      return cachedProvider;
    }
  } catch (error) {
    throw new Error(
      "No SQLite provider is available. Standard builds use Node's built-in node:sqlite; legacy builds require node-sqlite3-wasm or better-sqlite3. " +
        (error && error.message ? error.message : ""),
    );
  }
  throw new Error("No SQLite provider is available for this Node runtime");
}

class DatabaseSync {
  constructor(file, options) {
    const provider = selectProvider();
    return new provider.DatabaseSync(file, options);
  }
}

module.exports = {
  DatabaseSync,
  providerName: () => selectProvider().name,
};
