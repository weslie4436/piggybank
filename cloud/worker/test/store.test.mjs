// 雲端帳本的規則與驗算測試。執行：node --test cloud/worker/test/
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { LedgerStore, verifyChange } from "../store.mjs";
import { SEED } from "../core.mjs";

const INVITE = "invite-key-for-tests-0001";
const sha = (s) => createHash("sha256").update(s).digest("hex");

function adapter(db) {
  return {
    all: (q, ...p) => db.prepare(q).all(...p),
    run: (q, ...p) => { db.prepare(q).run(...p); },
    tx: (fn) => {
      db.exec("BEGIN");
      try { fn(); db.exec("COMMIT"); } catch (err) { db.exec("ROLLBACK"); throw err; }
    },
  };
}

function setup(startIso, db) {
  const clock = { t: new Date(startIso || "2026-12-19T10:00:00+08:00") };
  db = db || new DatabaseSync(":memory:");
  const logs = [];
  const store = new LedgerStore(adapter(db), {
    pages: "https://example.test/piggybank",
    exchangePageVersion: "11",
    inviteTokenHash: sha(INVITE),
    now: () => new Date(clock.t.getTime()),
    log: (...a) => logs.push(a),
  });
  const call = (method, path, key, body, opId) => store.request({ method, path, key, body, opId });
  return { store, db, clock, logs, call };
}

async function join(env, name) {
  const res = await env.call("POST", "/api/join", INVITE, { display_name: name });
  assert.equal(res.status, 200);
  return res.body.token;
}

async function claimAll(env, key) {
  const state = (await env.call("GET", "/api/state", key)).body;
  for (const p of state.claimable_periods) {
    const r = await env.call("POST", "/api/claim", key, { period_key: p.period_key });
    assert.equal(r.status, 200);
  }
  return (await env.call("GET", "/api/state", key)).body;
}

async function spend(env, key, amount, pin, note) {
  const r = await env.call("POST", "/api/exchange/reserve", key, { amount, child_note: "消費" });
  assert.equal(r.status, 200);
  const a = await env.call("POST", "/api/exchange/approve", "", { x: r.body.token, pin, parent_note: note });
  return { reserve: r, approve: a };
}

test("新帳號有 7 天零用錢可領，同一期只能領一次", async () => {
  const env = setup();
  const key = await join(env, "小恬");
  let state = (await env.call("GET", "/api/state", key)).body;
  assert.equal(state.total, 0);
  assert.equal(state.claimable_periods.length, 7);
  const first = state.claimable_periods[0].period_key;
  assert.equal((await env.call("POST", "/api/claim", key, { period_key: first })).status, 200);
  const again = await env.call("POST", "/api/claim", key, { period_key: first });
  assert.equal(again.status, 409);
  assert.equal(again.body.error, "not_claimable");
  state = await claimAll(env, key);
  assert.equal(state.total, 210);
  assert.equal(state.claimable_periods.length, 0);
  const audit = (await env.call("GET", "/api/audit", key)).body;
  assert.equal(audit.ok, true);
  assert.equal(audit.ledger_rows, 7);
});

test("下午四點重置：過了四點才多一期，時間以伺服器為準", async () => {
  const env = setup("2026-12-19T15:59:00+08:00");
  const key = await join(env, "小恬");
  await claimAll(env, key);
  assert.equal((await env.call("GET", "/api/state", key)).body.claimable_periods.length, 0);
  env.clock.t = new Date("2026-12-19T16:00:00+08:00");
  const state = (await env.call("GET", "/api/state", key)).body;
  assert.deepEqual(state.claimable_periods.map((p) => p.period_key), ["2026-12-19"]);
  assert.equal(state.claimable_periods[0].claim_kind, "on_time");
});

test("消費：家長核准才扣款，重複核准不會扣兩次", async () => {
  const env = setup();
  const key = await join(env, "小恬");
  await claimAll(env, key);
  const { reserve, approve } = await spend(env, key, 60, "123456", "文具");
  assert.equal(approve.status, 200);
  assert.equal(approve.body.spent, 60);
  let state = (await env.call("GET", "/api/state", key)).body;
  assert.equal(state.total, 150);
  const twice = await env.call("POST", "/api/exchange/approve", "", { x: reserve.body.token, pin: "123456", parent_note: "文具" });
  assert.equal(twice.status, 200);
  state = (await env.call("GET", "/api/state", key)).body;
  assert.equal(state.total, 150);
  const status = await env.call("GET", "/api/exchange/status?id=" + reserve.body.id, key);
  assert.equal(status.body.status, "completed");
  const rows = (await env.call("GET", "/api/ledger?limit=100", key)).body;
  assert.equal(rows[0].kind, "exchange_spend");
  assert.equal(rows[0].amount, -60);
  assert.equal(rows[0].balance_after, 150);
  assert.equal(rows[0].note, "消費：文具");
});

test("核准前只是保留：取消或過期錢都還在，超過存款不能花", async () => {
  const env = setup();
  const key = await join(env, "小恬");
  await claimAll(env, key);
  const over = await env.call("POST", "/api/exchange/reserve", key, { amount: 211, child_note: "消費" });
  assert.equal(over.body.error, "insufficient_pigs");
  const r = await env.call("POST", "/api/exchange/reserve", key, { amount: 100, child_note: "消費" });
  assert.equal((await env.call("GET", "/api/state", key)).body.total, 210);
  await env.call("POST", "/api/exchange/cancel", key, { x: r.body.token });
  const late = await env.call("POST", "/api/exchange/approve", "", { x: r.body.token, pin: "123456", parent_note: "x" });
  assert.equal(late.body.error, "exchange_cancelled");
  const r2 = await env.call("POST", "/api/exchange/reserve", key, { amount: 100, child_note: "消費" });
  env.clock.t = new Date(env.clock.t.getTime() + 16 * 60 * 1000);
  const expired = await env.call("POST", "/api/exchange/approve", "", { x: r2.body.token, pin: "123456", parent_note: "x" });
  assert.equal(expired.body.error, "exchange_expired");
  assert.equal((await env.call("GET", "/api/state", key)).body.total, 210);
  assert.equal((await env.call("GET", "/api/audit", key)).body.ok, true);
});

test("家長密碼：錯三次鎖十分鐘，而且鎖定狀態有存下來", async () => {
  const env = setup();
  const key = await join(env, "小恬");
  await claimAll(env, key);
  await spend(env, key, 10, "123456", "糖果");   // 第一次輸入的六位數成為家長密碼
  const r = await env.call("POST", "/api/exchange/reserve", key, { amount: 10, child_note: "消費" });
  for (let i = 0; i < 3; i++) {
    const bad = await env.call("POST", "/api/exchange/approve", "", { x: r.body.token, pin: "000000", parent_note: "糖果" });
    assert.equal(bad.body.error, "bad_pin");
  }
  // 重開一個 store（模擬雲端重啟）：鎖定還在
  const again = setup(null, env.db);
  again.clock.t = env.clock.t;
  const locked = await again.call("POST", "/api/exchange/approve", "", { x: r.body.token, pin: "123456", parent_note: "糖果" });
  assert.equal(locked.status, 423);
  again.clock.t = new Date(env.clock.t.getTime() + 11 * 60 * 1000);
  const ok = await again.call("POST", "/api/exchange/approve", "", { x: r.body.token, pin: "123456", parent_note: "糖果" });
  assert.equal(ok.status, 200);
  assert.equal((await again.call("GET", "/api/state", key)).body.total, 190);
});

test("獎金：家長發、孩子領，重送同一個操作編號只會發一次", async () => {
  const env = setup();
  const key = await join(env, "小恬");
  const g1 = await env.call("POST", "/api/grant", key, { pin: "123456", amount: 500, note: "考一百分", is_bonus: true }, "op-grant-0001");
  const g2 = await env.call("POST", "/api/grant", key, { pin: "123456", amount: 500, note: "考一百分", is_bonus: true }, "op-grant-0001");
  assert.equal(g1.status, 200);
  assert.deepEqual(g2.body, g1.body);
  let state = (await env.call("GET", "/api/state", key)).body;
  assert.equal(state.pending_grants.length, 1);
  const period = state.claimable_periods[0].period_key;
  assert.equal((await env.call("POST", "/api/claim", key, { period_key: period })).body.error, "bonus_waiting");
  const c = await env.call("POST", "/api/claim", key, { grant_id: g1.body.id }, "op-claim-0001");
  const c2 = await env.call("POST", "/api/claim", key, { grant_id: g1.body.id }, "op-claim-0001");
  assert.equal(c.status, 200);
  assert.deepEqual(c2.body, c.body);
  state = (await env.call("GET", "/api/state", key)).body;
  assert.equal(state.total, 500);
  const reused = await env.call("POST", "/api/claim", key, { period_key: period }, "op-grant-0001");
  assert.equal(reused.body.error, "op_conflict");
});

test("帳本只能新增：資料庫擋掉修改與刪除", async () => {
  const env = setup();
  const key = await join(env, "小恬");
  await claimAll(env, key);
  assert.throws(() => env.db.exec("UPDATE ledger SET amount = 9999"), /append-only/);
  assert.throws(() => env.db.exec("DELETE FROM ledger"), /append-only/);
  assert.equal((await env.call("GET", "/api/audit", key)).body.ok, true);
});

test("驗算：偷改舊帳、金額對不上都會被擋下", () => {
  const row = (rev, amount, after) => ({ id: "r" + rev, kind: "x", amount, balance_after: after, note: "", metadata: "{}", created_at: "2026-12-19T10:00:00+08:00", revision: rev });
  const child = (value, ledger, rev) => ({ revision: rev, pigs: [{ status: "growing", value }], ledger, claims: [], grants: [], exchanges: [] });
  const old = child(30, [row(2, 30, 30)], 2);
  assert.equal(verifyChange(old, child(60, [row(2, 30, 30), row(3, 30, 60)], 3)).length, 1);
  assert.throws(() => verifyChange(old, child(60, [row(2, 31, 30), row(3, 30, 60)], 3)), /舊帳被改動/);
  assert.throws(() => verifyChange(old, child(90, [row(2, 30, 30), row(3, 30, 60)], 3)), /不符/);
  assert.throws(() => verifyChange(old, child(60, [row(2, 30, 30), row(3, 30, 61)], 3)), /balance_after/);
  assert.throws(() => verifyChange(old, child(60, [row(2, 30, 30), row(2, 30, 60)], 3)), /版號/);
  assert.throws(() => verifyChange(old, child(30, [], 2)), /變短/);
  assert.throws(() => verifyChange(old, child(100, [row(2, 30, 30)], 3)), /不符/);
  assert.throws(() => verifyChange(child(31, [row(2, 30, 30)], 2), child(61, [row(2, 30, 30), row(3, 30, 61)], 3)), /帳本結餘/);
});

test("驗算沒過的請求整筆作廢，資料庫不變", async () => {
  const env = setup();
  const key = await join(env, "小恬");
  await claimAll(env, key);
  // 把記憶體裡的餘額弄壞，下一筆寫入應該被擋下並且不落地
  env.store.vault.children[0].pigs[0].value = 999;
  const state = (await env.call("GET", "/api/state", key)).body;
  env.clock.t = new Date("2026-12-19T16:00:00+08:00");
  const bad = await env.call("POST", "/api/claim", key, { period_key: "2026-12-19" });
  assert.equal(state.total, 999);
  assert.equal(bad.status, 500);
  assert.equal(bad.body.error, "ledger_check_failed");
  // 作廢後從資料庫重讀，餘額回到正確的 210
  const after = (await env.call("GET", "/api/state", key)).body;
  assert.equal(after.total, 210);
  assert.equal((await env.call("GET", "/api/audit", key)).body.ok, true);
});

const SEEDED_KEY_HASH = SEED[2].token_hash;   // 章小恬

function deviceChild(overrides) {
  const ledger = [
    { id: "a1", kind: "allowance_claim", amount: 5, balance_after: 5, note: "開戶帶入", metadata: "{}", created_at: "2026-11-24T20:00:00+08:00", revision: 1 },
    { id: "a2", kind: "allowance_claim", amount: 30, balance_after: 35, note: "今日零用錢", metadata: "{}", created_at: "2026-11-25T16:05:00+08:00", revision: 2 },
    { id: "a3", kind: "exchange_spend", amount: -30, balance_after: 5, note: "消費：Egg", metadata: "{}", created_at: "2026-11-25T19:00:00+08:00", revision: 5 },
  ];
  return Object.assign({
    id: "cb3b8ea59f565e3e3",
    displayName: "章小恬",
    tokenHash: "whatever-the-device-says",
    theme: "melody",
    pinHash: "",
    revision: 6,
    cover: "data:image/jpeg;base64,AAAA",
    coverRev: 123,
    allowanceRules: [{ id: 1, amount: 30, period: "daily", weekday: null, monthday: null, effective_date: "2026-11-24", created_at: "2026-11-24T20:00:00+08:00" }],
    claims: [{ id: "c1", rule_id: 1, period_key: "2026-11-25", amount: 30, claim_kind: "on_time", claimed_at: "2026-11-25T16:05:00+08:00" }],
    grants: [],
    pigs: [{ id: "p1", tier_id: "basic-150", status: "reserved", capacity: 150, value: 5, hit_count: 5, daily_yield: 1, yield_cap: 3, pending_yield: 0, reserved_exchange_id: "e9" }],
    ledger: ledger,
    exchanges: [{ id: "e9", token: "plain-token", token_hash: "h9", status: "pending", requested_amount: 5, child_note: "消費", pig_ids: ["p1"], total_pig_value: 5, change_amount: 0, expires_at: "2026-12-19T10:10:00+08:00", created_at: "2026-12-19T09:55:00+08:00" }],
    adventure: null,
  }, overrides || {});
}

/** 用一把「指紋等於章小恬」的假鑰匙測搬家：直接把 SEED 指紋換成測試鑰匙的。 */
function withSeedKey(fn) {
  const key = "seeded-child-key-000000001";
  const original = SEED[2].token_hash;
  SEED[2].token_hash = sha(key);
  return Promise.resolve(fn(key)).finally(() => { SEED[2].token_hash = original; });
}

test("搬家：裝置上的帳本整本搬上雲端，歷史一筆不少", () => withSeedKey(async (key) => {
  assert.equal(SEEDED_KEY_HASH.length, 64);
  const env = setup();
  assert.equal((await env.call("GET", "/api/door", key)).body.error, "needs_migration");
  const m = await env.call("POST", "/api/migrate", key, { child: deviceChild(), source: "device" });
  assert.equal(m.status, 200);
  assert.equal(m.body.outcome, "created");
  assert.equal(m.body.total, 5);
  const door = (await env.call("GET", "/api/door", key)).body;
  assert.equal(door.kind, "personal");
  assert.equal(door.reader.display_name, "章小恬");
  assert.equal(door.reader.has_cover, true);
  assert.equal((await env.call("GET", "/api/portrait?kind=cover", key)).body.data, "data:image/jpeg;base64,AAAA");
  const rows = (await env.call("GET", "/api/ledger?limit=100", key)).body;
  assert.deepEqual(rows.map((r) => r.amount), [-30, 30, 5]);
  // 搬家當下掛著的 QR 作廢，撲滿放回可用；已領過的那一期不能再領
  const state = (await env.call("GET", "/api/state", key)).body;
  assert.equal(state.active_pig.status, "growing");
  assert.equal(state.claimable_periods.some((p) => p.period_key === "2026-11-25"), false);
  assert.equal(state.claimable_periods[0].period_key, "2026-11-24");
  const summary = (await env.call("GET", "/api/summary?year=2026", key)).body;
  assert.equal(summary.spent, 30);
  assert.equal(summary.spend_count, 1);
  const audit = (await env.call("GET", "/api/audit", key)).body;
  assert.equal(audit.ok, true);
  assert.equal(audit.import_audit.ok, true);
  // 同一份再送一次：不重複
  assert.equal((await env.call("POST", "/api/migrate", key, { child: deviceChild(), source: "device" })).body.outcome, "kept");
  assert.equal((await env.call("GET", "/api/ledger?limit=100", key)).body.length, 3);
}));

test("搬家：雲端還沒動過時，比較新的那份會整本換上；動過之後就只存檔不覆蓋", () => withSeedKey(async (key) => {
  const env = setup();
  await env.call("POST", "/api/migrate", key, { child: deviceChild(), source: "relay" });
  const newer = deviceChild({ revision: 9 });
  newer.pigs[0].value = 35;
  newer.ledger = newer.ledger.concat([{ id: "a4", kind: "allowance_claim", amount: 30, balance_after: 35, note: "今日零用錢", metadata: "{}", created_at: "2026-11-26T16:05:00+08:00", revision: 8 }]);
  const m = await env.call("POST", "/api/migrate", key, { child: newer, source: "device" });
  assert.equal(m.body.outcome, "superseded");
  assert.equal((await env.call("GET", "/api/state", key)).body.total, 35);
  assert.equal((await env.call("GET", "/api/ledger?limit=100", key)).body.length, 4);
  assert.equal((await env.call("GET", "/api/audit", key)).body.generation, 2);
  // 雲端記了一筆新帳之後，再來一份更新的：不覆蓋，只存檔
  const state = (await env.call("GET", "/api/state", key)).body;
  await env.call("POST", "/api/claim", key, { period_key: state.claimable_periods[0].period_key });
  const newest = deviceChild({ revision: 20 });
  const c = await env.call("POST", "/api/migrate", key, { child: newest, source: "device" });
  assert.equal(c.body.outcome, "conflict");
  assert.equal((await env.call("GET", "/api/state", key)).body.total, 65);
  const audit = (await env.call("GET", "/api/audit", key)).body;
  assert.deepEqual(audit.imports.map((i) => i.outcome), ["created", "superseded", "conflict"]);
  assert.equal(audit.ok, true);
}));

test("搬家：找不到任何紀錄時，確定備份沒有才用開戶底稿", () => withSeedKey(async (key) => {
  const env = setup();
  const wait = await env.call("POST", "/api/migrate", key, { child: null, source: "none", relay_state: "unknown" });
  assert.equal(wait.status, 503);
  const m = await env.call("POST", "/api/migrate", key, { child: null, source: "none", relay_state: "none" });
  assert.equal(m.body.outcome, "seeded");
  assert.equal(m.body.total, 5);
  // 之後真正的裝置帶著完整帳本來：雲端還沒動過，換成裝置那份
  const real = await env.call("POST", "/api/migrate", key, { child: deviceChild(), source: "device" });
  assert.equal(real.body.outcome, "superseded");
  const unknown = await env.call("POST", "/api/migrate", "some-random-key-00000001", { child: null, source: "none", relay_state: "none" });
  assert.equal(unknown.status, 401);
}));

test("搬家：裝置上餘額和帳本對不上時，補一筆看得見的差額，不改舊帳", () => withSeedKey(async (key) => {
  const env = setup();
  const off = deviceChild();
  off.pigs[0].value = 12;   // 帳本結餘是 5
  const m = await env.call("POST", "/api/migrate", key, { child: off, source: "device" });
  assert.equal(m.body.total, 12);
  const rows = (await env.call("GET", "/api/ledger?limit=100", key)).body;
  assert.equal(rows[0].kind, "import_adjust");
  assert.equal(rows[0].amount, 7);
  assert.equal(rows[0].balance_after, 12);
  assert.deepEqual(rows.slice(1).map((r) => r.amount), [-30, 30, 5]);
  const audit = (await env.call("GET", "/api/audit", key)).body;
  assert.equal(audit.ok, true);
  assert.equal(audit.import_audit.ok, false);
  assert.equal(audit.import_audit.gap, 7);
  const state = (await env.call("GET", "/api/state", key)).body;
  assert.equal((await env.call("POST", "/api/claim", key, { period_key: state.claimable_periods[0].period_key })).status, 200);
}));

test("搬家：壞掉的帳本被拒絕但留底", () => withSeedKey(async (key) => {
  const env = setup();
  const broken = deviceChild();
  broken.ledger[1].amount = "30";
  const m = await env.call("POST", "/api/migrate", key, { child: broken, source: "device" });
  assert.equal(m.status, 400);
  assert.equal(env.db.prepare("SELECT outcome FROM imports").all()[0].outcome, "rejected");
  assert.equal((await env.call("GET", "/api/door", key)).body.error, "needs_migration");
}));

test("重啟後資料一樣，別人的鑰匙看不到這本帳", async () => {
  const env = setup();
  const key = await join(env, "小恬");
  const other = await join(env, "小毛");
  await claimAll(env, key);
  await spend(env, key, 45, "654321", "貼紙");
  const before = (await env.call("GET", "/api/ledger?limit=100", key)).body;
  const again = setup(null, env.db);
  assert.deepEqual((await again.call("GET", "/api/ledger?limit=100", key)).body, before);
  assert.equal((await again.call("GET", "/api/state", key)).body.total, 165);
  assert.equal((await again.call("GET", "/api/state", other)).body.total, 0);
  assert.equal((await again.call("GET", "/api/state", "not-a-real-key-000000")).status, 401);
  assert.equal((await again.call("GET", "/api/state", "")).status, 401);
});
