/**
 * 小豬銀行帳本規則（雲端正本）。
 *
 * 這裡只有規則，不碰儲存：handle() 拿到一份 vault 物件直接改，
 * 由 store.mjs 負責驗算、寫進資料庫。規則從舊的 web/vault-local.js 原樣搬來，
 * 差別只有：時間用伺服器的、頭像另外存、開戶底稿只在搬家時用。
 */

export const ALLOWANCE = 30;
export const STARTER_DAYS = 7;
export const PIN_ITERS = 100000;
export const MAX_PORTRAIT = 600000;

/** 11/22 以前就開戶的名單：搬家時裝置和備份都找不到，才用這裡的餘額重建。 */
export const SEED = [
  { id: "child1", display_name: "小明", token_hash: "b9909171a4c072645e7a51f9924b7df6aaddb528576c82d387679616a47fee04", balance: 10336 },
  { id: "c7b331fd8f1093916", display_name: "小雞", token_hash: "a4321f74d4eea532251a90bba43bf7f55a5dd7d2b58a16e51d706181d76716fc", balance: 100 },
  { id: "cb3b8ea59f565e3e3", display_name: "章小恬", token_hash: "0de7096496d8abc4317fb7199f09576acebeb998e587c404c892b7393e1071fa", balance: 5 },
  { id: "cde28ad3876f3aa1e", display_name: "小毛子", token_hash: "ca7d120df5dca3e57d1962fb5c98a3ec643905dc9a2572b4b3b43b82f6290009", balance: 210 },
  { id: "c2e00001cd49ba802", display_name: "阿狗", token_hash: "655a35a70a073f2d47f8dddf94aa7d68d91b1fb66498147e80dc3b4c2cf741b8", balance: 205 },
  { id: "c469f94cef1303499", display_name: "給給", token_hash: "d2b736b7c7c071b03a67cb3c3c0984f3d0f2796303d698ba5fd619a384879edb", balance: 210 },
  { id: "c15a0e238b8882f07", display_name: "北投大魔王", token_hash: "e963eee3d6969a4d69cbfe3310a9d043f20b7d097a00b9d7e3114d2ee2dc53bf", balance: 1285 },
];

/* ---------- 小工具 ---------- */
function hex(buf) {
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
function b64(buf) {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
function unb64(s) {
  const pad = "=".repeat((4 - (s.length % 4)) % 4);
  const raw = atob(s.replace(/-/g, "+").replace(/_/g, "/") + pad);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}
export async function sha256(text) {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}
export function newToken() {
  return b64(crypto.getRandomValues(new Uint8Array(32)));
}
export function uid() {
  return crypto.randomUUID().replace(/-/g, "");
}

/* ---------- 時間：一律 Asia/Taipei ---------- */
function taipeiParts(d) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Taipei",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(d);
  const g = {};
  parts.forEach((p) => { if (p.type !== "literal") g[p.type] = p.value; });
  return g;
}
export function iso(d) {
  const g = taipeiParts(d);
  return g.year + "-" + g.month + "-" + g.day + "T" + g.hour + ":" + g.minute + ":" + g.second + "+08:00";
}
function ymd(d) { return iso(d).slice(0, 10); }
function dueAt(dateStr) { return new Date(dateStr + "T16:00:00+08:00"); }
function addDays(dateStr, n) {
  const d = new Date(dateStr + "T00:00:00+08:00");
  d.setUTCDate(d.getUTCDate() + n);
  return ymd(d);
}
function starterEffective(now) {
  const today = ymd(now);
  if (dueAt(today) <= now) return addDays(today, -(STARTER_DAYS - 1));
  return addDays(today, -STARTER_DAYS);
}
function nextResetDate(now) {
  const today = ymd(now);
  if (dueAt(today) <= now) return addDays(today, 1);
  return today;
}

/* ---------- 回應 ---------- */
function http(status, body) { return { status: status, body: body }; }
function fail(status, code, message) { return http(status, { error: code, message: message }); }
function domain(code, message) {
  const status = code === "bad_pin" || code === "invalid_invite" ? 401
    : code === "pin_locked" ? 423
    : /_not_found$/.test(code) ? 404
    : 409;
  return fail(status, code, message);
}

/* ---------- 帳本物件 ---------- */
export function bump(child) {
  child.revision = (child.revision || 0) + 1;
  return child.revision;
}

export function newChild(id, name, tokenHash, now, balance) {
  const child = {
    id: id,
    displayName: name,
    tokenHash: tokenHash,
    theme: "melody",
    pinHash: "",
    pinFailures: 0,
    pinLockedUntil: "",
    revision: 1,
    hasCover: false,
    hasBackdrop: false,
    coverRev: 0,
    backdropRev: 0,
    adventureUnlimited: false,
    allowanceRules: [{
      id: 1,
      amount: ALLOWANCE,
      period: "daily",
      weekday: null,
      monthday: null,
      effective_date: starterEffective(now),
      created_at: iso(now),
    }],
    claims: [],
    grants: [],
    pigs: [{
      id: uid(),
      tier_id: "basic-150",
      status: "growing",
      capacity: 150,
      value: Math.max(0, Number(balance) || 0),
      hit_count: 5,
      daily_yield: 1,
      yield_cap: 3,
      pending_yield: 0,
      page_no: null,
      slot_no: null,
      reserved_exchange_id: null,
      created_at: iso(now),
    }],
    ledger: [],
    exchanges: [],
    adventure: null,
  };
  if (child.pigs[0].value > 0) {
    child.ledger.push({
      id: uid(),
      kind: "allowance_claim",
      amount: child.pigs[0].value,
      balance_after: child.pigs[0].value,
      note: "開戶帶入",
      metadata: "{}",
      created_at: iso(now),
      revision: 1,
    });
  }
  return child;
}

/** 開戶底稿：已經領過開戶禮的舊帳號，從下一次重置開始算零用錢。 */
export function restoreSeeded(seeded, now) {
  const child = newChild(seeded.id, seeded.display_name, seeded.token_hash, now, seeded.balance);
  child.allowanceRules[0].effective_date = nextResetDate(now);
  return child;
}

function isLive(p) { return p.status === "growing" || p.status === "full" || p.status === "reserved"; }
function livePig(child) { return child.pigs.find(isLive) || null; }
export function totalOf(child) {
  return (child.pigs || []).reduce((sum, p) => (isLive(p) ? sum + (p.value || 0) : sum), 0);
}

function sortedRules(child) {
  return (child.allowanceRules || []).slice().sort((a, b) =>
    String(a.effective_date).localeCompare(String(b.effective_date)) || a.id - b.id);
}
function activeRule(rules, d) {
  let pick = rules[0];
  for (let i = 0; i < rules.length; i++) if (rules[i].effective_date <= d) pick = rules[i];
  return pick;
}
function ruleDue(rule, d) {
  if (rule.period === "daily") return true;
  const dt = new Date(d + "T12:00:00+08:00");
  if (rule.period === "weekly") return (dt.getUTCDay() + 6) % 7 === rule.weekday;
  if (rule.period === "monthly") return Number(d.slice(8, 10)) === rule.monthday;
  return false;
}

function eligiblePeriods(child, now) {
  const rules = sortedRules(child);
  if (!rules.length) return [];
  const claimed = {};
  (child.claims || []).forEach((c) => { claimed[c.period_key] = 1; });
  const today = ymd(now);
  let due = rules[0].effective_date;
  const out = [];
  // 防呆：規則日期壞掉時最多往回看兩年，不會卡死
  for (let guard = 0; guard < 800 && dueAt(due) <= now; guard++) {
    const rule = activeRule(rules, due);
    if (ruleDue(rule, due) && !claimed[due]) {
      out.push({
        period_key: due,
        rule_id: rule.id,
        amount: rule.amount,
        due_date: due,
        claim_kind: due === today ? "on_time" : "makeup",
      });
    }
    due = addDays(due, 1);
  }
  return out;
}

function nextAllowance(child, now) {
  const rules = sortedRules(child);
  if (!rules.length) return null;
  const claimed = {};
  (child.claims || []).forEach((c) => { claimed[c.period_key] = 1; });
  let due = ymd(now);
  if (dueAt(due) <= now) due = addDays(due, 1);
  for (let i = 0; i < 400; i++) {
    const rule = activeRule(rules, due);
    if (ruleDue(rule, due) && !claimed[due] && dueAt(due) > now) return dueAt(due);
    due = addDays(due, 1);
  }
  return null;
}

/* ---------- 家長密碼 ---------- */
async function pbkdf2(pin, salt, iters) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(pin), "PBKDF2", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: salt, iterations: iters }, key, 256));
}
async function hashPin(pin) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return "pbkdf2$" + PIN_ITERS + "$" + b64(salt) + "$" + b64(await pbkdf2(pin, salt, PIN_ITERS));
}
async function verifyPin(pin, encoded) {
  if (!/^[0-9]{6}$/.test(pin) || !encoded || encoded.indexOf("pbkdf2$") !== 0) return false;
  const parts = encoded.split("$");
  if (parts.length !== 4) return false;
  const iters = Number(parts[1]);
  if (!Number.isInteger(iters) || iters < 1 || iters > PIN_ITERS) return false;
  const expected = unb64(parts[3]);
  const bits = await pbkdf2(pin, unb64(parts[2]), iters);
  if (bits.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < bits.length; i++) diff |= bits[i] ^ expected[i];
  return diff === 0;
}

async function authorize(child, pin, now) {
  if (!/^[0-9]{6}$/.test(pin || "")) {
    throw { http: fail(400, "validation_error", "PIN must be exactly six ASCII digits") };
  }
  if (!child.pinHash) {
    child.pinHash = await hashPin(pin);
    child.pinFailures = 0;
    child.pinLockedUntil = "";
    return;
  }
  if (child.pinLockedUntil && now < new Date(child.pinLockedUntil)) {
    throw { http: domain("pin_locked", "家長密碼已暫時鎖定") };
  }
  if (child.pinLockedUntil) { child.pinFailures = 0; child.pinLockedUntil = ""; }
  if (!(await verifyPin(pin, child.pinHash))) {
    child.pinFailures = (child.pinFailures || 0) + 1;
    if (child.pinFailures >= 3) child.pinLockedUntil = iso(new Date(now.getTime() + 10 * 60 * 1000));
    throw { http: domain("bad_pin", "家長密碼錯誤") };
  }
  child.pinFailures = 0;
  child.pinLockedUntil = "";
}

/* ---------- 對外形狀 ---------- */
function readerOf(child) {
  return {
    id: child.id,
    display_name: child.displayName,
    theme: child.theme || "melody",
    has_cover: !!child.hasCover,
    cover_rev: child.coverRev || 0,
    has_backdrop: !!child.hasBackdrop,
    backdrop_rev: child.backdropRev || 0,
  };
}
function pendingGrants(child) {
  return (child.grants || []).filter((g) => !g.claimed_at).map((g) =>
    ({ id: g.id, amount: g.amount, note: g.note, is_bonus: !!g.is_bonus }));
}
function publicPig(pig) {
  if (!pig) return null;
  return {
    id: pig.id, tier_id: pig.tier_id, status: pig.status, capacity: pig.capacity, value: pig.value,
    hit_count: pig.hit_count, daily_yield: pig.daily_yield, yield_cap: pig.yield_cap,
    pending_yield: pig.pending_yield || 0, page_no: pig.page_no, slot_no: pig.slot_no,
  };
}
function releasePigs(child, exchangeId) {
  child.pigs.forEach((p) => {
    if (p.reserved_exchange_id === exchangeId) {
      p.status = "growing";
      p.reserved_exchange_id = null;
    }
  });
}
function expireExchanges(child, now) {
  (child.exchanges || []).forEach((ex) => {
    if (ex.status === "pending" && now >= new Date(ex.expires_at)) {
      ex.status = "expired";
      releasePigs(child, ex.id);
    }
  });
}
function exchangeStatus(child, ex) {
  return {
    id: ex.id,
    status: ex.status,
    requested_amount: ex.requested_amount,
    change_amount: ex.change_amount,
    expires_at: ex.expires_at,
    completed_at: ex.completed_at || null,
    parent_note: ex.parent_note || null,
    revision: child.revision,
  };
}

/* ---------- 探險（主畫面已下架，hey 邀請頁舊版仍可能呼叫，規則保留） ---------- */
function adventureDayKey(now) { return ymd(new Date(now.getTime() - 16 * 60 * 60 * 1000)); }
function seeded(str) {
  let a = 2166136261;
  for (let i = 0; i < str.length; i++) { a ^= str.charCodeAt(i); a = Math.imul(a, 16777619); }
  a >>>= 0;
  return function () {
    a |= 0;
    a = a + 0x6D2B79F5 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
function makeProblem(rand, forbidden) {
  for (let n = 0; n < 40; n++) {
    let prompt, answer;
    const kind = Math.floor(rand() * 3);
    if (kind === 0) {
      const left = 1 + Math.floor(rand() * 20), right = 1 + Math.floor(rand() * 20);
      prompt = left + "+" + right; answer = left + right;
    } else if (kind === 1) {
      const left = 8 + Math.floor(rand() * 33), right = 1 + Math.floor(rand() * left);
      prompt = left + "−" + right; answer = left - right;
    } else {
      const left = 2 + Math.floor(rand() * 4), right = 2 + Math.floor(rand() * 8);
      prompt = left + "×" + right; answer = left * right;
    }
    if (answer >= 0 && forbidden.indexOf(answer) < 0) return { prompt: prompt, answer: answer };
  }
  return { prompt: "1+1", answer: 2 };
}
function ensureAdventure(child, now) {
  const dayKey = adventureDayKey(now);
  if (child.adventure && child.adventure.day_key === dayKey && (child.adventure.monsters || []).length) {
    return child.adventure;
  }
  const rand = seeded(child.id + ":" + dayKey + ":piggy-adventure-v2:" + (child.adventurePractice || 0));
  const waveCount = rand() < 0.5 ? 3 : 5;
  const monsters = [];
  const used = [];
  for (let w = 0; w < waveCount; w++) {
    const size = 1 + Math.floor(rand() * 3);
    for (let s = 0; s < size; s++) {
      const p = makeProblem(rand, used);
      used.push(p.answer);
      monsters.push({
        monster_id: "w" + w + "s" + s, wave_no: w, slot_no: s, is_elite: 0, hp_max: 1, hits: 0,
        prompts: [p.prompt], answers: [p.answer], reward: 1, solved_at: null, grant_id: null,
      });
    }
  }
  const loot = 18 + Math.floor(rand() * 13);
  const each = Math.max(1, Math.floor(loot / monsters.length));
  const remain = loot - each * monsters.length;
  monsters.forEach((m, i) => { m.reward = each + (i < remain ? 1 : 0); });
  child.adventure = {
    day_key: dayKey, wave_count: waveCount, loot_total: loot, player_hp: 5,
    completed_at: null, monsters: monsters, hands: {},
  };
  return child.adventure;
}
function currentWave(adv) {
  const living = (adv.monsters || []).filter((m) => !m.solved_at);
  if (!living.length) return Math.max(0, (adv.wave_count || 1) - 1);
  return Math.min.apply(null, living.map((m) => m.wave_no));
}
function ensureHand(child, adv, wave) {
  if (adv.hands[wave]) return adv.hands[wave];
  const rand = seeded(child.id + ":" + adv.day_key + ":hand:" + wave);
  const living = adv.monsters.filter((m) => m.wave_no === wave && !m.solved_at);
  const needed = [];
  living.forEach((m) => { m.answers.slice(m.hits).forEach((a) => needed.push(a)); });
  const used = needed.slice();
  const decoys = [];
  while (decoys.length < 2 && needed.length) {
    const base = needed[Math.floor(rand() * needed.length)];
    const cand = Math.max(0, base + [-3, -2, -1, 1, 2, 3, 10, -10][Math.floor(rand() * 8)]);
    if (used.indexOf(cand) < 0) { decoys.push(cand); used.push(cand); } else break;
  }
  const cards = needed.concat(decoys);
  for (let i = cards.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const t = cards[i]; cards[i] = cards[j]; cards[j] = t;
  }
  adv.hands[wave] = cards;
  return cards;
}
function publicAdventure(child, now) {
  const adv = ensureAdventure(child, now);
  const wave = currentWave(adv);
  const completed = !!adv.completed_at;
  const living = adv.monsters.filter((m) => m.wave_no === wave && !m.solved_at);
  const hand = completed || !living.length ? [] : ensureHand(child, adv, wave);
  const earned = adv.monsters.reduce((s, m) => s + (m.solved_at ? m.reward : 0), 0);
  return {
    day_key: adv.day_key, wave_count: adv.wave_count, current_wave: wave,
    player_hp: adv.player_hp, player_hp_max: 5, loot_total: adv.loot_total,
    earned_today: earned, reward_limit: 30, completed: completed,
    game_over: adv.player_hp <= 0 && !completed,
    monsters: living.map((m) => ({
      id: m.monster_id, elite: !!m.is_elite, prompt: m.prompts[m.hits] || "",
      hp: m.hp_max - m.hits, hp_max: m.hp_max, reward: m.reward,
    })),
    hand: hand,
  };
}

/* ---------- 狀態、記帳 ---------- */
function stateOf(vault, child, now) {
  const nxt = nextAllowance(child, now);
  return Object.assign({
    revision: child.revision,
    now: iso(now),
    total: totalOf(child),
    active_pig: publicPig(livePig(child)),
    next_allowance_at: nxt ? iso(nxt) : null,
    claimable_periods: eligiblePeriods(child, now),
    pending_grants: pendingGrants(child),
    pig_guides: vault.guides,
    adventure_unlimited: !!child.adventureUnlimited,
  }, readerOf(child));
}

function feed(child, amount) {
  const pig = child.pigs.find((p) => p.status === "growing");
  if (!pig) throw { http: domain("pig_reserved", "這筆消費還在等爸媽核准，先關掉再領") };
  pig.value += amount;
}

function addLedger(child, kind, amount, note, meta, now) {
  const revision = bump(child);
  child.ledger.push({
    id: uid(),
    kind: kind,
    amount: amount,
    balance_after: totalOf(child),
    note: note,
    metadata: JSON.stringify(meta || {}),
    created_at: iso(now),
    revision: revision,
  });
  return revision;
}

/** 某一年的收支彙總（以 Asia/Taipei 的年份為準）。 */
export function summarize(child, year) {
  const months = {};
  let spent = 0, spendCount = 0, received = 0;
  (child.ledger || []).forEach((r) => {
    if (String(r.created_at).slice(0, 4) !== String(year)) return;
    const m = String(r.created_at).slice(0, 7);
    if (!months[m]) months[m] = { month: m, spent: 0, spend_count: 0, received: 0 };
    if (r.amount < 0) {
      spent += -r.amount; spendCount += 1;
      months[m].spent += -r.amount; months[m].spend_count += 1;
    } else {
      received += r.amount;
      months[m].received += r.amount;
    }
  });
  return {
    year: Number(year), spent: spent, spend_count: spendCount, received: received,
    balance: totalOf(child),
    by_month: Object.keys(months).sort().map((m) => months[m]),
  };
}

function findByHash(vault, digest) {
  return vault.children.find((c) => c.tokenHash === digest) || null;
}
function findExchange(vault, tokenHash) {
  for (let i = 0; i < vault.children.length; i++) {
    const child = vault.children[i];
    const ex = (child.exchanges || []).find((e) => e.token_hash === tokenHash);
    if (ex) return { child: child, exchange: ex };
  }
  return null;
}
function parseQuery(path) {
  const i = path.indexOf("?");
  const q = {};
  if (i < 0) return { path: path, q: q };
  new URLSearchParams(path.slice(i + 1)).forEach((v, k) => { q[k] = v; });
  return { path: path.slice(0, i), q: q };
}
function portraitOf(body) {
  const image = String((body && body.image) || "");
  if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(image)) return null;
  if (image.length > MAX_PORTRAIT) return null;
  return image;
}

/**
 * 處理一個請求。直接改 vault；回傳 { status, body }。
 * io：{ now: Date, pages: string, exchangePageVersion: string, putPortrait(childId, kind, data), getPortrait(childId, kind) }
 */
export async function handle(vault, io, rawPath, key, opts) {
  const method = String((opts && opts.method) || "GET").toUpperCase();
  const parsed = parseQuery(rawPath);
  const path = parsed.path;
  const q = parsed.q;
  const now = io.now;
  const body = (opts && opts.body) || {};
  const ok = (data) => http(200, data);

  try {
    if (path === "/api/health" && method === "GET") return ok({ ok: true, now: iso(now) });

    const digest = key ? await sha256(key) : "";

    if (path === "/api/door" && method === "GET") {
      if (!key) return fail(401, "unauthorized", "入口鑰匙無效");
      if (vault.inviteTokenHash && digest === vault.inviteTokenHash) return ok({ kind: "invite" });
      const child = findByHash(vault, digest);
      if (!child) {
        if (SEED.some((s) => s.token_hash === digest)) {
          return fail(409, "needs_migration", "小豬正在搬家，請重新整理一次");
        }
        return fail(401, "unauthorized", "入口鑰匙無效");
      }
      return ok({ kind: "personal", reader: readerOf(child) });
    }

    if (path === "/api/join" && method === "POST") {
      if (!vault.inviteTokenHash || digest !== vault.inviteTokenHash) {
        return domain("invalid_invite", "邀請連結無效");
      }
      const name = String(body.display_name || "").trim();
      if (name.length < 1 || name.length > 20) {
        return fail(400, "validation_error", "display_name must contain 1 to 20 characters");
      }
      if (vault.children.some((c) => c.displayName === name)) {
        return domain("already_joined", "這個名字已經有個人頁，請用原本的連結打開");
      }
      if (vault.children.length >= (io.maxChildren || 40)) {
        return domain("vault_full", "名額已滿");
      }
      const token = newToken();
      const child = newChild("c" + uid().slice(0, 16), name, await sha256(token), now, 0);
      vault.children.push(child);
      const url = io.pages + "/index.html?k=" + encodeURIComponent(token) + "#k=" + encodeURIComponent(token);
      return ok({ token: token, reader: readerOf(child), url: url });
    }

    if (path === "/api/exchange/resolve" && (method === "GET" || method === "POST")) {
      // 家長頁用 POST 把代碼放在內文，不進網址
      const x = String((method === "POST" ? body.x : q.x) || "");
      const found = findExchange(vault, x ? await sha256(x) : "");
      if (!found) return domain("exchange_not_found", "找不到這筆兌換");
      expireExchanges(found.child, now);
      const ex = found.exchange;
      return ok({
        id: ex.id,
        status: ex.status,
        requested_amount: ex.requested_amount,
        child_note: ex.child_note,
        total_pig_value: ex.total_pig_value,
        change_amount: ex.change_amount,
        expires_at: ex.expires_at,
        completed_at: ex.completed_at || null,
      });
    }

    if (path === "/api/exchange/approve" && method === "POST") {
      const token = String(body.x || "");
      const pin = String(body.pin || "");
      const note = String(body.parent_note || "").trim();
      const found = findExchange(vault, token ? await sha256(token) : "");
      if (!found) return domain("exchange_not_found", "找不到這筆兌換");
      const child = found.child;
      const ex = found.exchange;
      expireExchanges(child, now);
      const done = () => ({
        revision: child.revision, id: ex.id, status: "completed",
        spent: ex.requested_amount, change: ex.change_amount,
        total: ex.total_pig_value, parent_note: ex.parent_note,
      });
      if (ex.status === "completed") return ok(done());
      if (ex.status === "cancelled") return domain("exchange_cancelled", "這筆兌換已取消");
      if (ex.status === "expired") return domain("exchange_expired", "這筆兌換已過期");
      if (!note || note.length > 80) return fail(400, "validation_error", "parent_note must contain 1 to 80 characters");
      await authorize(child, pin, now);
      const pig = child.pigs.find((p) => p.reserved_exchange_id === ex.id);
      if (!pig || pig.status !== "reserved") return domain("exchange_conflict", "兌換狀態已變更");
      if (pig.value < ex.requested_amount) return domain("insufficient_pigs", "錢包金額不足");
      pig.value -= ex.requested_amount;
      pig.status = "growing";
      pig.reserved_exchange_id = null;
      ex.status = "completed";
      ex.parent_note = note;
      ex.change_amount = pig.value;
      ex.completed_at = iso(now);
      addLedger(child, "exchange_spend", -ex.requested_amount, "消費：" + note, {
        exchange_id: ex.id, child_note: ex.child_note, parent_note: note,
      }, now);
      return ok(done());
    }

    if (!key) return fail(401, "unauthorized", "需要個人入口鑰匙");
    const child = findByHash(vault, digest);
    if (!child) {
      if (SEED.some((s) => s.token_hash === digest)) {
        return fail(409, "needs_migration", "小豬正在搬家，請重新整理一次");
      }
      return fail(401, "unauthorized", "入口鑰匙無效");
    }
    expireExchanges(child, now);

    if (path === "/api/state" && method === "GET") return ok(stateOf(vault, child, now));

    if (path === "/api/ledger" && method === "GET") {
      const limit = Number(q.limit || 50);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        return fail(400, "validation_error", "limit must be between 1 and 100");
      }
      let rows = (child.ledger || []).slice().sort((a, b) => b.revision - a.revision);
      if (q.before) {
        const before = Number(q.before);
        rows = rows.filter((r) => r.revision < before);
      }
      return ok(rows.slice(0, limit));
    }

    if (path === "/api/summary" && method === "GET") {
      const year = /^[0-9]{4}$/.test(q.year || "") ? q.year : iso(now).slice(0, 4);
      return ok(summarize(child, year));
    }

    if (path === "/api/portrait" && method === "GET") {
      const kind = q.kind === "backdrop" ? "backdrop" : "cover";
      return ok({ kind: kind, data: io.getPortrait(child.id, kind) || "" });
    }

    if (path === "/api/exchange/status" && method === "GET") {
      const ex = (child.exchanges || []).find((e) => e.id === q.id);
      if (!ex) return domain("exchange_not_found", "找不到這筆兌換");
      return ok(exchangeStatus(child, ex));
    }

    if (path === "/api/adventure" && method === "GET") return ok(publicAdventure(child, now));

    if (path === "/api/claim" && method === "POST") {
      if (body.grant_id) {
        const pending = pendingGrants(child);
        const bonuses = pending.filter((g) => g.is_bonus);
        const selected = pending.find((g) => g.id === body.grant_id);
        if (!selected) return domain("not_claimable", "這一筆不能領取");
        if (bonuses.length && selected.id !== bonuses[0].id) return domain("bonus_waiting", "請先領取獎金");
        const row = child.grants.find((g) => g.id === selected.id && !g.claimed_at);
        feed(child, selected.amount);
        row.claimed_at = iso(now);
        const forest = !!(child.adventure && (child.adventure.monsters || []).some((m) => m.grant_id === selected.id));
        addLedger(child,
          forest ? "adventure_reward" : (selected.is_bonus ? "bonus_claim" : "allowance_claim"),
          selected.amount,
          selected.note || (selected.is_bonus ? "特別獎金" : "零用錢"),
          { grant_id: selected.id, is_bonus: selected.is_bonus }, now);
        return ok({ revision: child.revision, grant_id: selected.id, amount: selected.amount, is_bonus: selected.is_bonus });
      }
      const period = String(body.period_key || "");
      if (pendingGrants(child).some((g) => g.is_bonus)) return domain("bonus_waiting", "請先領取獎金");
      const selected = eligiblePeriods(child, now).find((p) => p.period_key === period);
      if (!selected) return domain("not_claimable", "這一期不能領取");
      feed(child, selected.amount);
      child.claims.push({
        id: uid(),
        rule_id: selected.rule_id,
        period_key: selected.period_key,
        amount: selected.amount,
        claim_kind: selected.claim_kind,
        claimed_at: iso(now),
      });
      addLedger(child, "allowance_claim", selected.amount,
        selected.claim_kind === "on_time" ? "今日零用錢" : "補領零用錢",
        { period_key: selected.period_key, claim_kind: selected.claim_kind, rule_id: selected.rule_id }, now);
      return ok({ revision: child.revision, period_key: selected.period_key, amount: selected.amount, claim_kind: selected.claim_kind });
    }

    if (path === "/api/grant" && method === "POST") {
      await authorize(child, String(body.pin || ""), now);
      const amount = body.amount;
      if (!Number.isInteger(amount) || amount < 1 || amount > 1000000) {
        return fail(400, "validation_error", "amount must be a positive integer");
      }
      const note = String(body.note || "").trim();
      if (note.length > 80) return fail(400, "validation_error", "note must be at most 80 characters");
      const grant = { id: uid(), amount: amount, note: note, is_bonus: !!body.is_bonus, created_at: iso(now), claimed_at: null };
      child.grants.push(grant);
      bump(child);
      return ok({ id: grant.id, amount: amount, note: note, is_bonus: grant.is_bonus, revision: child.revision });
    }

    if (path === "/api/exchange/reserve" && method === "POST") {
      const amount = body.amount;
      const note = String(body.child_note || "").trim();
      if (!Number.isInteger(amount) || amount <= 0) return fail(400, "validation_error", "amount must be a positive integer");
      if (!note || note.length > 80) return fail(400, "validation_error", "child_note must contain 1 to 80 characters");
      const pig = livePig(child);
      if (!pig) return domain("pig_not_breakable", "目前無法消費");
      if (pig.status === "reserved") {
        // 上一筆還掛著（畫面被關掉、重新整理）：孩子重新開始，就以新的這筆為準
        const stale = (child.exchanges || []).find((e) => e.id === pig.reserved_exchange_id && e.status === "pending");
        if (stale) stale.status = "cancelled";
        pig.status = "growing";
        pig.reserved_exchange_id = null;
      }
      if (pig.value < amount) return domain("insufficient_pigs", "錢包金額不足");
      const token = newToken();
      const ex = {
        id: uid(),
        token_hash: await sha256(token),
        status: "pending",
        requested_amount: amount,
        child_note: note,
        parent_note: null,
        pig_ids: [pig.id],
        total_pig_value: pig.value,
        change_amount: pig.value - amount,
        expires_at: iso(new Date(now.getTime() + 15 * 60 * 1000)),
        created_at: iso(now),
        completed_at: null,
      };
      pig.status = "reserved";
      pig.reserved_exchange_id = ex.id;
      child.exchanges.push(ex);
      bump(child);
      return ok({
        revision: child.revision,
        id: ex.id,
        token: token,
        expires_at: ex.expires_at,
        requested_amount: amount,
        total_pig_value: ex.total_pig_value,
        change_amount: ex.change_amount,
        pig_ids: [pig.id],
        bonus_pages_at_risk: [],
        qr_url: io.pages + "/exchange.html?v=" + (io.exchangePageVersion || "1") + "&x=" + encodeURIComponent(token),
      });
    }

    if (path === "/api/exchange/cancel" && method === "POST") {
      const token = String(body.x || "");
      const tokenHash = token ? await sha256(token) : "";
      const ex = (child.exchanges || []).find((e) => e.token_hash === tokenHash);
      if (!ex) return domain("exchange_not_found", "找不到這筆兌換");
      if (ex.status === "completed") return domain("exchange_completed", "這筆兌換已完成");
      if (ex.status === "cancelled" || ex.status === "expired") return ok(exchangeStatus(child, ex));
      ex.status = "cancelled";
      releasePigs(child, ex.id);
      bump(child);
      return ok(exchangeStatus(child, ex));
    }

    if (path === "/api/settings/read" && method === "POST") {
      await authorize(child, String(body.pin || ""), now);
      const rule = (child.allowanceRules || []).slice().sort((a, b) =>
        String(b.effective_date).localeCompare(String(a.effective_date)) || b.id - a.id)[0] || null;
      return ok({ theme: child.theme || "melody", allowance_rule: rule });
    }
    if (path === "/api/settings/allowance" && method === "PUT") {
      await authorize(child, String(body.pin || ""), now);
      const amount = body.amount;
      if (!Number.isInteger(amount) || amount < 1 || amount > 100000) {
        return fail(400, "validation_error", "amount must be a positive integer");
      }
      const period = String(body.period || "daily");
      if (period !== "daily" && period !== "weekly" && period !== "monthly") {
        return fail(400, "validation_error", "invalid period");
      }
      const effective = String(body.effective_date || ymd(now));
      if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(effective) || Number.isNaN(new Date(effective + "T00:00:00+08:00").getTime())) {
        return fail(400, "validation_error", "invalid effective_date");
      }
      const nextId = (child.allowanceRules || []).reduce((m, r) => Math.max(m, r.id || 0), 0) + 1;
      child.allowanceRules.push({
        id: nextId,
        amount: amount,
        period: period,
        weekday: body.weekday == null ? null : Number(body.weekday),
        monthday: body.monthday == null ? null : Number(body.monthday),
        effective_date: effective,
        created_at: iso(now),
      });
      bump(child);
      return ok({ id: nextId, revision: child.revision });
    }
    if (path === "/api/settings/theme" && method === "PUT") {
      await authorize(child, String(body.pin || ""), now);
      const theme = String(body.theme || "");
      if ({ kuromi: 1, melody: 1, cinnamoroll: 1 }[theme] !== 1) return fail(400, "validation_error", "invalid theme");
      child.theme = theme;
      bump(child);
      return ok({ revision: child.revision, theme: theme });
    }
    if (path === "/api/settings/adventure-unlimited" && method === "PUT") {
      await authorize(child, String(body.pin || ""), now);
      child.adventureUnlimited = !!body.on;
      bump(child);
      return ok({ on: child.adventureUnlimited, revision: child.revision });
    }
    if (path === "/api/settings/guides" && method === "PUT") {
      await authorize(child, String(body.pin || ""), now);
      const clamp = (v) => {
        const n = Number(v);
        if (!Number.isFinite(n)) throw { http: fail(400, "validation_error", "guide must be a number") };
        return Math.min(96, Math.max(4, n));
      };
      vault.guides = { foot: clamp(body.foot), coin: clamp(body.coin) };
      bump(child);
      return ok(vault.guides);
    }

    if ((path === "/api/cover" || path === "/api/backdrop") && method === "POST") {
      const kind = path === "/api/cover" ? "cover" : "backdrop";
      const image = portraitOf(body);
      if (!image) return fail(400, "validation_error", "empty image");
      io.putPortrait(child.id, kind, image);
      if (kind === "cover") { child.hasCover = true; child.coverRev = now.getTime(); }
      else { child.hasBackdrop = true; child.backdropRev = now.getTime(); }
      bump(child);
      return ok(Object.assign(readerOf(child), { revision: child.revision }));
    }

    if (path === "/api/adventure/enter" && method === "POST") {
      const adv = ensureAdventure(child, now);
      if (child.adventureUnlimited && adv.completed_at) {
        child.adventurePractice = (child.adventurePractice || 0) + 1;
        child.adventure = null;
      }
      ensureAdventure(child, now).player_hp = 5;
      bump(child);
      return ok(publicAdventure(child, now));
    }
    if (path === "/api/adventure/play" && method === "POST") {
      const adv = ensureAdventure(child, now);
      if (adv.completed_at) return domain("adventure_complete", "今天的探險完成了");
      if (adv.player_hp <= 0) return domain("game_over", "先回銀行休息，再進森林");
      const answer = body.answer;
      const wave = currentWave(adv);
      const monster = adv.monsters.find((m) => m.monster_id === String(body.monster_id || ""));
      if (!monster || monster.solved_at || monster.wave_no !== wave) {
        return domain("monster_unavailable", "這隻怪已經不在場上");
      }
      const hand = ensureHand(child, adv, wave);
      if (hand.indexOf(answer) < 0) return fail(400, "validation_error", "answer must be in the hand");
      if (answer !== monster.answers[monster.hits]) {
        adv.player_hp -= 1;
        bump(child);
        return ok({ correct: false, player_hp: adv.player_hp, game_over: adv.player_hp <= 0, defeated: false });
      }
      hand.splice(hand.indexOf(answer), 1);
      monster.hits += 1;
      const defeated = monster.hits >= monster.hp_max;
      if (defeated) {
        monster.solved_at = iso(now);
        monster.grant_id = uid();
        child.grants.push({
          id: monster.grant_id, amount: monster.reward, note: "森林裡撿到 " + monster.reward + " 元",
          is_bonus: false, created_at: iso(now), claimed_at: null,
        });
        if (!adv.monsters.some((m) => !m.solved_at)) adv.completed_at = iso(now);
      }
      bump(child);
      return ok({
        correct: true, player_hp: adv.player_hp, game_over: false, defeated: defeated,
        reward: defeated ? monster.reward : 0,
        prompt: defeated ? "" : (monster.prompts[monster.hits] || ""),
      });
    }

    return fail(404, "not_found", "找不到這個 API");
  } catch (err) {
    if (err && err.http) return err.http;
    throw err;
  }
}

/* ---------- 搬家：把裝置（或中繼站備份）上的帳本整理成雲端的形狀 ---------- */
function int(v, fallback) { return Number.isInteger(v) ? v : fallback; }
function str(v, max) { return String(v == null ? "" : v).slice(0, max || 200); }

/**
 * 檢查並整理一份從裝置來的帳本。壞到不能用就丟 Error。
 * 回傳 { child, cover, backdrop }；頭像從帳本裡拿出來另外存。
 */
export function sanitizeImport(raw, digest, now) {
  if (!raw || typeof raw !== "object") throw new Error("child must be an object");
  const id = str(raw.id, 40);
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(id)) throw new Error("bad child id");
  const name = str(raw.displayName, 20).trim();
  if (!name) throw new Error("bad display name");

  const pigs = (Array.isArray(raw.pigs) ? raw.pigs : []).map((p) => ({
    id: str(p.id, 40),
    tier_id: str(p.tier_id, 40) || "basic-150",
    status: ["growing", "full", "reserved", "broken"].indexOf(p.status) >= 0 ? p.status : "growing",
    capacity: int(p.capacity, 150),
    value: int(p.value, NaN),
    hit_count: int(p.hit_count, 5),
    daily_yield: int(p.daily_yield, 1),
    yield_cap: int(p.yield_cap, 3),
    pending_yield: int(p.pending_yield, 0),
    page_no: p.page_no == null ? null : int(p.page_no, null),
    slot_no: p.slot_no == null ? null : int(p.slot_no, null),
    reserved_exchange_id: null,
    created_at: str(p.created_at, 40) || iso(now),
  }));
  if (!pigs.length) throw new Error("no pig");
  pigs.forEach((p) => {
    if (!Number.isInteger(p.value) || p.value < 0) throw new Error("bad pig value");
    // 搬家當下還掛著的 QR 一律作廢：錢沒扣，撲滿放回可用
    if (p.status === "reserved") p.status = "growing";
  });

  const ledger = (Array.isArray(raw.ledger) ? raw.ledger : []).map((r) => ({
    id: str(r.id, 64) || uid(),
    kind: str(r.kind, 40),
    amount: int(r.amount, NaN),
    balance_after: int(r.balance_after, NaN),
    note: str(r.note, 200),
    metadata: typeof r.metadata === "string" ? r.metadata.slice(0, 2000) : JSON.stringify(r.metadata || {}),
    created_at: str(r.created_at, 40),
    revision: int(r.revision, NaN),
  })).sort((a, b) => a.revision - b.revision);
  let last = 0;
  ledger.forEach((r) => {
    if (!Number.isInteger(r.amount) || !Number.isInteger(r.balance_after) || r.balance_after < 0) throw new Error("bad ledger row");
    if (!Number.isInteger(r.revision) || r.revision <= last) throw new Error("bad ledger revision");
    if (!r.kind || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}T/.test(r.created_at)) throw new Error("bad ledger row");
    last = r.revision;
  });

  const rules = (Array.isArray(raw.allowanceRules) ? raw.allowanceRules : []).map((r) => ({
    id: int(r.id, 1),
    amount: int(r.amount, ALLOWANCE),
    period: ["daily", "weekly", "monthly"].indexOf(r.period) >= 0 ? r.period : "daily",
    weekday: r.weekday == null ? null : int(r.weekday, null),
    monthday: r.monthday == null ? null : int(r.monthday, null),
    effective_date: str(r.effective_date, 10),
    created_at: str(r.created_at, 40) || iso(now),
  })).filter((r) => /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(r.effective_date) && r.amount > 0);
  if (!rules.length) throw new Error("no allowance rule");

  const claims = (Array.isArray(raw.claims) ? raw.claims : []).map((c) => ({
    id: str(c.id, 64) || uid(),
    rule_id: int(c.rule_id, 1),
    period_key: str(c.period_key, 10),
    amount: int(c.amount, 0),
    claim_kind: c.claim_kind === "makeup" ? "makeup" : "on_time",
    claimed_at: str(c.claimed_at, 40),
  })).filter((c) => /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(c.period_key));

  const grants = (Array.isArray(raw.grants) ? raw.grants : []).map((g) => ({
    id: str(g.id, 64) || uid(),
    amount: int(g.amount, 0),
    note: str(g.note, 80),
    is_bonus: !!g.is_bonus,
    created_at: str(g.created_at, 40) || iso(now),
    claimed_at: g.claimed_at ? str(g.claimed_at, 40) : null,
  })).filter((g) => g.amount > 0);

  const exchanges = (Array.isArray(raw.exchanges) ? raw.exchanges : []).map((e) => ({
    id: str(e.id, 64),
    token_hash: str(e.token_hash, 64),
    status: e.status === "completed" ? "completed" : e.status === "expired" ? "expired" : "cancelled",
    requested_amount: int(e.requested_amount, 0),
    child_note: str(e.child_note, 80),
    parent_note: e.parent_note == null ? null : str(e.parent_note, 80),
    pig_ids: Array.isArray(e.pig_ids) ? e.pig_ids.map((x) => str(x, 40)).slice(0, 4) : [],
    total_pig_value: int(e.total_pig_value, 0),
    change_amount: int(e.change_amount, 0),
    expires_at: str(e.expires_at, 40),
    created_at: str(e.created_at, 40),
    completed_at: e.completed_at ? str(e.completed_at, 40) : null,
  })).filter((e) => e.id && e.token_hash);

  const cover = typeof raw.cover === "string" && portraitOf({ image: raw.cover }) ? raw.cover : "";
  const backdrop = typeof raw.backdrop === "string" && portraitOf({ image: raw.backdrop }) ? raw.backdrop : "";

  const child = {
    id: id,
    displayName: name,
    tokenHash: digest,
    theme: { kuromi: 1, melody: 1, cinnamoroll: 1 }[raw.theme] ? raw.theme : "melody",
    pinHash: /^pbkdf2\$[0-9]+\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/.test(raw.pinHash || "") ? raw.pinHash : "",
    pinFailures: 0,
    pinLockedUntil: "",
    revision: Math.max(int(raw.revision, 1), last, 1),
    hasCover: !!cover,
    hasBackdrop: !!backdrop,
    coverRev: cover ? int(raw.coverRev, 1) : 0,
    backdropRev: backdrop ? int(raw.backdropRev, 1) : 0,
    adventureUnlimited: !!raw.adventureUnlimited,
    adventurePractice: int(raw.adventurePractice, 0),
    allowanceRules: rules,
    claims: claims,
    grants: grants,
    pigs: pigs,
    ledger: ledger,
    exchanges: exchanges,
    adventure: null,
  };
  return { child: child, cover: cover, backdrop: backdrop };
}

/** 帳本「有沒有實際動過」的指紋：搬家後還沒動過，才允許被更新的那份整本換掉。 */
export function fingerprint(child) {
  return JSON.stringify([
    (child.ledger || []).length,
    (child.claims || []).length,
    (child.grants || []).map((g) => (g.claimed_at ? 1 : 0)).join(""),
    (child.allowanceRules || []).length,
    (child.exchanges || []).filter((e) => e.status === "completed").length,
    child.pinHash ? 1 : 0,
    totalOf(child),
  ]);
}
