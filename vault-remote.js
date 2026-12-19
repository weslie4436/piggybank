/**
 * 小豬銀行：帳本正本在雲端（cloud/worker）。這支只負責
 * 1. 把畫面的請求送到雲端帳本（鑰匙放在 Authorization，不進網址）；
 * 2. 寫入類請求帶操作編號，網路斷掉自動重送也不會重複記帳；
 * 3. 第一次用新版開啟時，把這台裝置（或舊的加密備份）上的帳本搬上雲端；
 * 4. 沒網路時讓畫面先看到上次的餘額（只能看，不能記帳）。
 *
 * 這台裝置不再保存帳本，也不自己算餘額。
 */
(function (root) {
  const CFG = root.PIGGY_LEDGER || {};
  const ORIGIN = String(CFG.origin || "").replace(/\/$/, "");
  if (!ORIGIN) return;

  const OLD_DB = "piggybank-local";
  const FLAG = "piggybank.cloudLedger.";
  const CACHE = "piggybank.last.";
  const CACHED_PATHS = /^\/api\/(door|state|ledger)(\?|$)/;
  let state = "idle";   // idle | saving | saved | waiting

  function announce(kind) {
    if (kind !== "updated") {
      if (state === kind) return;
      state = kind;
    }
    try { root.dispatchEvent(new CustomEvent("piggy:cloud", { detail: { kind: kind } })); } catch (err) {}
  }

  function hex(buf) {
    return Array.from(new Uint8Array(buf)).map(function (b) { return b.toString(16).padStart(2, "0"); }).join("");
  }
  const digests = new Map();
  function digestOf(key) {
    if (!digests.has(key)) {
      digests.set(key, crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)).then(hex));
    }
    return digests.get(key);
  }
  function opId() { return hex(crypto.getRandomValues(new Uint8Array(12))); }
  function lsGet(name) { try { return localStorage.getItem(name) || ""; } catch (err) { return ""; } }
  function lsSet(name, value) { try { localStorage.setItem(name, value); } catch (err) {} }

  /** 送一次請求。回傳 { res: { ok, status }, j }；連不上就 reject。 */
  function send(path, key, init, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(function () { ctrl.abort(); }, timeoutMs || 10000);
    const headers = Object.assign({}, init.headers || {});
    if (key) headers.Authorization = "Bearer " + key;
    return fetch(ORIGIN + path, {
      method: init.method || "GET",
      headers: headers,
      body: init.body,
      signal: ctrl.signal,
      cache: "no-store",
    }).then(function (res) {
      return res.json().then(function (j) { return { res: { ok: res.ok, status: res.status }, j: j }; })
        .catch(function () { return { res: { ok: false, status: res.status }, j: null }; });
    }).finally(function () { clearTimeout(timer); });
  }

  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  /** 寫入類請求：同一個操作編號重送，雲端只會做一次。 */
  async function sendWrite(path, key, method, body, timeoutMs) {
    const headers = { "Content-Type": "application/json", "X-Op-Id": opId() };
    const payload = JSON.stringify(body || {});
    let lastErr = null;
    for (let i = 0; i < 3; i++) {
      try {
        const x = await send(path, key, { method: method, headers: headers, body: payload }, timeoutMs);
        // 5xx 也重送：雲端沒記下結果，重送是安全的
        if (x.res.status < 500 || i === 2) return x;
      } catch (err) {
        lastErr = err;
      }
      await wait(600 * (i + 1));
    }
    throw lastErr || new Error("network");
  }

  /* ---------- 搬家：舊版留在這台的帳本 → 雲端 ---------- */
  function readOldVault() {
    return new Promise(function (resolve) {
      let req;
      try { req = indexedDB.open(OLD_DB, 1); } catch (err) { resolve(null); return; }
      req.onupgradeneeded = function () {
        // 這台從來沒有舊資料：建一個空的，免得之後每次都走這裡
        try { req.result.createObjectStore("kv"); } catch (err) {}
      };
      req.onerror = function () { resolve(null); };
      req.onsuccess = function () {
        const db = req.result;
        try {
          const get = db.transaction("kv", "readonly").objectStore("kv").get("vault");
          get.onsuccess = function () { db.close(); resolve(get.result || null); };
          get.onerror = function () { db.close(); resolve(null); };
        } catch (err) { db.close(); resolve(null); }
      };
    });
  }

  async function localChild(digest) {
    const vault = await readOldVault();
    if (!vault || !Array.isArray(vault.children)) return null;
    return vault.children.find(function (c) { return c && c.tokenHash === digest; }) || null;
  }

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      const s = document.createElement("script");
      s.src = src;
      s.onload = resolve;
      s.onerror = reject;
      document.head.appendChild(s);
    });
  }

  /** 問舊的加密備份（公開中繼站）。只在雲端不認得這把鑰匙時才會用到。 */
  async function relayPull(key) {
    try {
      if (!root.PiggySchnorr) await loadScript("./vendor/schnorr.js?v=1");
      if (!root.PiggyCloud) await loadScript("./cloud.js?v=1");
    } catch (err) {
      return { state: "unknown" };
    }
    let got = { state: "unknown" };
    for (let i = 0; i < 3 && got.state === "unknown"; i++) {
      try { got = await root.PiggyCloud.pull(key, 7000); } catch (err) { got = { state: "unknown" }; }
    }
    try { root.PiggyCloud.stop(); } catch (err) {}
    return got;
  }

  async function migrate(key) {
    const digest = await digestOf(key);
    const flag = FLAG + digest.slice(0, 16);
    if (lsGet(flag)) return;
    const door = await send("/api/door", key, {}, 15000);
    const local = await localChild(digest).catch(function () { return null; });
    if (door.res.ok) {
      // 雲端已經有這本帳。這台若還留著舊帳本，送上去讓雲端判斷要不要換（比較新且雲端還沒動過才會換）。
      if (door.j && door.j.kind === "personal" && local) {
        const up = await sendWrite("/api/migrate", key, "POST", { child: local, source: "device" }, 30000);
        if (!up.res.ok && up.res.status !== 400 && up.res.status !== 409) return;
      }
      lsSet(flag, "1");
      return;
    }
    if (door.res.status !== 409 && door.res.status !== 401) return;
    const relay = await relayPull(key);
    let child = local;
    let source = local ? "device" : "none";
    if (relay.state === "found" && relay.child && (!local || (relay.rev || 0) > (local.revision || 0))) {
      child = relay.child;
      source = "relay";
    }
    if (!child && door.res.status === 401 && relay.state !== "found") return;   // 真的不是有效鑰匙
    const up = await sendWrite("/api/migrate", key, "POST", { child: child, source: source, relay_state: relay.state }, 30000);
    if (up.res.ok) lsSet(flag, "1");
  }

  const prepared = new Map();
  function prepare(key) {
    if (!prepared.has(key)) {
      const p = migrate(key).catch(function () { prepared.delete(key); });
      prepared.set(key, p);
    }
    return prepared.get(key);
  }

  /* ---------- 頭像：上傳前在這台縮圖 ---------- */
  function fileToJpeg(file, maxEdge) {
    return new Promise(function (resolve, reject) {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = function () {
        URL.revokeObjectURL(url);
        let w = img.naturalWidth || img.width;
        let h = img.naturalHeight || img.height;
        const scale = Math.min(1, maxEdge / Math.max(w, h));
        w = Math.max(1, Math.round(w * scale));
        h = Math.max(1, Math.round(h * scale));
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        canvas.getContext("2d").drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL("image/jpeg", 0.82));
      };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error("invalid image")); };
      img.src = url;
    });
  }

  async function bodyOf(path, opts) {
    const raw = opts.body;
    if (raw == null || raw === "") return {};
    if (typeof FormData !== "undefined" && raw instanceof FormData) {
      const backdrop = path.indexOf("/api/backdrop") === 0;
      const file = raw.get(backdrop ? "backdrop" : "cover") || raw.get("file");
      return file ? { image: await fileToJpeg(file, backdrop ? 960 : 360) } : {};
    }
    if (typeof raw === "string") return JSON.parse(raw);
    return raw;
  }

  /** 與舊的 FamiGate.api 同一個介面。 */
  async function call(path, key, opts) {
    opts = opts || {};
    const method = String(opts.method || "GET").toUpperCase();
    if (key) await prepare(key);
    const cacheName = key && method === "GET" && CACHED_PATHS.test(path)
      ? CACHE + (await digestOf(key)).slice(0, 16) + ":" + path
      : "";
    try {
      let x;
      if (method === "GET") {
        x = await send(path, key, {}, opts.timeout || 10000);
      } else {
        announce("saving");
        x = await sendWrite(path, key, method, await bodyOf(path, opts), opts.timeout || 15000);
      }
      announce(x.res.status >= 500 ? "waiting" : "saved");
      if (cacheName && x.res.ok && x.j) lsSet(cacheName, JSON.stringify(x.j));
      if (x.res.ok && key && /^\/api\/(cover|backdrop)/.test(path)) {
        portraits.delete((path.indexOf("/api/backdrop") === 0 ? "backdrop" : "cover") + ":" + key);
      }
      return x;
    } catch (err) {
      announce("waiting");
      const kept = cacheName ? lsGet(cacheName) : "";
      if (kept) {
        // 沒網路：先給畫面上次看到的內容。任何記帳動作仍然要連上雲端才會成功。
        try { return { res: { ok: true, status: 200 }, j: JSON.parse(kept), stale: true }; } catch (e) {}
      }
      throw err;
    }
  }

  const portraits = new Map();
  function portraitUrl(kind, key) {
    if (!key) return Promise.resolve("");
    const name = kind + ":" + key;
    if (!portraits.has(name)) {
      portraits.set(name, call("/api/portrait?kind=" + (kind === "backdrop" ? "backdrop" : "cover"), key, { timeout: 15000 })
        .then(function (x) { return (x.res.ok && x.j && x.j.data) || ""; })
        .catch(function () { portraits.delete(name); return ""; }));
    }
    return portraits.get(name);
  }

  root.PiggyRemote = { origin: ORIGIN, call: call, state: function () { return state; } };
  // kid.js／door.js 沿用的舊名字
  root.PiggyLocal = {
    cloud: function () { return state; },
    handle: api,
    portraitUrl: portraitUrl,
  };

  /** 畫面用的版本：連不上時不丟例外，回一個畫面看得懂的失敗結果。 */
  function api(path, key, opts) {
    return call(path, key, opts).catch(function () {
      const write = String((opts && opts.method) || "GET").toUpperCase() !== "GET";
      return {
        res: { ok: false, status: 0 },
        j: write ? { error: "offline", message: "連不上小豬銀行，檢查一下網路再試" } : null,
      };
    });
  }

  function install() {
    if (root.FamiGate) root.FamiGate.api = api;
  }
  if (root.FamiGate) install();
  else document.addEventListener("DOMContentLoaded", install);

  root.addEventListener("online", function () { announce("updated"); });
})(window);
