// 無頭瀏覽器把整個流程走一遍：搬家 → 領錢 → 消費 → 家長手機核准 → 換裝置 → 斷網。
// 前置：npx wrangler dev -c cloud/worker/wrangler.jsonc --port 8787 --var DEV_ORIGINS:1 --persist-to <暫存>
// 用法：node cloud/worker/test/e2e.mjs <playwright-core 所在的 node_modules> [chrome 執行檔]
// 網頁檔直接從 web/ 讀，掛在正式網域底下（不需要另外開靜態伺服器），對外連線一律擋掉。
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { createHash, randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.resolve(here, "../../../web");
const LEDGER = process.env.PIGGY_LEDGER_ORIGIN || "http://127.0.0.1:8787";
const PAGES = "https://weslie4436.github.io/piggybank";
const require = createRequire(path.resolve(process.argv[2] || "node_modules") + path.sep);
const { chromium } = require("playwright-core");

const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg", ".ico": "image/x-icon", ".json": "application/json" };
const sha = (s) => createHash("sha256").update(s).digest("hex");
const results = [];
function check(name, cond, detail) {
  results.push({ name, ok: !!cond });
  console.log((cond ? "  ✔ " : "  ✖ ") + name + (detail ? "  — " + detail : ""));
}

/** 假的舊備份：測試不去碰真正的中繼站。 */
function fakeCloud(reply) {
  return "window.PiggySchnorr = window.PiggySchnorr || {};\n"
    + "window.PiggyCloud = { pull: async function () { return " + JSON.stringify(reply) + "; }, stop: function () {}, live: function () { return 0; } };";
}

async function newDevice(browser, opts) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, hasTouch: true });
  const errors = [];
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === new URL(LEDGER).origin) return route.continue();
    if (url.origin + url.pathname.slice(0, 10) !== PAGES) return route.abort();
    const rel = decodeURIComponent(url.pathname.slice("/piggybank/".length)) || "index.html";
    const file = path.join(WEB, rel);
    if (!file.startsWith(WEB) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return route.fulfill({ status: 404, body: "" });
    let body = fs.readFileSync(file);
    if (rel === "config.js") body = Buffer.from(body.toString("utf8") + '\nwindow.PIGGY_LEDGER = { origin: "' + LEDGER + '" };\n');
    if (rel === "cloud.js" && opts && opts.relay) body = Buffer.from(fakeCloud(opts.relay));
    if (rel === "vendor/schnorr.js" && opts && opts.relay) body = Buffer.from("");
    return route.fulfill({ status: 200, contentType: TYPES[path.extname(file)] || "application/octet-stream", body });
  });
  context.on("page", (page) => {
    if (process.env.PIGGY_DEBUG) {
      page.on("requestfailed", (r) => console.log("    [failed]", r.method(), r.url().slice(0, 90), r.failure() && r.failure().errorText));
      page.on("response", (r) => { if (r.url().indexOf("/api/") >= 0) console.log("    [api]", r.status(), r.request().method(), r.url().slice(0, 90)); });
      page.on("console", (msg) => console.log("    [console]", msg.type(), msg.text().slice(0, 200)));
    }
    page.on("pageerror", (err) => errors.push(String(err)));
    page.on("console", (msg) => { if (msg.type() === "error" && !/Failed to load resource|net::ERR/.test(msg.text())) errors.push(msg.text()); });
  });
  return { context, errors };
}

/** 舊版留在裝置上的帳本（IndexedDB）。 */
function oldDeviceChild(digest) {
  return {
    id: "ce2e" + digest.slice(0, 12),
    displayName: "測試小豬",
    tokenHash: digest,
    theme: "melody",
    pinHash: "",
    pinFailures: 0,
    pinLockedUntil: "",
    revision: 7,
    cover: "",
    backdrop: "",
    allowanceRules: [{ id: 1, amount: 30, period: "daily", weekday: null, monthday: null, effective_date: "2026-12-10", created_at: "2026-12-10T10:00:00+08:00" }],
    claims: [
      { id: "c1", rule_id: 1, period_key: "2026-12-10", amount: 30, claim_kind: "on_time", claimed_at: "2026-12-10T16:05:00+08:00" },
      { id: "c2", rule_id: 1, period_key: "2026-12-11", amount: 30, claim_kind: "on_time", claimed_at: "2026-12-11T16:05:00+08:00" },
    ],
    grants: [],
    pigs: [{ id: "p1", tier_id: "basic-150", status: "growing", capacity: 150, value: 45, hit_count: 5, daily_yield: 1, yield_cap: 3, pending_yield: 0, page_no: null, slot_no: null, reserved_exchange_id: null, created_at: "2026-12-10T10:00:00+08:00" }],
    ledger: [
      { id: "l1", kind: "allowance_claim", amount: 30, balance_after: 30, note: "今日零用錢", metadata: "{}", created_at: "2026-12-10T16:05:00+08:00", revision: 2 },
      { id: "l2", kind: "allowance_claim", amount: 30, balance_after: 60, note: "今日零用錢", metadata: "{}", created_at: "2026-12-11T16:05:00+08:00", revision: 3 },
      { id: "l3", kind: "exchange_spend", amount: -15, balance_after: 45, note: "消費：舊帳貼紙", metadata: "{}", created_at: "2026-12-11T19:00:00+08:00", revision: 6 },
    ],
    exchanges: [],
    adventure: null,
  };
}

async function seedOldVault(page, child) {
  await page.goto(PAGES + "/icons/pig.png");
  await page.evaluate((c) => new Promise((resolve, reject) => {
    const req = indexedDB.open("piggybank-local", 1);
    req.onupgradeneeded = () => req.result.createObjectStore("kv");
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const tx = req.result.transaction("kv", "readwrite");
      tx.objectStore("kv").put({ revision: 9, inviteToken: "x", inviteTokenHash: "y", guides: { foot: 88, coin: 22 }, children: [c], cloudChecked: {} }, "vault");
      tx.oncomplete = () => { req.result.close(); resolve(); };
      tx.onerror = () => reject(tx.error);
    };
  }), child);
}

const balance = (page) => page.locator("#bal-num").innerText().then((t) => Number(t.replace(/[^0-9]/g, "")));
async function waitBalance(page, n) {
  await page.waitForFunction((want) => Number((document.getElementById("bal-num").textContent || "").replace(/[^0-9]/g, "")) === want, n, { timeout: 15000 });
}
async function api(method, pathname, key, body) {
  const res = await fetch(LEDGER + pathname, {
    method,
    headers: Object.assign({ "Content-Type": "application/json" }, key ? { Authorization: "Bearer " + key } : {}),
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, j: await res.json() };
}
async function pressKeys(scope, digits) {
  for (const d of String(digits)) await scope.locator(".key", { hasText: new RegExp("^" + d + "$") }).click();
}

const exe = process.argv[3] || path.join(process.env.LOCALAPPDATA || "", "ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-win64/chrome-headless-shell.exe");
// 測試把正式網域的頁面接到本機的帳本，要關掉瀏覽器「公開網頁不能連本機」的檢查；正式環境連的是 Cloudflare，沒有這個問題。
const browser = await chromium.launch({
  headless: true,
  executablePath: fs.existsSync(exe) ? exe : undefined,
  args: ["--disable-features=LocalNetworkAccessChecks,PrivateNetworkAccessChecks,BlockInsecurePrivateNetworkRequests,PrivateNetworkAccessSendPreflights"],
});
const shots = process.env.PIGGY_SHOTS || "";
const key = randomBytes(24).toString("base64url");
const digest = sha(key);

try {
  console.log("一、舊裝置第一次用新版開啟：帳本自動搬上雲端");
  const deviceA = await newDevice(browser, { relay: { state: "none" } });
  const kid = await deviceA.context.newPage();
  await seedOldVault(kid, oldDeviceChild(digest));
  check("搬家前雲端不認得這把鑰匙", (await api("GET", "/api/door", key)).status === 401);
  await kid.goto(PAGES + "/index.html?k=" + key);
  await kid.locator("#app").waitFor({ state: "visible", timeout: 30000 });
  await waitBalance(kid, 45);
  check("畫面餘額＝舊裝置上的 45 元", (await balance(kid)) === 45);
  check("名字正確", (await kid.locator("#who").innerText()) === "測試小豬");
  let audit = (await api("GET", "/api/audit", key)).j;
  check("雲端對帳通過，舊帳 3 筆都在", audit.ok && audit.ledger_rows === 3 && audit.imports[0].outcome === "created", JSON.stringify(audit.imports));
  if (shots) await kid.screenshot({ path: path.join(shots, "1-home.png") });

  console.log("二、領零用錢");
  const before = (await api("GET", "/api/state", key)).j;
  check("已領過的那兩期不能再領", !before.claimable_periods.some((p) => p.period_key === "2026-12-10" || p.period_key === "2026-12-11"));
  const periods = before.claimable_periods.length;
  check("有可領的零用錢", periods > 0, periods + " 期");
  await kid.locator("#claim").click();
  await waitBalance(kid, 75);
  check("領一次 +30，畫面變 75 元", (await balance(kid)) === 75);
  for (let i = 1; i < periods; i++) {
    await kid.locator("#claim:not([disabled])").click({ timeout: 15000 });
    await waitBalance(kid, 75 + 30 * i);
  }
  const total = 45 + 30 * periods;
  check("全部領完，畫面＝" + total + " 元", (await balance(kid)) === total);
  check("領完後領取鈕消失", await kid.locator("#claim").isHidden());

  console.log("三、消費：孩子出 QR，家長用另一支手機核准");
  await kid.waitForTimeout(600);
  await kid.locator("#spend").click();
  const sheet = kid.locator("#sheet-mask");
  await sheet.waitFor();
  await pressKeys(sheet, "9999");
  check("超過存款時購物鍵不能按", await sheet.locator(".go").isDisabled());
  await sheet.locator(".key", { hasText: "重來" }).click();
  await pressKeys(sheet, "40");
  const reserved = kid.waitForResponse((r) => r.url().endsWith("/api/exchange/reserve") && r.request().method() === "POST");
  await sheet.locator(".go").click();
  const reserve = await (await reserved).json();
  await sheet.locator(".qr-box img").waitFor();
  check("QR 連到家長核准頁", /\/exchange\.html\?v=\d+&x=/.test(reserve.qr_url), reserve.qr_url.replace(/x=.*/, "x=…"));
  check("核准前錢沒有扣", (await api("GET", "/api/state", key)).j.total === total);
  if (shots) await kid.screenshot({ path: path.join(shots, "2-qr.png") });

  const phone = await newDevice(browser);
  const parent = await phone.context.newPage();
  await parent.goto(reserve.qr_url);
  await parent.waitForFunction(() => (document.getElementById("exHey").textContent || "").indexOf("40") >= 0, null, { timeout: 15000 });
  check("家長手機看到 40 元", true);
  const padP = parent.locator("#gate-pad");
  for (const d of "246810") await padP.locator('[data-num="' + d + '"]').click();
  await parent.locator("#parent-note").fill("彩色筆");
  await parent.locator("#exApprove").click();
  await parent.waitForFunction(() => (document.getElementById("status").textContent || "") === "已核准", null, { timeout: 20000 });
  check("家長手機顯示已核准", true);
  if (shots) await parent.screenshot({ path: path.join(shots, "3-parent.png") });
  await waitBalance(kid, total - 40);
  check("孩子畫面自動變成 " + (total - 40) + " 元", (await balance(kid)) === total - 40);

  console.log("四、家長密碼打錯");
  await kid.waitForTimeout(2500);
  await kid.locator(".toast").waitFor({ state: "detached", timeout: 15000 }).catch(() => {});
  await kid.locator("#spend").click();
  await kid.locator("#sheet-mask").waitFor();
  await pressKeys(kid.locator("#sheet-mask"), "10");
  const reserved2 = kid.waitForResponse((r) => r.url().endsWith("/api/exchange/reserve") && r.request().method() === "POST");
  await kid.locator("#sheet-mask .go").click();
  const reserve2 = await (await reserved2).json();
  const parent2 = await phone.context.newPage();
  await parent2.goto(reserve2.qr_url);
  await parent2.waitForFunction(() => (document.getElementById("exHey").textContent || "").indexOf("10") >= 0, null, { timeout: 15000 });
  for (const d of "111111") await parent2.locator('#gate-pad [data-num="' + d + '"]').click();
  await parent2.locator("#parent-note").fill("糖果");
  await parent2.locator("#exApprove").click();
  await parent2.waitForFunction(() => (document.getElementById("status").textContent || "") === "家長密碼錯誤", null, { timeout: 20000 });
  check("密碼錯：顯示家長密碼錯誤，沒有扣款", (await api("GET", "/api/state", key)).j.total === total - 40);
  check("鍵盤可以重打", !(await parent2.locator("#gate-pad").evaluate((el) => el.classList.contains("is-off") || el.classList.contains("is-sealed"))));
  for (const d of "246810") await parent2.locator('#gate-pad [data-num="' + d + '"]').click();
  await parent2.locator("#exApprove").click();
  await parent2.waitForFunction(() => (document.getElementById("status").textContent || "") === "已核准", null, { timeout: 20000 });
  await waitBalance(kid, total - 50);
  check("重打正確密碼後核准，畫面＝" + (total - 50) + " 元", (await balance(kid)) === total - 50);

  console.log("五、存錢日記與對帳");
  await kid.waitForTimeout(2500);
  await kid.locator("#ledger-btn").click();
  await kid.locator("#sheet-mask .row").first().waitFor();
  const diary = await kid.locator("#sheet-mask .rows").innerText();
  check("日記看得到新消費和搬家前的舊帳", diary.indexOf("彩色筆") >= 0 && diary.indexOf("糖果") >= 0 && diary.indexOf("舊帳貼紙") >= 0);
  if (shots) await kid.screenshot({ path: path.join(shots, "4-diary.png") });
  await kid.locator("#sheet-mask .x").click();
  audit = (await api("GET", "/api/audit", key)).j;
  check("雲端對帳通過：餘額＝帳本加總", audit.ok && audit.total === total - 50, "共 " + audit.ledger_rows + " 筆");
  const summary = (await api("GET", "/api/summary?year=2026", key)).j;
  check("年度彙總：花了 65 元、3 筆", summary.spent === 65 && summary.spend_count === 3, JSON.stringify({ spent: summary.spent, n: summary.spend_count }));

  console.log("六、換一台全新的裝置，用同一個連結");
  const deviceB = await newDevice(browser, { relay: { state: "none" } });
  const kidB = await deviceB.context.newPage();
  await kidB.goto(PAGES + "/index.html?k=" + key);
  await kidB.locator("#app").waitFor({ state: "visible", timeout: 30000 });
  await waitBalance(kidB, total - 50);
  check("新裝置直接看到同一本帳", (await balance(kidB)) === total - 50);

  console.log("七、舊裝置上過期的帳本不會蓋掉雲端");
  const deviceC = await newDevice(browser, { relay: { state: "none" } });
  const kidC = await deviceC.context.newPage();
  const stale = oldDeviceChild(digest);
  stale.revision = 999;
  stale.pigs[0].value = 5000;
  stale.ledger.push({ id: "l9", kind: "bonus_claim", amount: 4955, balance_after: 5000, note: "過期裝置上的帳", metadata: "{}", created_at: "2026-12-12T10:00:00+08:00", revision: 900 });
  await seedOldVault(kidC, stale);
  await kidC.goto(PAGES + "/index.html?k=" + key);
  await kidC.locator("#app").waitFor({ state: "visible", timeout: 30000 });
  await waitBalance(kidC, total - 50);
  audit = (await api("GET", "/api/audit", key)).j;
  check("雲端餘額不變，那份只留底（conflict）", audit.total === total - 50 && audit.imports[audit.imports.length - 1].outcome === "conflict", audit.imports.map((i) => i.outcome).join(","));

  console.log("八、斷網");
  await deviceB.context.route(LEDGER + "/**", (route) => route.abort());
  await kidB.reload();
  await kidB.locator("#app").waitFor({ state: "visible", timeout: 30000 });
  await waitBalance(kidB, total - 50);
  check("沒網路時仍看得到上次的餘額", (await balance(kidB)) === total - 50);
  check("雲朵顯示連不上", (await kidB.locator("#cloud-dot").getAttribute("data-state")) === "waiting");
  await kidB.locator("#spend").click();
  await kidB.locator("#sheet-mask").waitFor();
  await pressKeys(kidB.locator("#sheet-mask"), "5");
  await kidB.locator("#sheet-mask .go").click();
  await kidB.waitForFunction(() => /連不上/.test((document.querySelector("#sheet-mask .hint") || {}).textContent || ""), null, { timeout: 30000 });
  check("沒網路時不能消費，畫面有說明", true);
  check("雲端餘額沒有被動到", (await api("GET", "/api/state", key)).j.total === total - 50);
  if (shots) await kidB.screenshot({ path: path.join(shots, "5-offline.png") });

  console.log("九、沒有任何舊資料的無效鑰匙");
  const deviceD = await newDevice(browser, { relay: { state: "none" } });
  const kidD = await deviceD.context.newPage();
  await kidD.goto(PAGES + "/index.html?k=" + randomBytes(24).toString("base64url"));
  await kidD.waitForFunction(() => /無效/.test(document.getElementById("boot-text").textContent || ""), null, { timeout: 30000 });
  check("無效鑰匙進不去", await kidD.locator("#app").isHidden());

  const errs = [].concat(deviceA.errors, deviceB.errors, deviceC.errors, phone.errors).filter((e) => !/ERR_FAILED|Failed to fetch|AbortError/.test(e));
  check("瀏覽器沒有程式錯誤", errs.length === 0, errs.slice(0, 3).join(" | "));
} catch (err) {
  check("流程中斷：" + String(err && err.message || err).split("\n")[0], false);
  for (const context of browser.contexts()) {
    for (const page of context.pages()) {
      const boot = await page.locator("#boot-text").innerText().catch(() => "");
      console.log("    頁面", page.url().replace(/k=[^&#]+/g, "k=…").replace(/x=[^&#]+/g, "x=…"), boot ? "｜" + boot : "");
    }
  }
} finally {
  await browser.close();
}
const failed = results.filter((r) => !r.ok).length;
console.log("\n" + (results.length - failed) + " / " + results.length + " 通過");
process.exit(failed ? 1 : 0);
