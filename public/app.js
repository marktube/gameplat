const $ = (s) => document.querySelector(s);
let ws = null;
let view = null;
let selected = null;
let mySeat = -1;
let roomCode = "";
let myName = "";

const SUIT_CLASS = { d: "td", b: "tb", z: "tz" };

function tileText(t) {
  const s = t[0], n = t.slice(1);
  if (s === "d") return n + "筒";
  if (s === "b") return n + "条";
  return { 1: "红中", 2: "发财", 3: "白板" }[n] || t;
}

// 竖排牌面：数字在上、花色在下；字牌单字大号
function tileInner(t) {
  const s = t[0], n = t.slice(1);
  if (s === "d") return `<span class="rank">${n}</span><span class="suit">筒</span>`;
  if (s === "b") return `<span class="rank">${n}</span><span class="suit">条</span>`;
  const zi = { 1: "中", 2: "发", 3: "白" }[n] || "?";
  return `<span class="rank zi">${zi}</span>`;
}

function makeTile(t, cls) {
  const b = document.createElement("button");
  b.className = "tile " + (SUIT_CLASS[t[0]] || "") + (cls ? " " + cls : "");
  b.innerHTML = tileInner(t);
  return b;
}

function connect(room, name) {
  roomCode = room;
  myName = name;
  const proto = location.protocol === "https:" ? "wss://" : "ws://";
  ws = new WebSocket(proto + location.host + "/api/ws?room=" + encodeURIComponent(room));
  ws.onopen = () => ws.send(JSON.stringify({ t: "join", name }));
  ws.onmessage = (e) => {
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    if (m.t === "err") { alert(m.msg); return; }
    if (m.t === "lobby") renderLobby(m);
    if (m.t === "state") { view = m.s; mySeat = m.s.yourSeat ?? -1; render(); }
  };
  ws.onclose = () => { setTimeout(() => connect(room, name), 1500); };
}

function send(o) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(o));
}

function enterBoard(room) {
  $("#login").classList.add("hidden");
  $("#board").classList.remove("hidden");
  $("#roomTag").textContent = "房间 " + room;
}

// ---------- 倒计时 ----------

function cdSpan(deadlineMs) {
  if (!deadlineMs) return "";
  const s = Math.max(0, Math.ceil((deadlineMs - Date.now()) / 1000));
  return `<span class="cd" data-deadline="${deadlineMs}">${s}s</span>`;
}

setInterval(() => {
  document.querySelectorAll("[data-deadline]").forEach((el) => {
    const dl = parseInt(el.dataset.deadline, 10);
    if (!dl) return;
    el.textContent = Math.max(0, Math.ceil((dl - Date.now()) / 1000)) + "s";
  });
}, 1000);

// ---------- 大厅 ----------

function renderLobby(m) {
  enterBoard(roomCode);
  $("#claimOverlay").classList.add("hidden");
  mySeat = m.yourSeat ?? -1;
  const el = $("#players");
  el.innerHTML = "";
  m.seats.forEach((n, i) => {
    const d = document.createElement("div");
    d.className = "player" + (i === 0 ? " dealer" : "");
    d.innerHTML = `<b>座位${i + 1}${i === 0 ? "（庄）" : ""}</b><span>${n || "空位"}</span>`;
    el.appendChild(d);
  });
  const count = m.seats.filter(Boolean).length;
  const btn = $("#startBtn");
  const hint = $("#lobbyHint");
  if (count < 3) {
    btn.classList.add("hidden");
    hint.textContent = `等待玩家加入（${count}/3）…`;
  } else if (mySeat === 0) {
    btn.classList.remove("hidden");
    btn.textContent = "开始牌局（庄家）";
    hint.textContent = "";
  } else {
    btn.classList.add("hidden");
    hint.textContent = `等待庄家 ${m.seats[0] || "座位1"} 开局…`;
  }
}

// ---------- 牌局 ----------

function render() {
  const v = view;
  // 牌局视图下不显示大厅开局按钮
  $("#startBtn").classList.add("hidden");
  $("#lobbyHint").textContent = "";
  const pl = $("#players");
  pl.innerHTML = "";
  v.players.forEach((p) => {
    const d = document.createElement("div");
    d.className = "player" + (p.seat === v.turn ? " turn" : "") + (p.seat === mySeat ? " me" : "");
    d.innerHTML = `<b>${p.name}</b><span>${p.points} 分</span>`;
    pl.appendChild(d);
  });
  $("#wallinfo").textContent = `余牌 ${v.wallRemaining} · 第 ${v.round + 1} 局`;

  const ml = $("#melds");
  ml.innerHTML = "";
  v.players.forEach((p) => {
    const mine = (v.meldsAll || []).filter((m) => m.seat === p.seat);
    if (!mine.length) return;
    const d = document.createElement("div");
    d.className = "meldrow";
    d.innerHTML = `<span class="pname">${p.name}：</span>` + mine.map((m) =>
      `<span class="meld ${m.type}">${m.tiles.map(tileText).join("")}</span>`).join(" ");
    ml.appendChild(d);
  });

  const dl = $("#discards");
  dl.innerHTML = "";
  v.discards.forEach((pile, i) => {
    const d = document.createElement("div");
    d.className = "discardrow";
    d.innerHTML = `<span class="pname">${v.players[i].name}：</span>` +
      (pile.length
        ? pile.map((t) => makeMini(t)).join("")
        : "<span class='dim'>（无）</span>");
    dl.appendChild(d);
  });

  renderHand(v);
  renderActions();
  $("#log").innerHTML = (v.log || []).slice(-12).map((l) => `<div>${l}</div>`).join("");
}

function makeMini(t) {
  return `<span class="tile mini ${SUIT_CLASS[t[0]] || ""}">${tileInner(t)}</span>`;
}

function renderHand(v) {
  const h = $("#hand");
  h.innerHTML = "";
  selected = null;
  const addHandTile = (t, cls) => {
    const b = makeTile(t, cls);
    b.onclick = () => {
      if (selected === t) {
        selected = null;
        send({ t: "act", type: "discard", tile: t });
      } else {
        selected = t;
        [...h.querySelectorAll(".tile")].forEach((c) => c.classList.remove("sel"));
        b.classList.add("sel");
      }
    };
    h.appendChild(b);
  };
  (v.hand || []).forEach((t) => addHandTile(t));
  // 刚摸的牌：与手牌间隔开，放在最右侧并高亮
  if (v.drawnTile) {
    const gap = document.createElement("span");
    gap.className = "drawn-gap";
    h.appendChild(gap);
    addHandTile(v.drawnTile, "drawn");
  }
}

function renderActions() {
  const a = $("#actions");
  a.innerHTML = "";
  const ov = $("#claimOverlay");

  if (!view || view.phase !== "playing") {
    ov.classList.add("hidden");
    if (view && view.lastWin) {
      const w = view.players[view.lastWin.seat];
      const byText = view.lastWin.by === "zimo" ? "自摸" : view.lastWin.by === "qianggang" ? "抢杠胡" : "点炮胡";
      a.innerHTML = `<span class="result">${w.name} ${byText} ${tileText(view.lastWin.tile)}（${view.lastWin.fans.join("、")}）</span>`;
    }
    if (view && mySeat >= 0) {
      // 只有下一局的庄家能开"再来一局"
      const nextDealer = ((view.round + 1) % 3 + 3) % 3;
      if (mySeat === nextDealer) {
        const b = document.createElement("button");
        b.className = "primary";
        b.textContent = "再来一局（庄家）";
        b.onclick = () => send({ t: "start" });
        a.appendChild(b);
      } else {
        const nm = view.players[nextDealer] ? view.players[nextDealer].name : `座位${nextDealer + 1}`;
        a.innerHTML += `<span class="dim">等待庄家 ${nm} 开局…</span>`;
      }
    }
    return;
  }

  // 碰/杠/胡 大按钮弹窗
  if (view.pending && view.pending.myOptions && view.pending.myOptions.length) {
    ov.classList.remove("hidden");
    $("#claimTitle").innerHTML = `有人打出 <span class="ptile">${tileText(view.pending.tile)}</span>`;
    const cc = $("#claimCount");
    cc.dataset.deadline = view.pending.deadlineMs;
    cc.textContent = view.pending.waitSec + "s";
    const cb = $("#claimBtns");
    cb.innerHTML = "";
    const addBig = (label, choice, cls) => {
      const b = document.createElement("button");
      b.className = cls || "";
      b.textContent = label;
      b.onclick = () => send({ t: "act", type: "claim", choice });
      cb.appendChild(b);
    };
    if (view.pending.myOptions.includes("hu")) addBig("胡！", "hu", "hu");
    if (view.pending.myOptions.includes("gang")) addBig("杠", "gang", "gang");
    if (view.pending.myOptions.includes("peng")) addBig("碰", "peng", "peng");
    addBig("过", null, "ghost");
    a.innerHTML = `<span class="dim">请选择是否响应</span>`;
    return;
  }
  ov.classList.add("hidden");

  if (view.turn === mySeat) {
    a.innerHTML = `<span class="dim">轮到你，点选一张牌再点一次打出 ${cdSpan(view.turnDeadline)}</span>` +
      (view.afterGang ? `<span class="dim">（杠后）</span>` : "");
    const so = view.selfOptions;
    if (so) {
      if (so.canHu) {
        const b = document.createElement("button");
        b.className = "primary";
        b.textContent = "自摸胡！";
        b.onclick = () => send({ t: "act", type: "hu" });
        a.appendChild(b);
      }
      (so.bugang || []).forEach((t) => {
        const b = document.createElement("button");
        b.textContent = `补杠 ${tileText(t)}`;
        b.onclick = () => send({ t: "act", type: "bugang", tile: t });
        a.appendChild(b);
      });
      (so.angang || []).forEach((t) => {
        const b = document.createElement("button");
        b.textContent = `暗杠 ${tileText(t)}`;
        b.onclick = () => send({ t: "act", type: "angang", tile: t });
        a.appendChild(b);
      });
    }
    if (view.ting && view.ting.length) {
      a.innerHTML += `<span class="dim ting">听：${view.ting.map(tileText).join(" ")}</span>`;
    }
    return;
  }

  if (view.pending) {
    a.innerHTML = `<span class="dim">等待其他人响应 ${cdSpan(view.pending.deadlineMs)}</span>`;
  } else {
    const name = view.players[view.turn] ? view.players[view.turn].name : "";
    a.innerHTML = `<span class="dim">等待 ${name} 出牌 ${cdSpan(view.turnDeadline)}</span>`;
  }
}

// ---------- 启动 ----------

$("#createBtn").onclick = async () => {
  const name = $("#name").value.trim() || "玩家";
  const r = await fetch("/api/newroom");
  const { code } = await r.json();
  history.replaceState(null, "", "?room=" + code);
  enterBoard(code);
  connect(code, name);
};

$("#joinBtn").onclick = () => {
  const code = ($("#room").value || "").toUpperCase().trim();
  if (!/^[A-Z0-9]{4}$/.test(code)) { alert("房间号是 4 位字母数字"); return; }
  const name = $("#name").value.trim() || "玩家";
  history.replaceState(null, "", "?room=" + code);
  enterBoard(code);
  connect(code, name);
};

$("#startBtn").onclick = () => send({ t: "start" });

const params = new URLSearchParams(location.search);
if (params.get("room")) {
  $("#room").value = params.get("room").toUpperCase();
}
