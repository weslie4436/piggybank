// 把公開中繼站上某把入口鑰匙的加密帳本讀下來、解密、存進 data/rescue/（不進 git）。
// 只讀不寫：不會往中繼站送任何東西。
// 用法：node tools/rescue_relay.mjs <含 ?k= 的網址檔或鑰匙檔> [輸出資料夾]
import fs from "node:fs";
import path from "node:path";
import { createHash, webcrypto } from "node:crypto";

const RELAYS = [
  "wss://nos.lol",
  "wss://relay.primal.net",
  "wss://nostr.mom",
  "wss://relay.nostr.net",
  "wss://purplerelay.com",
  "wss://nostr.bitcoiner.social",
];
const D_TAG = process.env.PIGGY_DTAG || "piggybank:weslie4436";
const KIND = 30078;

const src = process.argv[2];
const outDir = process.argv[3] || path.join("data", "rescue");
if (!src) { console.error("缺少鑰匙檔路徑"); process.exit(2); }
const text = fs.readFileSync(src, "utf8").trim();
const m = /[?&]k=([^&#\s]+)/.exec(text);
const key = decodeURIComponent(m ? m[1] : text);
const digest = createHash("sha256").update(key).digest("hex");
const raw = createHash("sha256").update("piggybank/backup/seal/v1:" + key).digest();
const aes = await webcrypto.subtle.importKey("raw", raw, "AES-GCM", false, ["decrypt"]);

async function open(content) {
  try {
    const buf = Buffer.from(content, "base64");
    const pt = await webcrypto.subtle.decrypt({ name: "AES-GCM", iv: buf.subarray(0, 12) }, aes, buf.subarray(12));
    return JSON.parse(Buffer.from(pt).toString("utf8"));
  } catch { return null; }
}

function ask(url) {
  return new Promise((resolve) => {
    const events = [];
    let ws;
    const done = (state) => { clearTimeout(timer); try { ws.close(); } catch {} resolve({ url, state, events }); };
    const timer = setTimeout(() => done("timeout"), 15000);
    try { ws = new WebSocket(url); } catch { clearTimeout(timer); resolve({ url, state: "unreachable", events }); return; }
    ws.onerror = () => done("unreachable");
    ws.onopen = () => ws.send(JSON.stringify(["REQ", "r", { kinds: [KIND], "#d": [D_TAG], limit: 500 }]));
    ws.onmessage = (msg) => {
      let d; try { d = JSON.parse(msg.data); } catch { return; }
      if (d[0] === "EVENT" && d[1] === "r") events.push(d[2]);
      if (d[0] === "EOSE" && d[1] === "r") done("answered");
    };
  });
}

const results = await Promise.all(RELAYS.map(ask));
let best = null;
for (const r of results) {
  let mine = 0, top = 0;
  for (const ev of r.events) {
    const doc = await open(ev.content);
    if (!doc || !doc.child) continue;
    mine += 1;
    top = Math.max(top, doc.rev || 0);
    if (!best || (doc.rev || 0) > (best.doc.rev || 0)) best = { doc, ev, url: r.url };
  }
  console.log(`${r.url}: ${r.state}，共 ${r.events.length} 則，其中這把鑰匙 ${mine} 則，最高版號 ${top}`);
}
console.log("鑰匙指紋（token_hash）:", digest);

// 不管解不解得開，密文都原樣留一份：之後拿到對的鑰匙還能解。
{
  const all = new Map();
  for (const r of results) for (const ev of r.events) {
    if (ev && ev.id && !all.has(ev.id)) all.set(ev.id, ev);
  }
  if (all.size) {
    fs.mkdirSync(outDir, { recursive: true });
    const rawFile = path.join(outDir, `raw-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
    fs.writeFileSync(rawFile, JSON.stringify([...all.values()], null, 2));
    for (const ev of all.values()) {
      console.log(`密文：作者 ${String(ev.pubkey).slice(0, 12)}…，時間 ${new Date(ev.created_at * 1000).toISOString()}，${ev.content.length} 字元`);
    }
    console.log(`密文共 ${all.size} 則，已存 ${rawFile}`);
  }
}
if (!best) { console.log("結果：中繼站上找不到這把鑰匙的備份"); process.exit(1); }

fs.mkdirSync(outDir, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const file = path.join(outDir, `${digest.slice(0, 12)}-rev${best.doc.rev || 0}-${stamp}.json`);
fs.writeFileSync(file, JSON.stringify({ rescued_at: new Date().toISOString(), from: best.url, event: best.ev, doc: best.doc }, null, 2));
console.log(`結果：找到版號 ${best.doc.rev}，備份時間 ${best.doc.saved_at}，已存 ${file}`);
process.exit(0);
