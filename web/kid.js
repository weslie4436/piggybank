/* 小豬銀行 v4 孩子主畫面。帳本規則全在 vault-local.js，這裡只負責畫面與動畫。
   效能守則：
   - 所有慶祝特效（飛幣、彩帶、愛心、+N 飄字）走同一個 canvas、同一個 rAF 迴圈，不生 DOM。
   - 不用強制重排（offsetWidth）重觸發動畫；元素動畫用 Web Animations API。
   - 音效用 WebAudio 預先解碼，不在動畫中 new Audio()。
   - 慶祝期間 body.celebrating 暫停環境動畫；數字滾動節流更新。 */
(function () {
  "use strict";
  const $ = function (id) { return document.getElementById(id); };
  const balanceEl = $("balance");
  const balNum = $("bal-num");
  const pig = $("pig");
  const pigWrap = $("pig-wrap");
  const claimBtn = $("claim");
  const claimText = $("claim-text");
  const claimAmt = $("claim-amt");
  const claimCount = $("claim-count");
  const waitCard = $("wait-card");
  const waitClock = $("wait-clock");
  const fx = $("fx");
  const perk = $("perk");
  const perkAmt = $("perk-amt");
  const cloudDot = $("cloud-dot");
  const SAY_HAPPY = ["好飽～", "謝謝你！", "存起來囉", "噗噗！", "我變胖了"];
  const SAY_POKE = ["嘿嘿", "好癢！", "噗～", "要存錢喔", "今天好嗎？"];
  let key = "";
  let snapshot = null;
  let shown = 0;
  let busy = false;
  let claiming = false;
  let clockTimer = 0;
  let parentPin = "";
  const reduced = !!(window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches);

  /* ---------- 基礎 ---------- */
  function api(path, opts) { return window.FamiGate.api(path, key, opts || {}); }
  function post(path, body, method) {
    return api(path, {
      method: method || "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body || {}),
      timeout: 20000,
    });
  }
  function msgOf(x, fallback) { return (x && x.j && x.j.message) || fallback; }
  const lastRun = Object.create(null);
  function cool(name, ms) {
    const t = performance.now();
    if (lastRun[name] && t - lastRun[name] < ms) return false;
    lastRun[name] = t;
    return true;
  }
  function buzz(ms) { if (!cool("buzz", 60)) return; try { if (navigator.vibrate) navigator.vibrate(ms); } catch (e) {} }

  /* ---------- 音效：WebAudio 預解碼 ---------- */
  const sound = (function () {
    let ctx = null;
    const bufs = {};
    const MIN_GAP = { coin: 70, tick: 60 };
    function ensure() {
      if (ctx) return ctx;
      try {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return null;
        ctx = new AC();
        ["coin", "tick"].forEach(function (name) {
          fetch("./sounds/" + name + ".wav")
            .then(function (r) { return r.arrayBuffer(); })
            .then(function (ab) { return ctx.decodeAudioData(ab); })
            .then(function (buf) { bufs[name] = buf; })
            .catch(function () {});
        });
      } catch (e) { ctx = null; }
      return ctx;
    }
    // iOS 要在使用者手勢裡解鎖
    function unlock() {
      const c = ensure();
      if (c && c.state === "suspended") c.resume().catch(function () {});
    }
    document.addEventListener("pointerdown", unlock, { capture: true, passive: true });
    function play(name, rate) {
      const c = ensure();
      if (!c || !bufs[name]) return;
      if (!cool("snd:" + name, MIN_GAP[name] || 70)) return;
      try {
        const src = c.createBufferSource();
        src.buffer = bufs[name];
        if (rate) src.playbackRate.value = rate;
        const g = c.createGain();
        g.gain.value = 0.7;
        src.connect(g); g.connect(c.destination);
        src.start();
      } catch (e) {}
    }
    return { play: play };
  })();
  function play(name, rate) { sound.play(name, rate); }

  /* ---------- 元素動畫（不強制重排） ---------- */
  const SPRING = "cubic-bezier(.34,1.56,.64,1)";
  function animOnce(el, frames, opts) {
    if (reduced || !el || !el.animate) return;
    try { el.animate(frames, opts); } catch (e) {}
  }
  function pigJiggle() {
    if (!cool("pigAnim", 180)) return;
    animOnce(pig, [
      { transform: "scale(1,1)" }, { transform: "scale(1.14,.86)" },
      { transform: "scale(.92,1.1) translateY(-12px)" }, { transform: "scale(1.05,.96)" }, { transform: "scale(1,1)" },
    ], { duration: 650, easing: SPRING });
  }
  function pigEat() {
    if (!cool("pigAnim", 120)) return;
    animOnce(pig, [{ transform: "scale(1,1)" }, { transform: "scale(1.1,.9)" }, { transform: "scale(1,1)" }], { duration: 360, easing: "ease" });
  }
  function pigSad() {
    animOnce(pig, [
      { transform: "rotate(0)" }, { transform: "rotate(-5deg)" }, { transform: "rotate(5deg)" }, { transform: "rotate(0)" },
    ], { duration: 900, easing: "ease" });
  }
  function balancePulse(up) {
    balanceEl.classList.remove("pop", "drop");
    animOnce(balanceEl, up
      ? [{ transform: "scale(1)" }, { transform: "scale(1.16)", offset: .4 }, { transform: "scale(1)" }]
      : [{ transform: "scale(1)" }, { transform: "scale(.9) translateY(4px)", offset: .3 }, { transform: "scale(1)" }],
      { duration: up ? 500 : 600, easing: up ? SPRING : "ease" });
  }
  function say(list, text) {
    if (!text && !cool("say", 900)) return;
    const old = pigWrap.querySelector(".pig-say");
    if (old) old.remove();
    const b = document.createElement("div");
    b.className = "pig-say";
    b.textContent = text || list[Math.floor(Math.random() * list.length)];
    pigWrap.appendChild(b);
    setTimeout(function () { b.remove(); }, 2700);
  }
  function toast(big, small) {
    document.querySelectorAll(".toast").forEach(function (o) { o.remove(); });
    const t = document.createElement("div");
    t.className = "toast";
    t.textContent = big;
    if (small) {
      const s = document.createElement("small");
      s.textContent = small;
      t.appendChild(s);
    }
    document.body.appendChild(t);
    setTimeout(function () { t.remove(); }, 2300);
  }

  /* ---------- 特效引擎：單一 canvas、單一 rAF ---------- */
  const FX = (function () {
    const ctx2d = fx.getContext("2d");
    let dpr = 1;
    let parts = [];
    let raf = 0;
    let lastT = 0;
    const coinImg = new Image();
    coinImg.src = "./art/coin-gold.png?v=1";
    const MAX = reduced ? 0 : 160;
    function size() {
      dpr = Math.min(1.5, window.devicePixelRatio || 1);
      fx.width = Math.round(innerWidth * dpr);
      fx.height = Math.round(innerHeight * dpr);
    }
    size();
    addEventListener("resize", size);
    function room(n) {
      if (parts.length + n > MAX) parts.splice(0, parts.length + n - MAX);
    }
    function start() {
      if (!raf && parts.length) { lastT = performance.now(); raf = requestAnimationFrame(tick); }
    }
    function clearAll() {
      parts = [];
      if (raf) { cancelAnimationFrame(raf); raf = 0; }
      ctx2d.setTransform(1, 0, 0, 1, 0, 0);
      ctx2d.clearRect(0, 0, fx.width, fx.height);
    }
    document.addEventListener("visibilitychange", function () { if (document.hidden) clearAll(); });
    function tick(t) {
      const dt = Math.min(2.5, (t - lastT) / 16.7) || 1; // 以 60fps 為 1 的步長
      lastT = t;
      ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx2d.clearRect(0, 0, innerWidth, innerHeight);
      const keep = [];
      for (let i = 0; i < parts.length; i += 1) {
        const p = parts[i];
        p.t += dt;
        let alive = true;
        if (p.kind === "coin") {
          const k = Math.min(1, p.t / p.dur);
          const e = p.ease(k);
          const x = p.x0 + (p.x1 - p.x0) * e;
          const y = p.y0 + (p.y1 - p.y0) * e - p.lift * Math.sin(Math.PI * e);
          const s = p.s0 + (p.s1 - p.s0) * e;
          ctx2d.globalAlpha = k < .08 ? k / .08 : 1;
          ctx2d.translate(x, y);
          ctx2d.rotate(p.rot * e);
          const w = 44 * s;
          if (coinImg.complete && coinImg.naturalWidth) ctx2d.drawImage(coinImg, -w / 2, -w / 2, w, w);
          else { ctx2d.fillStyle = "#ffc94d"; ctx2d.beginPath(); ctx2d.arc(0, 0, w / 2, 0, 6.3); ctx2d.fill(); }
          ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
          if (k >= 1) { alive = false; if (p.onLand) p.onLand(); }
        } else if (p.kind === "confetti") {
          p.vy += 0.3 * dt; p.vx *= Math.pow(0.986, dt);
          p.x += p.vx * dt; p.y += p.vy * dt; p.r += p.vr * dt; p.life -= dt;
          const cs = Math.cos(p.r), sn = Math.sin(p.r);
          ctx2d.globalAlpha = Math.max(0, Math.min(1, p.life / 26));
          ctx2d.transform(cs, sn, -sn, cs, p.x, p.y);
          ctx2d.fillStyle = p.c;
          ctx2d.fillRect(-p.w / 2, -p.h / 2, p.w, p.h * Math.abs(Math.cos(p.r * 2)));
          ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
          alive = p.life > 0 && p.y < innerHeight + 40;
        } else if (p.kind === "text") {
          const k = Math.min(1, p.t / p.dur);
          ctx2d.globalAlpha = k < .15 ? k / .15 : (1 - k);
          ctx2d.font = "800 " + p.size + "px 'Baloo 2','Huninn',sans-serif";
          ctx2d.textAlign = "center";
          ctx2d.lineWidth = 5;
          ctx2d.strokeStyle = "#fff";
          const y = p.y - 90 * k;
          const s = k < .25 ? .5 + 2.4 * k : 1.1 - .1 * k;
          ctx2d.translate(p.x, y); ctx2d.scale(s, s);
          ctx2d.strokeText(p.str, 0, 0);
          ctx2d.fillStyle = p.c;
          ctx2d.fillText(p.str, 0, 0);
          ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
          alive = k < 1;
        } else if (p.kind === "emoji") {
          const k = Math.min(1, p.t / p.dur);
          ctx2d.globalAlpha = k < .2 ? k / .2 : (1 - k);
          ctx2d.font = Math.round(p.size * (0.6 + 0.5 * k)) + "px system-ui";
          ctx2d.textAlign = "center";
          ctx2d.fillText(p.str, p.x + p.dx * k, p.y - 110 * k);
          alive = k < 1;
        }
        if (alive) keep.push(p);
      }
      ctx2d.globalAlpha = 1;
      parts = keep;
      raf = parts.length ? requestAnimationFrame(tick) : 0;
      if (!parts.length) { ctx2d.setTransform(1, 0, 0, 1, 0, 0); ctx2d.clearRect(0, 0, fx.width, fx.height); }
    }
    function flyCoins(fromEl, count, onEach) {
      const n = reduced ? 1 : Math.max(3, Math.min(7, count));
      return new Promise(function (resolve) {
        if (reduced) { if (onEach) onEach(1, 1); resolve(); return; }
        const a = fromEl.getBoundingClientRect();
        const b = pigWrap.getBoundingClientRect();
        const tx = b.left + b.width * .5;
        const ty = b.top + b.height * .35;
        let landed = 0;
        room(n);
        for (let i = 0; i < n; i += 1) {
          parts.push({
            kind: "coin", t: -i * 5.2, dur: 42,
            x0: a.left + a.width * (0.2 + Math.random() * 0.6), y0: a.top + a.height / 2,
            x1: tx + (Math.random() - .5) * 24, y1: ty,
            lift: 110 + Math.random() * 70,
            s0: .65, s1: .5, rot: 5 + Math.random() * 3,
            ease: function (k) { return k * k * (3 - 2 * k); },
            onLand: function () {
              landed += 1;
              play("coin", 0.95 + landed * 0.03);
              buzz(12);
              pigEat();
              if (onEach) onEach(landed, n);
              if (landed === n) resolve();
            },
          });
        }
        start();
      });
    }
    function confetti(x, y, n, colors) {
      if (reduced) return;
      n = Math.min(n, 110);
      room(n);
      const pal = colors || ["#ff8d64", "#ffc94d", "#9bc96b", "#7aa8ff", "#ff8fb8", "#fff"];
      for (let i = 0; i < n; i += 1) {
        const a = Math.random() * Math.PI * 2;
        const sp = 4 + Math.random() * 8;
        parts.push({
          kind: "confetti", t: 0,
          x: x, y: y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp - 6,
          w: 6 + Math.random() * 6, h: 4 + Math.random() * 5,
          r: Math.random() * 6, vr: (Math.random() - .5) * .4,
          c: pal[i % pal.length], life: 65 + Math.random() * 35,
        });
      }
      start();
    }
    function floatText(x, y, str, color) {
      if (reduced) return;
      room(1);
      parts.push({ kind: "text", t: 0, dur: 68, x: x, y: y, str: str, size: 42, c: color || "#ff9d00" });
      start();
    }
    function hearts(x, y) {
      if (reduced || !cool("hearts", 450)) return;
      room(3);
      ["💗", "💕", "💖"].forEach(function (h, i) {
        parts.push({ kind: "emoji", t: -i * 5, dur: 58, x: x, y: y, dx: (i - 1) * 46, str: h, size: 26 });
      });
      start();
    }
    return { flyCoins: flyCoins, confetti: confetti, floatText: floatText, hearts: hearts, clearAll: clearAll };
  })();

  function center(el) {
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }

  /* ---------- 數字滾動（節流：至少每 40ms 才改一次字） ---------- */
  let rollRaf = 0;
  function rollTo(target, ms) {
    cancelAnimationFrame(rollRaf);
    const from = shown;
    if (from === target) { balNum.textContent = String(target); return; }
    const t0 = performance.now();
    const dur = ms || Math.min(1300, 400 + Math.abs(target - from) * 10);
    let lastPaint = 0;
    function step(t) {
      const k = Math.min(1, (t - t0) / dur);
      const e = 1 - Math.pow(1 - k, 3);
      if (t - lastPaint >= 40 || k >= 1) {
        lastPaint = t;
        balNum.textContent = String(Math.round(from + (target - from) * e));
        if (k < 1 && target > from) play("tick", 1 + e * .3);
      }
      if (k < 1) rollRaf = requestAnimationFrame(step);
      else { shown = target; rollRaf = 0; }
    }
    rollRaf = requestAnimationFrame(step);
    balancePulse(target > from);
    shown = target;
  }

  /* ---------- 抽屜 ---------- */
  function openSheet(title, fill, onClose) {
    closeSheet(true);
    const mask = document.createElement("div");
    mask.className = "mask";
    mask.id = "sheet-mask";
    const sheet = document.createElement("div");
    sheet.className = "sheet";
    sheet.setAttribute("role", "dialog");
    sheet.innerHTML = '<div class="grip"></div><div class="sheet-head"><h2></h2><button type="button" class="x" aria-label="關閉">×</button></div><div class="sheet-body"></div>';
    sheet.querySelector("h2").textContent = title;
    mask.appendChild(sheet);
    document.body.appendChild(mask);
    document.body.classList.add("sheet-open");
    mask._onClose = onClose;
    sheet.querySelector(".x").addEventListener("click", function () { closeSheet(); });
    lastRun.open = performance.now();
    let down = false;
    mask.addEventListener("pointerdown", function (e) { down = e.target === mask; });
    mask.addEventListener("pointerup", function (e) { if (down && e.target === mask) closeSheet(); down = false; });
    // 往下滑關閉
    let y0 = null;
    sheet.addEventListener("touchstart", function (e) { if (sheet.scrollTop <= 0) y0 = e.touches[0].clientY; }, { passive: true });
    sheet.addEventListener("touchmove", function (e) {
      if (y0 == null) return;
      const dy = e.touches[0].clientY - y0;
      if (dy > 0) sheet.style.transform = "translateY(" + dy + "px)";
    }, { passive: true });
    sheet.addEventListener("touchend", function (e) {
      if (y0 == null) return;
      const dy = e.changedTouches[0].clientY - y0;
      y0 = null;
      sheet.style.transition = "transform .25s ease";
      if (dy > 110) closeSheet();
      else sheet.style.transform = "";
      setTimeout(function () { sheet.style.transition = ""; }, 260);
    });
    fill(sheet.querySelector(".sheet-body"), sheet);
    return sheet;
  }
  function setSheetTitle(t) {
    const h = document.querySelector("#sheet-mask h2");
    if (h) h.textContent = t;
  }
  function closeSheet(now) {
    const mask = $("sheet-mask");
    if (!mask) return;
    mask.id = "";
    document.body.classList.remove("sheet-open");
    const cb = mask._onClose;
    if (cb) cb();
    if (now) { mask.remove(); return; }
    mask.classList.add("closing");
    setTimeout(function () { mask.remove(); }, 220);
  }

  /* ---------- 數字鍵 ---------- */
  function numPad(host, opts) {
    const pad = document.createElement("div");
    pad.className = "pad";
    const keys = ["1", "2", "3", "4", "5", "6", "7", "8", "9", opts.left || "", "0", "del"];
    keys.forEach(function (k) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "key" + (k === "del" || k === "C" ? " fn" : "");
      if (!k) { b.style.visibility = "hidden"; pad.appendChild(b); return; }
      b.textContent = k === "del" ? "⌫" : k === "C" ? "重來" : k;
      if (k === "del") b.setAttribute("aria-label", "刪除");
      b.addEventListener("click", function () {
        buzz(6);
        if (k === "del") opts.onDel();
        else if (k === "C") opts.onClear();
        else opts.onDigit(k);
      });
      pad.appendChild(b);
    });
    host.appendChild(pad);
    return pad;
  }
  function pinPad(host, onFull) {
    const dots = document.createElement("div");
    dots.className = "pin-dots";
    for (let i = 0; i < 6; i += 1) dots.appendChild(document.createElement("i"));
    const hint = document.createElement("p");
    hint.className = "hint";
    host.appendChild(dots);
    host.appendChild(hint);
    let v = "";
    function paint() {
      Array.prototype.forEach.call(dots.children, function (d, i) { d.classList.toggle("on", i < v.length); });
    }
    function reset(msg) {
      v = "";
      paint();
      if (msg) {
        hint.textContent = msg;
        hint.classList.add("bad");
        dots.classList.remove("bad");
        animOnce(dots, [
          { transform: "translateX(0)" }, { transform: "translateX(-10px)" }, { transform: "translateX(9px)" },
          { transform: "translateX(-6px)" }, { transform: "translateX(0)" },
        ], { duration: 400, easing: "ease" });
        buzz([30, 40, 30]);
      }
    }
    numPad(host, {
      onDigit: function (d) {
        if (v.length >= 6) return;
        v += d;
        paint();
        hint.classList.remove("bad");
        hint.textContent = "";
        if (v.length === 6) setTimeout(function () { onFull(v, reset); }, 120);
      },
      onDel: function () { v = v.slice(0, -1); paint(); },
    });
    return { hint: hint };
  }

  /* ---------- 狀態 ---------- */
  function queue() {
    if (!snapshot) return [];
    const g = snapshot.pending_grants || [];
    return g.filter(function (x) { return x.is_bonus; })
      .concat(g.filter(function (x) { return !x.is_bonus; }))
      .concat(snapshot.claimable_periods || []);
  }
  function paintClaim() {
    const q = queue();
    const first = q[0];
    if (perk) perk.hidden = !first;
    if (!first) {
      claimBtn.hidden = true;
      waitCard.hidden = false;
      startClock();
      return;
    }
    stopClock();
    waitCard.hidden = true;
    claimBtn.hidden = false;
    const bonus = !!first.is_bonus;
    claimBtn.classList.toggle("bonus", bonus);
    claimText.textContent = bonus ? "開禮物" : "領錢";
    claimAmt.textContent = String(first.amount);
    if (perkAmt) perkAmt.textContent = String(first.amount);
    claimCount.hidden = q.length < 2;
    claimCount.textContent = String(q.length);
  }
  function startClock() {
    stopClock();
    if (!snapshot || !snapshot.next_allowance_at) { waitClock.textContent = "--:--:--"; return; }
    const serverNow = Date.parse(snapshot.now);
    const next = Date.parse(snapshot.next_allowance_at);
    const origin = Date.now();
    function tick() {
      let left = Math.max(0, next - (serverNow + Date.now() - origin));
      if (left <= 0) { stopClock(); load().then(function (s) { if (s) rollTo(s.total); }); return; }
      left = Math.floor(left / 1000);
      const h = Math.floor(left / 3600), m = Math.floor(left / 60) % 60, s = left % 60;
      waitClock.textContent = [h, m, s].map(function (n) { return String(n).padStart(2, "0"); }).join(":");
    }
    tick();
    clockTimer = setInterval(tick, 1000);
  }
  function stopClock() { if (clockTimer) clearInterval(clockTimer); clockTimer = 0; }

  async function load() {
    const x = await api("/api/state", { timeout: 15000 });
    if (!x.res || !x.res.ok || !x.j) return null;
    snapshot = x.j;
    $("who").textContent = snapshot.display_name || "";
    paintCover();
    paintClaim();
    return snapshot;
  }
  function paintCover() {
    const img = $("face");
    if (!snapshot || !snapshot.has_cover || !window.PiggyLocal || !window.PiggyLocal.portraitUrl) return;
    window.PiggyLocal.portraitUrl("cover", key).then(function (url) { if (url) img.src = url; }).catch(function () {});
  }

  /* ---------- 領錢 ---------- */
  async function claim() {
    if (claiming || busy) return;
    const next = queue()[0];
    if (!next) return;
    if (!cool("claim", 400)) return;
    claiming = true;
    claimBtn.disabled = true;
    document.body.classList.add("celebrating");
    buzz(15);
    const body = next.id ? { grant_id: next.id } : { period_key: next.period_key };
    const req = post("/api/claim", body);
    const flight = FX.flyCoins(claimBtn, Math.ceil(next.amount / 5));
    try {
      const [x] = await Promise.all([req, flight]);
      if (!x.res || !x.res.ok) {
        pigSad();
        toast("哎呀", msgOf(x, "等一下再試"));
        await load();
        rollTo(snapshot ? snapshot.total : shown);
        return;
      }
      await load();
      rollTo(snapshot.total);
      pigJiggle();
      const c = center(pigWrap);
      FX.confetti(c.x, c.y - 40, next.is_bonus ? 110 : 60);
      FX.floatText(c.x, c.y - 60, "+" + next.amount, next.is_bonus ? "#8b5cff" : "#ff9d00");
      say(SAY_HAPPY);
      if (next.is_bonus) toast("🎁 " + next.amount + " 元禮物", next.note || "特別獎金");
    } finally {
      claiming = false;
      claimBtn.disabled = false;
      document.body.classList.remove("celebrating");
      lastRun.claim = performance.now();
    }
  }

  /* ---------- 消費 ---------- */
  function openSpend() {
    if (!snapshot) return;
    let digits = "";
    let token = "";
    let settled = false;
    let poll = 0;
    let linkTimer = 0;
    const total = snapshot.total || 0;
    openSheet("花多少？", function (body) {
      const amt = document.createElement("p");
      amt.className = "amount";
      amt.innerHTML = '<span>0</span><small>元</small>';
      const hint = document.createElement("p");
      hint.className = "hint";
      hint.textContent = "小豬裡有 " + total + " 元";
      body.appendChild(amt);
      body.appendChild(hint);
      const go = document.createElement("button");
      go.type = "button";
      go.className = "go";
      go.textContent = "給爸媽掃";
      go.disabled = true;
      function paint() {
        const n = Number(digits) || 0;
        amt.firstChild.textContent = String(n);
        const over = n > total;
        if (over) {
          if (!amt.classList.contains("over")) buzz([20, 30, 20]);
          amt.classList.add("over");
        } else amt.classList.remove("over");
        hint.textContent = over ? "小豬裡只有 " + total + " 元喔" : "小豬裡有 " + total + " 元";
        hint.classList.toggle("bad", over);
        go.disabled = n < 1 || over;
      }
      numPad(body, {
        left: "C",
        onDigit: function (d) {
          if (digits.length >= 6) return;
          digits = (digits === "0" ? "" : digits) + d;
          paint();
        },
        onDel: function () { digits = digits.slice(0, -1); paint(); },
        onClear: function () { digits = ""; paint(); },
      });
      body.appendChild(go);
      go.addEventListener("click", async function () {
        if (go.disabled || busy) return;
        busy = true;
        go.disabled = true;
        go.textContent = "準備中…";
        const n = Number(digits);
        try {
          const x = await post("/api/exchange/reserve", { amount: n, child_note: "消費", pig_ids: snapshot.active_pig && snapshot.active_pig.id ? [snapshot.active_pig.id] : [] });
          if (!x.res || !x.res.ok || !x.j) {
            hint.textContent = msgOf(x, "還不能消費，等一下再試");
            hint.classList.add("bad");
            go.textContent = "給爸媽掃";
            go.disabled = false;
            return;
          }
          if (!$("sheet-mask")) {
            post("/api/exchange/cancel", { x: x.j.token });
            return;
          }
          token = x.j.token;
          showQr(body, x.j, n);
        } finally {
          busy = false;
        }
      });
    }, function () {
      if (poll) clearInterval(poll);
      if (linkTimer) clearInterval(linkTimer);
      poll = 0;
      linkTimer = 0;
      if (token && !settled) {
        const t = token;
        token = "";
        post("/api/exchange/cancel", { x: t }).then(function () { load(); });
      }
    });

    function showQr(body, res, n) {
      setSheetTitle("給爸媽掃");
      body.innerHTML = "";
      const box = document.createElement("div");
      box.className = "qr-box";
      const img = document.createElement("img");
      img.alt = "消費 QR";
      const link = res.qr_url || ("https://weslie4436.github.io/piggybank/exchange.html?v=10&x=" + encodeURIComponent(res.token));
      const qr = window.qrcode(0, "M");
      qr.addData(link);
      qr.make();
      img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(qr.createSvgTag(4, 0));
      box.appendChild(img);
      body.appendChild(box);
      const a = document.createElement("p");
      a.className = "qr-amt";
      a.textContent = n + " 元";
      body.appendChild(a);
      const w = document.createElement("p");
      w.className = "qr-wait";
      body.appendChild(w);
      // 爸媽的手機要透過網路找到這台；沒連上就先講清楚
      function paintLink() {
        const up = window.PiggyRemote
          ? navigator.onLine !== false
          : (!window.PiggyCloud || window.PiggyCloud.live() > 0);
        w.classList.toggle("off", !up);
        w.innerHTML = up
          ? '等爸媽按同意 <span class="dots3"><i></i><i></i><i></i></span>'
          : "連線中…請確認有網路";
      }
      paintLink();
      linkTimer = setInterval(paintLink, 1500);
      const note = document.createElement("p");
      note.className = "qr-note";
      note.textContent = "還沒扣錢，關掉就不算";
      body.appendChild(note);
      poll = setInterval(async function () {
        const x = await api("/api/exchange/status?id=" + encodeURIComponent(res.id), { timeout: 8000 });
        if (!x.j || !x.j.status) return;
        if (x.j.status === "completed") {
          clearInterval(poll); poll = 0; settled = true; token = "";
          closeSheet();
          await load();
          rollTo(snapshot.total);
          pigJiggle();
          FX.confetti(innerWidth / 2, innerHeight * .35, 90);
          play("coin");
          buzz([20, 40, 60]);
          toast("買到了！", "花了 " + n + " 元，還有 " + snapshot.total + " 元");
          say(null, "要好好珍惜喔");
        } else if (x.j.status === "cancelled" || x.j.status === "expired") {
          clearInterval(poll); poll = 0; settled = true; token = "";
          closeSheet();
          await load();
          toast(x.j.status === "expired" ? "等太久了" : "取消了", "錢還在小豬裡");
        }
      }, 1600);
    }
  }

  /* ---------- 紀錄 ---------- */
  async function openLedger() {
    openSheet("存錢日記", function (body) {
      body.innerHTML = '<p class="empty">讀取中…</p>';
      api("/api/ledger?limit=50", { timeout: 15000 }).then(function (x) {
        const rows = (x && x.j) || [];
        body.innerHTML = "";
        if (!rows.length) { body.innerHTML = '<p class="empty">還沒有紀錄</p>'; return; }
        const list = document.createElement("div");
        list.className = "rows";
        rows.forEach(function (r, i) {
          const out = r.amount < 0;
          const bonus = r.kind === "bonus_claim" || r.kind === "adventure_reward";
          const row = document.createElement("div");
          row.className = "row";
          row.style.animationDelay = Math.min(i, 12) * 35 + "ms";
          const ic = document.createElement("span");
          ic.className = "ic " + (out ? "out" : bonus ? "bonus" : "in");
          if (out || bonus) ic.textContent = out ? "🛍️" : "🎁";
          else ic.innerHTML = '<img src="./art/coin-gold.png?v=1" alt="" style="width:28px;height:28px"/>';
          const tx = document.createElement("div");
          tx.className = "tx";
          const b = document.createElement("b");
          b.textContent = r.note || (out ? "消費" : "零用錢");
          const s = document.createElement("small");
          const d = new Date(r.created_at);
          s.textContent = isNaN(d) ? "" : d.toLocaleString("zh-TW", { timeZone: "Asia/Taipei", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false }) + (typeof r.balance_after === "number" ? " · 剩 " + r.balance_after : "");
          tx.appendChild(b); tx.appendChild(s);
          const amt = document.createElement("span");
          amt.className = "amt " + (out ? "minus" : "plus");
          amt.textContent = (out ? "−" : "+") + Math.abs(r.amount);
          row.appendChild(ic); row.appendChild(tx); row.appendChild(amt);
          list.appendChild(row);
        });
        body.appendChild(list);
      });
    });
  }

  /* ---------- 家長 ---------- */
  function openParent() {
    if (parentPin) { parentMenu(); return; }
    openSheet("家長密碼", function (body) {
      const p = pinPad(body, async function (v, reset) {
        p.hint.textContent = "確認中…";
        const x = await post("/api/settings/read", { pin: v });
        if (!x.res || !x.res.ok) { reset(msgOf(x, "密碼不對")); return; }
        parentPin = v;
        parentRule = x.j && x.j.allowance_rule;
        parentMenu();
      });
    });
  }
  let parentRule = null;
  function parentMenu() {
    openSheet("家長", function (body) {
      const m = document.createElement("div");
      m.className = "menu";
      m.appendChild(item("🎁", "發額外獎金", "孩子打開時會有特別慶祝", openGrant));
      m.appendChild(item("💰", "每天零用錢", "目前每天 " + ((parentRule && parentRule.amount) || 30) + " 元", openAllowance));
      const state = window.PiggyLocal && window.PiggyLocal.cloud ? window.PiggyLocal.cloud() : "off";
      const note = document.createElement("div");
      note.className = "menu-note" + (state === "waiting" ? " wait" : "");
      note.textContent = window.PiggyRemote
        ? (state === "waiting"
          ? "☁️ 連不上雲端帳本：現在只能看，連上網路才能領錢和消費"
          : "☁️ 帳本存在雲端：換裝置用同一個連結就能看到同一本帳")
        : (state === "waiting"
          ? "☁️ 雲端備份：等網路中，連上會自動補存"
          : "☁️ 雲端備份：自動進行，換裝置用同一個連結就能拿回來");
      m.appendChild(note);
      body.appendChild(m);
    });
    function item(ic, t, s, fn) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "menu-item";
      b.innerHTML = '<span class="ic"></span><span><span class="t"></span><small></small></span>';
      b.querySelector(".ic").textContent = ic;
      b.querySelector(".t").textContent = t;
      b.querySelector("small").textContent = s;
      b.addEventListener("click", fn);
      return b;
    }
  }
  function amountForm(title, btnText, initial, withNote, submit) {
    openSheet(title, function (body) {
      let digits = initial ? String(initial) : "";
      const amt = document.createElement("p");
      amt.className = "amount";
      amt.innerHTML = '<span>0</span><small>元</small>';
      body.appendChild(amt);
      const chips = document.createElement("div");
      chips.className = "chips";
      [10, 30, 50, 100].forEach(function (v) {
        const c = document.createElement("button");
        c.type = "button";
        c.className = "chip";
        c.textContent = "+" + v;
        c.addEventListener("click", function () { digits = String((Number(digits) || 0) + v); paint(); buzz(6); });
        chips.appendChild(c);
      });
      body.appendChild(chips);
      let note = null;
      if (withNote) {
        const f = document.createElement("label");
        f.className = "field";
        f.innerHTML = "<span>為什麼得到獎金？</span>";
        note = document.createElement("input");
        note.maxLength = 80;
        note.placeholder = "例如：幫忙洗碗";
        f.appendChild(note);
        body.appendChild(f);
      }
      const hint = document.createElement("p");
      hint.className = "hint";
      body.appendChild(hint);
      const go = document.createElement("button");
      go.type = "button";
      go.className = "go mint";
      go.textContent = btnText;
      function paint() {
        amt.firstChild.textContent = String(Number(digits) || 0);
        go.disabled = !(Number(digits) >= 1);
      }
      numPad(body, {
        left: "C",
        onDigit: function (d) { if (digits.length < 6) { digits = (digits === "0" ? "" : digits) + d; paint(); } },
        onDel: function () { digits = digits.slice(0, -1); paint(); },
        onClear: function () { digits = ""; paint(); },
      });
      body.appendChild(go);
      paint();
      go.addEventListener("click", async function () {
        if (go.disabled || busy) return;
        busy = true;
        go.disabled = true;
        const label = go.textContent;
        go.textContent = "處理中…";
        try {
          const x = await submit(Number(digits), note ? note.value.trim() : "");
          if (!x.res || !x.res.ok) {
            if (x.j && x.j.error === "bad_pin") { parentPin = ""; openParent(); return; }
            hint.textContent = msgOf(x, "請再試一次");
            hint.classList.add("bad");
            return;
          }
          closeSheet();
          await load();
        } finally {
          busy = false;
          go.textContent = label;
          paint();
        }
      });
    });
  }
  function openGrant() {
    amountForm("發額外獎金", "送出獎金", "", true, async function (n, note) {
      const x = await post("/api/grant", { pin: parentPin, amount: n, note: note || "特別獎金", is_bonus: true });
      if (x.res && x.res.ok) setTimeout(function () { toast("獎金送出了", "等孩子來打開 🎁"); }, 250);
      return x;
    });
  }
  function openAllowance() {
    amountForm("每天零用錢", "儲存", (parentRule && parentRule.amount) || 30, false, async function (n) {
      const x = await post("/api/settings/allowance", { pin: parentPin, amount: n, period: "daily" }, "PUT");
      if (x.res && x.res.ok) {
        parentRule = Object.assign({}, parentRule || {}, { amount: n });
        setTimeout(function () { toast("改好了", "從今天起每天 " + n + " 元"); }, 250);
      }
      return x;
    });
  }

  /* ---------- 小豬互動 ---------- */
  let pokeAt = 0;
  pig.addEventListener("click", function () {
    if (claiming) return;
    if (queue()[0] && !$("sheet-mask")) { claim(); return; }
    if (!cool("poke", 350)) return;
    pigJiggle();
    buzz(10);
    play("tick");
    if (Date.now() - pokeAt > 1500) say(SAY_POKE);
    pokeAt = Date.now();
    const c = center(pigWrap);
    FX.hearts(c.x, c.y - 30);
  });
  function guardOpen(fn) {
    return function () {
      if ($("sheet-mask") || claiming || !cool("open", 500)) return;
      buzz(10);
      fn();
    };
  }
  claimBtn.addEventListener("click", function () { if (!$("sheet-mask")) claim(); });
  $("spend").addEventListener("click", guardOpen(openSpend));
  $("ledger-btn").addEventListener("click", guardOpen(openLedger));
  $("parent-btn").addEventListener("click", guardOpen(openParent));
  balanceEl.addEventListener("click", guardOpen(openSpend));

  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible" && key && !$("sheet-mask")) {
      load().then(function (s) { if (s) rollTo(s.total); });
    }
  });

  /* ---------- 雲端備份狀態 ---------- */
  function paintCloud() {
    if (!cloudDot || !window.PiggyLocal || !window.PiggyLocal.cloud) return;
    const state = window.PiggyLocal.cloud();
    cloudDot.dataset.state = state;
    cloudDot.setAttribute("aria-label", window.PiggyRemote
      ? (state === "waiting" ? "連不上雲端帳本" : "雲端帳本")
      : (state === "saved" ? "雲端備份完成" : state === "waiting" ? "等網路中，稍後自動備份" : "雲端備份"));
  }
  window.addEventListener("piggy:cloud", function (e) {
    paintCloud();
    // 另一台裝置動過帳本（或剛從雲端拿回來）：畫面跟著更新
    if (e.detail && e.detail.kind === "updated" && key && !$("sheet-mask") && !claiming) {
      load().then(function (s) { if (s) rollTo(s.total); });
    }
  });

  /* ---------- 開機 ---------- */
  async function boot() {
    const status = $("boot-text");
    if (window.FamiGate) { window.FamiGate.blockWebChrome(); window.FamiGate.bindKeyboard && window.FamiGate.bindKeyboard(); }
    key = window.PIGGY_VIEW_KEY || (window.FamiGate && window.FamiGate.currentKey()) || "";
    if (!key) { status.textContent = "請用邀請連結打開"; return; }
    try {
      let x = await window.FamiGate.api("/api/door", key, { timeout: 20000 });
      let stored = "";
      try { stored = localStorage.getItem("piggybank.viewKey") || ""; } catch (e) {}
      if (stored && stored !== key && window.FamiGate.KEY_RE.test(stored) && !(x.j && x.j.kind === "personal")) {
        const retry = await window.FamiGate.api("/api/door", stored, { timeout: 20000 });
        if (retry.j && retry.j.kind === "personal") { key = stored; x = retry; }
      }
      if (!x.res || !x.res.ok || !x.j) { status.textContent = msgOf(x, "連不上小豬銀行，等一下再試"); return; }
      if (x.j.kind === "invite") {
        location.replace("./hey.html?k=" + encodeURIComponent(key) + "#k=" + encodeURIComponent(key));
        return;
      }
      window.FamiGate.savePersonal(key);
      window.FamiGate.pinKey(key);
      const s = await load();
      if (!s) { status.textContent = "連不上小豬銀行，等一下再試"; return; }
      $("boot").hidden = true;
      $("app").hidden = false;
      shown = 0;
      rollTo(s.total, 900);
      paintCloud();
      const hour = Number(new Date().toLocaleString("en-US", { timeZone: "Asia/Taipei", hour: "numeric", hour12: false })) % 24;
      const hi = hour < 5 ? "還沒睡呀" : hour < 11 ? "早安" : hour < 18 ? "午安" : "晚安";
      setTimeout(function () { pigJiggle(); say(null, hi + "，" + (s.display_name || "") + "！"); }, 300);
    } catch (e) {
      status.textContent = "連不上小豬銀行，等一下再試";
    }
  }
  boot();
})();
