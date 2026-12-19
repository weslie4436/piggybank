(function () {
  const statusEl = document.getElementById("status");
  const waitEl = document.getElementById("invite-wait");
  const safariNote = document.getElementById("invite-safari");
  const dotsEl = document.getElementById("gate-dots");
  const padEl = document.getElementById("gate-pad");
  const hey = document.getElementById("exHey");
  const actMask = document.getElementById("actMask");
  const actBody = document.getElementById("actBody");
  const actClose = document.getElementById("actClose");
  const approveBtn = document.getElementById("exApprove");
  const NEED = 6;
  let typed = "";
  let sealedPin = "";
  let busy = false;
  let exchange = null;
  let token = "";
  let draftNote = "";

  // 密碼要重打時一定要把格子清空、鍵盤解鎖，否則六格已滿會擋掉所有數字。
  function resetPin(message) {
    typed = "";
    sealedPin = "";
    sealPad(false);
    paintDots();
    if (message && dotsEl) {
      dotsEl.classList.add("is-bad");
      window.setTimeout(function () { dotsEl.classList.remove("is-bad"); }, 400);
    }
  }

  function paintDots() {
    if (!dotsEl) return;
    dotsEl.innerHTML = "";
    for (let i = 0; i < NEED; i += 1) {
      const span = document.createElement("span");
      if (i < typed.length) span.className = "is-on";
      dotsEl.appendChild(span);
    }
  }

  function startWait() {
    if (padEl) padEl.hidden = true;
    if (dotsEl) dotsEl.hidden = true;
    if (waitEl) waitEl.hidden = false;
  }

  function stopWait() {
    if (waitEl) waitEl.hidden = true;
    if (padEl) padEl.hidden = false;
    if (dotsEl) dotsEl.hidden = false;
  }

  function sealPad(on) {
    if (!padEl) return;
    padEl.classList.toggle("is-sealed", !!on);
  }

  function closeNote() {
    const noteEl = document.getElementById("parent-note");
    if (noteEl) draftNote = noteEl.value;
    if (actMask) actMask.hidden = true;
    resetPin(false);
  }

  function openNote() {
    if (!actBody) return;
    sealedPin = typed;
    sealPad(true);
    const head = document.getElementById("actTitle");
    if (head) head.textContent = "買了什麼？";
    actBody.innerHTML = "";
    const err = document.createElement("p");
    err.className = "err";
    err.id = "exErr";
    const row = document.createElement("div");
    row.className = "apple-row";
    const input = document.createElement("input");
    input.id = "parent-note";
    input.maxLength = 80;
    input.placeholder = "例如：文具、點心";
    input.setAttribute("aria-label", "說明");
    input.autocomplete = "off";
    input.value = draftNote;
    row.appendChild(input);
    actBody.appendChild(err);
    actBody.appendChild(row);
    if (actMask) actMask.hidden = false;
    window.setTimeout(function () { input.focus(); }, 50);
  }

  // 帳本在雲端：家長手機直接問雲端帳本，孩子的裝置不用停在 QR 畫面也能核准。
  // 還沒接上雲端帳本的舊設定，仍走原本的裝置對裝置通道。
  function tunnel(req, timeoutMs) {
    if (window.PiggyRemote) {
      const body = req.path === "approve"
        ? { x: token, pin: req.pin, parent_note: req.note }
        : { x: token };
      return window.PiggyRemote.call("/api/exchange/" + req.path, "", {
        method: "POST",
        body: body,
        timeout: timeoutMs,
      });
    }
    return window.PiggyCloud.call(token, req, timeoutMs).then(function (r) {
      return { res: { ok: r.status >= 200 && r.status < 300, status: r.status }, j: r.j };
    });
  }
  const REMOTE = !!window.PiggyRemote;

  async function resolve() {
    token = new URLSearchParams(location.search).get("x") || "";
    if (!token) {
      if (statusEl) statusEl.textContent = "找不到這筆兌換";
      if (padEl) padEl.classList.add("is-off");
      return;
    }
    let x = null;
    for (let i = 0; i < 4 && !x; i += 1) {
      try {
        x = await tunnel({ path: "resolve" }, 9000);
      } catch (err) {
        if (statusEl) statusEl.textContent = REMOTE ? "連線中…" : "連線中…請讓孩子的畫面停在 QR 碼";
      }
    }
    if (!x) {
      if (statusEl) statusEl.textContent = REMOTE ? "連不上小豬銀行" : "連不上孩子的裝置";
      if (hey) hey.textContent = "請重掃一次";
      if (padEl) padEl.classList.add("is-off");
      return;
    }
    if (!x.res.ok || !x.j) {
      if (statusEl) statusEl.textContent = (x.j && x.j.message) || "找不到這筆兌換";
      if (padEl) padEl.classList.add("is-off");
      return;
    }
    exchange = x.j;
    if (hey) hey.textContent = exchange.requested_amount + " 元";
    if (statusEl) statusEl.textContent = "父母核准";
  }

  async function approve() {
    if (busy) return;
    const noteEl = document.getElementById("parent-note");
    const err = document.getElementById("exErr");
    const note = ((noteEl && noteEl.value) || "").trim();
    if (!note) {
      if (err) err.textContent = "請寫一下買了什麼";
      return;
    }
    const pin = sealedPin || typed;
    if (pin.length !== NEED) {
      if (err) err.textContent = "請輸入六位數 PIN";
      return;
    }
    busy = true;
    if (actMask) actMask.hidden = true;
    startWait();
    try {
      const x = await tunnel({ path: "approve", pin: pin, note: note }, 20000);
      if (!x.res || !x.res.ok || !x.j) {
        stopWait();
        draftNote = note;
        const code = x.j && x.j.error;
        const message = (x.j && x.j.message) || "家長密碼錯誤";
        if (statusEl) statusEl.textContent = message;
        if (code === "bad_pin" || code === "pin_locked" || code === "validation_error") {
          resetPin(true);
          if (hey) hey.textContent = exchange ? exchange.requested_amount + " 元" : hey.textContent;
        } else {
          // 找不到、已取消、已過期：這筆不能再核准，鍵盤關掉免得一直試
          resetPin(true);
          if (padEl) padEl.classList.add("is-off");
        }
        busy = false;
        return;
      }
      sealedPin = "";
      sealPad(false);
      if (statusEl) statusEl.textContent = "已核准";
      if (hey) hey.textContent = "✅ 已同意";
      if (padEl) padEl.classList.add("is-off");
      if (waitEl) waitEl.hidden = true;
    } catch (e) {
      stopWait();
      resetPin(false);
      if (statusEl) statusEl.textContent = "網路不穩，請再輸入一次密碼";
      if (hey && exchange) hey.textContent = exchange.requested_amount + " 元";
    } finally {
      busy = false;
    }
  }

  if (window.FamiGate) {
    window.FamiGate.blockWebChrome();
    window.FamiGate.bindKeyboard();
  }
  if (window.FamiGate && window.FamiGate.needsSafari() && safariNote) safariNote.hidden = false;
  if (window.FamiGate && window.FamiGate.lockSheetPage && actMask) window.FamiGate.lockSheetPage(actMask);

  paintDots();
  if (padEl) {
    padEl.addEventListener("click", function (ev) {
      const btn = ev.target && ev.target.closest ? ev.target.closest(".gate-key") : null;
      if (!btn || busy) return;
      if (btn.getAttribute("data-del")) {
        sealedPin = "";
        sealPad(false);
        typed = typed.slice(0, -1);
        paintDots();
        return;
      }
      const num = btn.getAttribute("data-num");
      if (num == null) return;
      if (typed.length >= NEED) return;
      sealedPin = "";
      typed += num;
      paintDots();
      if (typed.length === NEED) openNote();
    });
  }
  if (actClose) actClose.addEventListener("click", closeNote);
  if (actMask) {
    let down = false;
    actMask.addEventListener("pointerdown", function (ev) { down = ev.target === actMask; });
    actMask.addEventListener("pointerup", function (ev) {
      if (down && ev.target === actMask) closeNote();
      down = false;
    });
  }
  if (approveBtn) approveBtn.addEventListener("click", approve);
  resolve();
})();
