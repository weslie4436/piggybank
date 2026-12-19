/**
 * 小豬銀行雲端帳本的儲存層：把 core.mjs 算出來的結果驗算後寫進 SQLite。
 *
 * 保證：
 * 1. 帳本（ledger 表）只能新增。資料庫層有觸發器擋 UPDATE／DELETE，程式也沒有這兩種語句。
 * 2. 每次寫入前驗算：舊紀錄一字不改、新紀錄的金額加總＝餘額變化、每筆的 balance_after 對得上、餘額不為負。
 *    驗算不過就整個請求作廢，什麼都不寫。
 * 3. 一個請求的所有變動在同一個交易裡寫入，不會只寫一半。
 * 4. 同一個操作編號（X-Op-Id）重送只會做一次：網路斷掉重試不會重複記帳。
 *
 * sql 介面（Durable Object 與 node:sqlite 各有一個薄轉接）：
 *   all(query, ...params) -> 物件陣列；run(query, ...params)；tx(fn) -> 交易
 */
import {
  SEED, handle, sha256, sanitizeImport, fingerprint, totalOf, restoreSeeded, bump, iso, uid,
} from "./core.mjs";

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS children (
     digest TEXT PRIMARY KEY,
     child_id TEXT NOT NULL UNIQUE,
     gen INTEGER NOT NULL,
     state TEXT NOT NULL,
     revision INTEGER NOT NULL,
     import_fp TEXT NOT NULL,
     import_rev INTEGER NOT NULL,
     import_audit TEXT NOT NULL DEFAULT '',
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS ledger (
     child_id TEXT NOT NULL,
     gen INTEGER NOT NULL,
     revision INTEGER NOT NULL,
     id TEXT NOT NULL,
     kind TEXT NOT NULL,
     amount INTEGER NOT NULL,
     balance_after INTEGER NOT NULL CHECK(balance_after >= 0),
     note TEXT NOT NULL,
     metadata TEXT NOT NULL,
     created_at TEXT NOT NULL,
     written_at TEXT NOT NULL,
     PRIMARY KEY (child_id, gen, revision)
   )`,
  `CREATE TRIGGER IF NOT EXISTS ledger_no_update BEFORE UPDATE ON ledger
     BEGIN SELECT RAISE(ABORT, 'ledger is append-only'); END`,
  `CREATE TRIGGER IF NOT EXISTS ledger_no_delete BEFORE DELETE ON ledger
     BEGIN SELECT RAISE(ABORT, 'ledger is append-only'); END`,
  `CREATE TABLE IF NOT EXISTS portraits (
     child_id TEXT NOT NULL,
     kind TEXT NOT NULL,
     data TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     PRIMARY KEY (child_id, kind)
   )`,
  `CREATE TABLE IF NOT EXISTS imports (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     digest TEXT NOT NULL,
     received_at TEXT NOT NULL,
     source TEXT NOT NULL,
     rev INTEGER NOT NULL,
     outcome TEXT NOT NULL,
     payload TEXT NOT NULL
   )`,
  `CREATE TRIGGER IF NOT EXISTS imports_no_update BEFORE UPDATE ON imports
     BEGIN SELECT RAISE(ABORT, 'imports are append-only'); END`,
  `CREATE TRIGGER IF NOT EXISTS imports_no_delete BEFORE DELETE ON imports
     BEGIN SELECT RAISE(ABORT, 'imports are append-only'); END`,
  `CREATE TABLE IF NOT EXISTS ops (
     op_id TEXT PRIMARY KEY,
     scope TEXT NOT NULL,
     status INTEGER NOT NULL,
     body TEXT NOT NULL,
     created_at INTEGER NOT NULL
   )`,
];

const MAX_IMPORT = 1500000;
const OP_TTL_MS = 3 * 24 * 60 * 60 * 1000;

class Invariant extends Error {}
function must(cond, what) { if (!cond) throw new Invariant(what); }

function stateOnly(child) {
  const copy = Object.assign({}, child);
  delete copy.ledger;
  return JSON.stringify(copy);
}

/** 驗算一個孩子這次請求的變動。old 可以是 null（新開戶）。回傳要新增的帳本列。 */
export function verifyChange(old, neu) {
  const oldLedger = old ? old.ledger : [];
  const oldTotal = old ? totalOf(old) : 0;
  const total = totalOf(neu);
  must(Number.isInteger(total) && total >= 0, "餘額不是非負整數");
  (neu.pigs || []).forEach((p) => must(Number.isInteger(p.value) && p.value >= 0, "撲滿金額不是非負整數"));
  must(neu.ledger.length >= oldLedger.length, "帳本變短了");
  for (let i = 0; i < oldLedger.length; i++) {
    must(JSON.stringify(oldLedger[i]) === JSON.stringify(neu.ledger[i]), "舊帳被改動：第 " + (i + 1) + " 筆");
  }
  // 絕對對帳：動帳之前，現有餘額必須等於帳本最後一筆的結餘（沒有帳就是 0）
  const lastAfter = oldLedger.length ? oldLedger[oldLedger.length - 1].balance_after : 0;
  must(lastAfter === oldTotal, "現有餘額（" + oldTotal + "）與帳本結餘（" + lastAfter + "）不符");
  const added = neu.ledger.slice(oldLedger.length);
  let running = oldTotal;
  let lastRev = oldLedger.length ? oldLedger[oldLedger.length - 1].revision : 0;
  added.forEach((r) => {
    must(Number.isInteger(r.amount), "金額不是整數");
    must(Number.isInteger(r.revision) && r.revision > lastRev, "版號沒有遞增");
    running += r.amount;
    must(r.balance_after === running, "balance_after 對不上：預期 " + running + "，實際 " + r.balance_after);
    lastRev = r.revision;
  });
  must(running === total, "餘額變化（" + (total - oldTotal) + "）與新帳加總（" + (running - oldTotal) + "）不符");
  must((neu.revision || 0) >= lastRev, "帳本版號落後");
  if (old) {
    must((neu.revision || 0) >= (old.revision || 0), "版號倒退");
    const oldClaims = old.claims || [];
    must((neu.claims || []).length >= oldClaims.length, "領取紀錄變少");
    for (let i = 0; i < oldClaims.length; i++) {
      must(JSON.stringify(oldClaims[i]) === JSON.stringify(neu.claims[i]), "領取紀錄被改動");
    }
    (old.grants || []).forEach((g) => {
      const now = (neu.grants || []).find((x) => x.id === g.id);
      must(!!now && now.amount === g.amount, "獎金紀錄被改動");
      if (g.claimed_at) must(now.claimed_at === g.claimed_at, "已領獎金被改動");
    });
    (old.exchanges || []).forEach((e) => {
      if (e.status !== "completed") return;
      const now = (neu.exchanges || []).find((x) => x.id === e.id);
      must(!!now && now.status === "completed" && now.requested_amount === e.requested_amount, "已完成的消費被改動");
    });
  }
  const seen = {};
  (neu.claims || []).forEach((c) => {
    must(!seen[c.period_key], "同一期領了兩次：" + c.period_key);
    seen[c.period_key] = 1;
  });
  return added;
}

export class LedgerStore {
  /**
   * cfg：{ pages, exchangePageVersion, inviteTokenHash, migrationOpen, maxChildren, now: () => Date, log }
   */
  constructor(sql, cfg) {
    this.sql = sql;
    this.cfg = Object.assign({ maxChildren: 40, migrationOpen: true, now: () => new Date(), log: () => {} }, cfg || {});
    this.vault = null;
    this.rows = new Map();     // digest -> { gen, import_fp, import_rev }
    this.chain = Promise.resolve();
    SCHEMA.forEach((q) => this.sql.run(q));
  }

  load() {
    const meta = {};
    this.sql.all("SELECT key, value FROM meta").forEach((r) => { meta[r.key] = r.value; });
    const vault = {
      guides: meta.guides ? JSON.parse(meta.guides) : { foot: 88, coin: 22 },
      inviteTokenHash: this.cfg.inviteTokenHash || "",
      children: [],
    };
    this.rows = new Map();
    this.sql.all("SELECT * FROM children ORDER BY created_at, digest").forEach((row) => {
      const child = JSON.parse(row.state);
      child.tokenHash = row.digest;
      child.ledger = this.sql.all(
        "SELECT id, kind, amount, balance_after, note, metadata, created_at, revision FROM ledger WHERE child_id = ? AND gen = ? ORDER BY revision",
        row.child_id, row.gen);
      vault.children.push(child);
      this.rows.set(row.digest, { gen: row.gen, import_fp: row.import_fp, import_rev: row.import_rev });
    });
    this.vault = vault;
    return vault;
  }

  /** 排隊執行：同一時間只處理一個請求，不會有兩筆互相踩到。 */
  request(req) {
    const run = this.chain.then(() => this.requestInner(req));
    this.chain = run.then(() => {}, () => {});
    return run;
  }

  async requestInner(req) {
    const method = String(req.method || "GET").toUpperCase();
    const now = this.cfg.now();
    if (!this.vault) this.load();
    const mutating = method !== "GET";
    const opId = mutating && /^[A-Za-z0-9_-]{8,64}$/.test(req.opId || "") ? req.opId : "";
    const scope = opId ? await sha256((req.key || "") + "|" + method + "|" + req.path) : "";
    if (opId) {
      const hit = this.sql.all("SELECT scope, status, body FROM ops WHERE op_id = ?", opId)[0];
      if (hit) {
        if (hit.scope !== scope) return { status: 409, body: { error: "op_conflict", message: "操作編號重複" } };
        return { status: hit.status, body: JSON.parse(hit.body) };
      }
    }
    let res;
    let opSaved = false;
    const saveOp = (r) => {
      if (!opId || r.status >= 500) return;
      this.sql.run("INSERT OR REPLACE INTO ops (op_id, scope, status, body, created_at) VALUES (?, ?, ?, ?, ?)",
        opId, scope, r.status, JSON.stringify(r.body), now.getTime());
      opSaved = true;
    };
    try {
      const pathOnly = String(req.path || "").split("?")[0];
      if (pathOnly === "/api/migrate" && method === "POST") res = await this.migrate(req.key || "", req.body || {}, now);
      else if (pathOnly === "/api/audit" && method === "GET") res = await this.audit(req.key || "");
      else res = await this.runCore(req, method, now, saveOp);   // 操作編號跟記帳寫在同一個交易裡
    } catch (err) {
      this.vault = null;   // 記憶體裡的可能髒了，下次從資料庫重讀
      if (err instanceof Invariant) {
        this.cfg.log("invariant", err.message, req.path);
        return { status: 500, body: { error: "ledger_check_failed", message: "帳務驗算沒過，這次操作沒有記帳" } };
      }
      this.cfg.log("error", String(err && err.stack || err), req.path);
      return { status: 500, body: { error: "internal_error", message: "保險庫暫時無法完成請求" } };
    }
    if (!opSaved) saveOp(res);
    if (opId && Math.random() < 0.05) this.sql.run("DELETE FROM ops WHERE created_at < ?", now.getTime() - OP_TTL_MS);
    return res;
  }

  async runCore(req, method, now, saveOp) {
    const work = structuredClone(this.vault);
    const portraits = [];
    const io = {
      now: now,
      pages: this.cfg.pages,
      exchangePageVersion: this.cfg.exchangePageVersion,
      maxChildren: this.cfg.maxChildren,
      putPortrait: (childId, kind, data) => { portraits.push({ childId: childId, kind: kind, data: data }); },
      getPortrait: (childId, kind) => {
        const row = this.sql.all("SELECT data FROM portraits WHERE child_id = ? AND kind = ?", childId, kind)[0];
        return row ? row.data : "";
      },
    };
    const res = await handle(work, io, req.path, req.key || "", { method: method, body: req.body || {} });
    this.commit(work, portraits, now, () => saveOp(res));
    return res;
  }

  /** 把 work 與目前快取的差異驗算後寫入，成功才換掉快取。 */
  commit(work, portraits, now, onTx) {
    const stamp = iso(now);
    const jobs = [];
    work.children.forEach((neu) => {
      const old = this.vault.children.find((c) => c.tokenHash === neu.tokenHash) || null;
      if (old && stateOnly(old) === stateOnly(neu) && old.ledger.length === neu.ledger.length) return;
      // 內容變了就一定有新版號
      if (old && (neu.revision || 0) === (old.revision || 0)) bump(neu);
      jobs.push({ old: old, neu: neu, added: verifyChange(old, neu) });
    });
    must(work.children.length >= this.vault.children.length, "帳號不見了");
    const guidesChanged = JSON.stringify(work.guides) !== JSON.stringify(this.vault.guides);
    if (!jobs.length && !portraits.length && !guidesChanged) { if (onTx) onTx(); return; }
    this.sql.tx(() => {
      if (onTx) onTx();
      jobs.forEach((job) => {
        const neu = job.neu;
        if (!job.old) {
          this.sql.run(
            "INSERT INTO children (digest, child_id, gen, state, revision, import_fp, import_rev, created_at, updated_at) VALUES (?, ?, 1, ?, ?, ?, 0, ?, ?)",
            neu.tokenHash, neu.id, stateOnly(neu), neu.revision, fingerprint(neu), stamp, stamp);
        } else {
          this.sql.run("UPDATE children SET state = ?, revision = ?, updated_at = ? WHERE digest = ?",
            stateOnly(neu), neu.revision, stamp, neu.tokenHash);
        }
        const gen = job.old ? this.rows.get(neu.tokenHash).gen : 1;
        this.insertLedger(neu.id, gen, job.added, stamp);
      });
      portraits.forEach((p) => {
        this.sql.run(
          "INSERT INTO portraits (child_id, kind, data, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(child_id, kind) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at",
          p.childId, p.kind, p.data, stamp);
      });
      if (guidesChanged) {
        this.sql.run("INSERT INTO meta (key, value) VALUES ('guides', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
          JSON.stringify(work.guides));
      }
    });
    jobs.forEach((job) => {
      if (!job.old) this.rows.set(job.neu.tokenHash, { gen: 1, import_fp: fingerprint(job.neu), import_rev: 0 });
    });
    this.vault = work;
  }

  insertLedger(childId, gen, rows, stamp) {
    rows.forEach((r) => {
      this.sql.run(
        "INSERT INTO ledger (child_id, gen, revision, id, kind, amount, balance_after, note, metadata, created_at, written_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        childId, gen, r.revision, r.id, r.kind, r.amount, r.balance_after, r.note, r.metadata, r.created_at, stamp);
    });
  }

  /* ---------- 搬家：裝置／中繼站備份 → 雲端 ---------- */
  async migrate(key, body, now) {
    if (!key) return { status: 401, body: { error: "unauthorized", message: "需要個人入口鑰匙" } };
    const digest = await sha256(key);
    if (digest === this.vault.inviteTokenHash) return { status: 200, body: { outcome: "invite" } };
    const stamp = iso(now);
    const existing = this.vault.children.find((c) => c.tokenHash === digest) || null;
    const done = (outcome, child) => ({
      status: 200,
      body: { outcome: outcome, revision: child ? child.revision : 0, total: child ? totalOf(child) : 0 },
    });
    if (!this.cfg.migrationOpen) {
      return existing ? done("kept", existing) : { status: 401, body: { error: "unauthorized", message: "入口鑰匙無效" } };
    }
    const source = ["device", "relay", "none"].indexOf(body.source) >= 0 ? body.source : "none";

    if (!body.child) {
      if (existing) return done("kept", existing);
      const seed = SEED.find((s) => s.token_hash === digest);
      if (!seed) return { status: 401, body: { error: "unauthorized", message: "入口鑰匙無效" } };
      // 裝置上沒有、備份也「確定沒有」才用開戶底稿；只是連不上備份就先等，免得拿舊餘額開戶
      if (body.relay_state !== "none") {
        return { status: 503, body: { error: "migration_pending", message: "還在找之前的存款紀錄，等一下再試" } };
      }
      const child = restoreSeeded(seed, now);
      this.create(child, "", "", stamp, 0, "seed");
      this.sql.run("INSERT INTO imports (digest, received_at, source, rev, outcome, payload) VALUES (?, ?, 'seed', 0, 'seeded', ?)",
        digest, stamp, JSON.stringify(seed));
      return done("seeded", child);
    }

    const payload = JSON.stringify(body.child);
    if (payload.length > MAX_IMPORT) return { status: 413, body: { error: "too_large", message: "資料太大" } };
    let clean;
    try {
      clean = sanitizeImport(body.child, digest, now);
    } catch (err) {
      this.archive(digest, stamp, source, 0, "rejected", payload);
      return { status: 400, body: { error: "validation_error", message: "帳本格式不正確：" + err.message } };
    }
    const child = clean.child;
    const ledgerSum = child.ledger.reduce((s, r) => s + r.amount, 0);
    const lastAfter = child.ledger.length ? child.ledger[child.ledger.length - 1].balance_after : 0;
    const gap = totalOf(child) - lastAfter;
    const audit = JSON.stringify({ total: totalOf(child), ledger_sum: ledgerSum, ledger_end: lastAfter, gap: gap, ok: gap === 0 && ledgerSum === totalOf(child), source: source, at: stamp });
    if (gap !== 0) {
      // 裝置上的餘額和它自己的帳本對不上：不改舊帳，補一筆看得見的差額，之後每筆才驗算得起來
      child.ledger.push({
        id: uid(),
        kind: "import_adjust",
        amount: gap,
        balance_after: totalOf(child),
        note: "搬家對帳差額",
        metadata: JSON.stringify({ ledger_end: lastAfter, device_total: totalOf(child) }),
        created_at: stamp,
        revision: bump(child),
      });
    }

    if (!existing) {
      if (this.vault.children.some((c) => c.id === child.id)) {
        this.archive(digest, stamp, source, child.revision, "rejected_id", payload);
        return { status: 409, body: { error: "id_conflict", message: "帳號編號重複" } };
      }
      if (this.vault.children.length >= this.cfg.maxChildren) {
        this.archive(digest, stamp, source, child.revision, "rejected_full", payload);
        return { status: 409, body: { error: "vault_full", message: "名額已滿" } };
      }
      this.create(child, clean.cover, clean.backdrop, stamp, child.revision, audit);
      this.archive(digest, stamp, source, child.revision, "created", payload);
      return done("created", child);
    }

    const row = this.rows.get(digest);
    if (child.revision <= row.import_rev || child.id !== existing.id) {
      this.archive(digest, stamp, source, child.revision, "kept", payload);
      return done("kept", existing);
    }
    if (fingerprint(existing) !== row.import_fp) {
      // 雲端已經有新的帳了，裝置上那份又比當初搬來的新：兩邊都留著，不自動合併
      this.archive(digest, stamp, source, child.revision, "conflict", payload);
      this.cfg.log("import_conflict", digest.slice(0, 12), "incoming rev " + child.revision);
      return done("conflict", existing);
    }
    // 搬來之後雲端還沒動過，而這份比較新：整本換成新的（舊的那一代留在資料庫裡）
    const gen = row.gen + 1;
    this.sql.tx(() => {
      this.sql.run(
        "UPDATE children SET gen = ?, state = ?, revision = ?, import_fp = ?, import_rev = ?, import_audit = ?, updated_at = ? WHERE digest = ?",
        gen, stateOnly(child), child.revision, fingerprint(child), child.revision, audit, stamp, digest);
      this.insertLedger(child.id, gen, child.ledger, stamp);
      this.putPortraits(child.id, clean.cover, clean.backdrop, stamp);
      this.sql.run("INSERT INTO imports (digest, received_at, source, rev, outcome, payload) VALUES (?, ?, ?, ?, 'superseded', ?)",
        digest, stamp, source, child.revision, payload);
    });
    this.vault.children[this.vault.children.indexOf(existing)] = child;
    this.rows.set(digest, { gen: gen, import_fp: fingerprint(child), import_rev: child.revision });
    return done("superseded", child);
  }

  create(child, cover, backdrop, stamp, importRev, audit) {
    this.sql.tx(() => {
      this.sql.run(
        "INSERT INTO children (digest, child_id, gen, state, revision, import_fp, import_rev, import_audit, created_at, updated_at) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?)",
        child.tokenHash, child.id, stateOnly(child), child.revision, fingerprint(child), importRev, audit, stamp, stamp);
      this.insertLedger(child.id, 1, child.ledger, stamp);
      this.putPortraits(child.id, cover, backdrop, stamp);
    });
    this.vault.children.push(child);
    this.rows.set(child.tokenHash, { gen: 1, import_fp: fingerprint(child), import_rev: importRev });
  }

  putPortraits(childId, cover, backdrop, stamp) {
    [["cover", cover], ["backdrop", backdrop]].forEach((p) => {
      if (!p[1]) return;
      this.sql.run(
        "INSERT INTO portraits (child_id, kind, data, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(child_id, kind) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at",
        childId, p[0], p[1], stamp);
    });
  }

  archive(digest, stamp, source, rev, outcome, payload) {
    this.sql.run("INSERT INTO imports (digest, received_at, source, rev, outcome, payload) VALUES (?, ?, ?, ?, ?, ?)",
      digest, stamp, source, rev, outcome, payload);
  }

  /** 對帳：直接從資料庫重算，確認餘額＝帳本加總。 */
  async audit(key) {
    if (!key) return { status: 401, body: { error: "unauthorized", message: "需要個人入口鑰匙" } };
    const digest = await sha256(key);
    const row = this.sql.all("SELECT * FROM children WHERE digest = ?", digest)[0];
    if (!row) return { status: 401, body: { error: "unauthorized", message: "入口鑰匙無效" } };
    const child = JSON.parse(row.state);
    const rows = this.sql.all("SELECT revision, amount, balance_after FROM ledger WHERE child_id = ? AND gen = ? ORDER BY revision", row.child_id, row.gen);
    const total = totalOf(child);
    // 第一筆之前的餘額：正常是 0；搬家來的帳若當初就對不上，差額會顯示在 opening_gap
    const opening = rows.length ? rows[0].balance_after - rows[0].amount : total;
    let running = opening;
    let broken = 0;
    rows.forEach((r) => {
      running += r.amount;
      if (running !== r.balance_after) { broken += 1; running = r.balance_after; }
    });
    return {
      status: 200,
      body: {
        ok: broken === 0 && running === total,
        total: total,
        ledger_rows: rows.length,
        ledger_end: running,
        opening_gap: opening,
        broken_rows: broken,
        revision: row.revision,
        generation: row.gen,
        import_audit: row.import_audit ? JSON.parse(row.import_audit) : null,
        imports: this.sql.all("SELECT received_at, source, rev, outcome FROM imports WHERE digest = ? ORDER BY id", digest),
      },
    };
  }
}
