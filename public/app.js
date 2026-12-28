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
    if (m.t === "state") { view = m.s; mySeat = m.s.yourSeat; render(); }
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

// ---------- 大厅 ----------

function renderLobby(m) {
  enterBoard(roomCode);
  const el = $("#players");
  el.innerHTML = "";
  m.seats.forEach((n, i) => {
    const d = document.createElement("div");
    d.className = "player";
    d.innerHTML = `<b>座位${i + 1}</b><span>${n || "空位"}</span>`;
    el.appendChild(d);
  });
  const count = m.seats.filter(Boolean).length;
  const btn = $("#startBtn");
  btn.classList.toggle("hidden", count < 3);
  btn.textContent = count < 3 ? `等待玩家（${count}/3）` : "开始牌局";
}

// ---------- 牌局 ----------

function render() {
  const v = view;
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
        ? pile.map((t) => `<span class="tile mini ${SUIT_CLASS[t[0]]}">${tileText(t)}</span>`).join("")
        : "<span class='dim'>（无）</span>");
    dl.appendChild(d);
  });

  const h = $("#hand");
  h.innerHTML = "";
  selected = null;
  (v.hand || []).forEach((t) => {
    const b = document.createElement("button");
    b.className = "tile " + SUIT_CLASS[t[0]];
    b.textContent = tileText(t);
    b.onclick = () => {
      if (selected === t) {
        selected = null;
        send({ t: "act", type: "discard", tile: t });
      } else {
        selected = t;
        [...h.children].forEach((c) => c.classList.remove("sel"));
        b.classList.add("sel");
      }
    };
    h.appendChild(b);
  });

  renderActions();
  $("#log").innerHTML = (v.log || []).slice(-12).map((l) => `<div>${l}</div>`).join("");
}

function renderActions() {
  const a = $("#actions");
  a.innerHTML = "";
  const add = (label, fn, cls) => {
    const b = document.createElement("button");
    b.className = "act " + (cls || "");
    b.textContent = label;
    b.onclick = fn;
    a.appendChild(b);
  };

  if (!view || view.phase !== "playing") {
    if (view && view.lastWin) {
      const w = view.players[view.lastWin.seat];
      const byText = view.lastWin.by === "zimo" ? "自摸" : view.lastWin.by === "qianggang" ? "抢杠胡" : "点炮胡";
      a.innerHTML = `<span class="result">${w.name} ${byText} ${tileText(view.lastWin.tile)}（${view.lastWin.fans.join("、")}）</span>`;
    }
    if (mySeat >= 0) add("再来一局", () => send({ t: "start" }), "primary");
    return;
  }

  if (view.pending && view.pending.myOptions && view.pending.myOptions.length) {
    a.innerHTML = `<span class="dim">响应 ${tileText(view.pending.tile)}（${view.pending.waitSec}s）：</span>`;
    if (view.pending.myOptions.includes("hu")) add("胡！", () => send({ t: "act", type: "claim", choice: "hu" }), "primary");
    if (view.pending.myOptions.includes("gang")) add("杠", () => send({ t: "act", type: "claim", choice: "gang" }));
    if (view.pending.myOptions.includes("peng")) add("碰", () => send({ t: "act", type: "claim", choice: "peng" }));
    add("过", () => send({ t: "act", type: "claim", choice: null }));
    return;
  }

  if (view.turn === mySeat) {
    a.innerHTML = `<span class="dim">轮到你，点选一张牌再点一次打出${view.afterGang ? "（杠后）" : ""}</span>`;
    const so = view.selfOptions;
    if (so) {
      if (so.canHu) add("自摸胡！", () => send({ t: "act", type: "hu" }), "primary");
      (so.bugang || []).forEach((t) => add(`补杠 ${tileText(t)}`, () => send({ t: "act", type: "bugang", tile: t })));
      (so.angang || []).forEach((t) => add(`暗杠 ${tileText(t)}`, () => send({ t: "act", type: "angang", tile: t })));
    }
    if (view.ting && view.ting.length) {
      a.innerHTML += `<span class="dim ting">听：${view.ting.map(tileText).join(" ")}</span>`;
    }
    return;
  }

  if (view.pending) {
    a.innerHTML = `<span class="dim">等待其他人响应…</span>`;
  } else {
    const name = view.players[view.turn] ? view.players[view.turn].name : "";
    a.innerHTML = `<span class="dim">等待 ${name} 出牌…</span>`;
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
