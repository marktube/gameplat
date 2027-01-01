// 掼蛋牌桌：真实房间 WS 状态驱动（协议与卡五星共用，见 src/room.ts）
// 牌编码：花色 S/H/C/D + 点数 2..10/J/Q/K/A；BJ=小王，RJ=大王；逢人配 = 红桃级牌。
// 动作：{t:"act", type:"play"|"pass"|"tribute"|"return"|"next", cards?, choice?}
// 牌型合法性以服务端引擎为准，前端只做粗判提示；逢人配不传 choice，引擎取最强解释。
"use strict";
const $ = (s) => document.querySelector(s);
function syncAppHeight() {
  const h = window.visualViewport ? window.visualViewport.height : window.innerHeight;
  if (h > 0) document.documentElement.style.setProperty("--app-h", h + "px");
}
syncAppHeight();
addEventListener("resize", () => { syncAppHeight(); renderHand(); });
addEventListener("orientationchange", () => setTimeout(syncAppHeight, 60));
if (window.visualViewport) visualViewport.addEventListener("resize", syncAppHeight);

const SEAT_NAMES = ["东方不败", "南宫问天", "西门吹雪", "北冥有鱼"];
const SEAT_AVATARS = ["/avatars/shorekeeper.webp", "/avatars/camellya.webp",
  "/avatars/yinlin.webp", "/avatars/tifa.webp"];
const SUITS = { S: "♠", H: "♥", C: "♣", D: "♦" };
const RANK_ORDER = ["2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K", "A"];
const RANK_LABEL = { 1: "上游", 2: "二游", 3: "三游", 4: "末游" };

const params = new URLSearchParams(location.search);
const roomCode = (params.get("room") || "").toUpperCase().trim();
if (!/^[3456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}([3456789ABCDEFGHJKMNPQRSTUVWXYZ]{2})?$/.test(roomCode)) {
  location.href = "/?game=guandan";
}

let ws = null;
let view = null;       // 引擎 view（state.s）
let lobby = null;      // lobby 消息
let roomInfo = null;   // room 附加信息（房主/AI/托管）
let mySeat = -1;
let selected = new Set(); // 选中手牌下标（对应 view.hand）
let lastHandKey = "";
let sortMode = "rank";    // rank=服务端牌力序 | suit=按花色
let reconnectTimer = null;
let reconnectDelay = 1500;
let pingTimer = null;
let stopReconnect = false;
let serverClockOffsetMs = 0;
let settleDismissedKey = "";
let toastTimer = null;

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}
function level() { return view ? view.level : "2"; }
function rankOf(code) { return code === "BJ" || code === "RJ" ? code : code.slice(1); }
function isWild(code) { return code === "H" + level(); }
function isLevel(code) { return rankOf(code) === level(); }
function strength(code) {
  if (code === "RJ") return 17;
  if (code === "BJ") return 16;
  const r = rankOf(code);
  return r === level() ? 15 : RANK_ORDER.indexOf(r) + 2;
}
function seatName(seat) {
  const p = view && view.players ? view.players[seat] : null;
  const n = (p && p.name) || (lobby && lobby.seats && lobby.seats[seat]) ||
    (roomInfo && roomInfo.seats && roomInfo.seats[seat]);
  return n || SEAT_NAMES[seat] || `座位${seat + 1}`;
}
function relLabel(seat) {
  if (seat === mySeat) return "我";
  if (seat === (mySeat + 2) % 4) return "对家";
  if (seat === (mySeat + 1) % 4) return "下家";
  return "上家";
}
function isAlly(seat) { return mySeat >= 0 && seat % 2 === mySeat % 2; }
function canIStart() {
  const r = roomInfo;
  if (!r || !r.canStart || mySeat < 0) return false;
  if (r.aiSeats && r.aiSeats[mySeat]) return false;
  return !!r.youAreHost || !r.hostOnline;
}
function canManageAi() {
  const r = roomInfo;
  if (!r || mySeat < 0) return false;
  if (r.aiSeats && r.aiSeats[mySeat]) return false;
  return !!r.youAreHost || !r.hostOnline;
}
function hostLabel() {
  const r = roomInfo || {};
  return r.hostSeat >= 0 ? seatName(r.hostSeat) : "房主";
}
function showToast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add("hidden"), 2600);
}
function setStatus(text) { $("#connStatus").textContent = text; }

// ---------- 连接（与卡五星同协议：join 带令牌+game，断线自动重连） ----------

function connect() {
  stopReconnect = false;
  clearTimeout(reconnectTimer);
  clearInterval(pingTimer);
  if (ws) { ws.onclose = null; try { ws.close(); } catch {} }
  const proto = location.protocol === "https:" ? "wss://" : "ws://";
  const token = sessionStorage.getItem(`gameplat:${roomCode}:token`) || "";
  setStatus("连接中…");
  ws = new WebSocket(proto + location.host + "/api/ws?room=" + encodeURIComponent(roomCode));
  ws.onopen = () => {
    reconnectDelay = 1500;
    setStatus("已连接");
    ws.send(JSON.stringify({ t: "join", token, game: "guandan" }));
    pingTimer = setInterval(() => send({ t: "ping" }), 25000);
  };
  ws.onmessage = (e) => {
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    if (m.t === "err") {
      if (m.fatal) stopReconnect = true;
      setStatus(m.msg);
      showToast(m.msg);
      return;
    }
    if (m.t === "joined") {
      mySeat = m.seat;
      if (m.token) sessionStorage.setItem(`gameplat:${roomCode}:token`, m.token);
      if (m.game && m.game !== "guandan") {
        // 房号其实是卡五星房：路由回大厅牌桌（令牌已存，凭令牌接回座位）
        stopReconnect = true;
        try { ws.close(); } catch {}
        location.href = "/?room=" + encodeURIComponent(roomCode) + "&join=1";
      }
      return;
    }
    if (m.t === "lobby") { lobby = m; view = null; roomInfo = m.room || null; mySeat = m.yourSeat ?? mySeat; render(); }
    if (m.t === "state") {
      if (m.s && m.s.serverNow) serverClockOffsetMs = m.s.serverNow - Date.now();
      view = m.s; lobby = null; roomInfo = m.room || null;
      mySeat = m.s.yourSeat ?? mySeat;
      render();
    }
  };
  ws.onclose = (ev) => {
    clearInterval(pingTimer);
    if (stopReconnect || ev.code === 4001 || ev.code === 4002) {
      if (ev.code === 4001) sessionStorage.removeItem(`gameplat:${roomCode}:token`);
      setStatus(ev.code === 4001 ? "座位已在其它设备接管" : "连接已关闭，刷新页面可重新加入");
      return;
    }
    setStatus("断线，正在重连…");
    reconnectTimer = setTimeout(connect, reconnectDelay);
    reconnectDelay = Math.min(15000, Math.round(reconnectDelay * 1.6));
  };
}
function send(o) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); }

// ---------- 倒计时（服务端 epoch，先用 serverNow 校准本机时钟） ----------

function cdSeconds(deadlineMs) {
  const serverNow = Date.now() + serverClockOffsetMs;
  return Math.min(20, Math.max(0, Math.ceil((deadlineMs - serverNow) / 1000)));
}
setInterval(() => {
  document.querySelectorAll("[data-deadline]").forEach((el) => {
    const dl = parseInt(el.dataset.deadline, 10);
    if (dl) el.textContent = cdSeconds(dl) + "s";
  });
}, 500);

// ---------- 牌面 ----------

function cardEl(code, cls) {
  const d = document.createElement("div");
  let c = "pcard " + (cls || "");
  if (code === "BJ" || code === "RJ") {
    d.className = c + " joker " + (code === "RJ" ? "big" : "small");
    d.innerHTML = `<div class="corner"><div class="rank">王</div><div class="suit">${code === "RJ" ? "★" : "☆"}</div></div><div class="center">${code === "RJ" ? "大王" : "小王"}</div>`;
    d.title = code === "RJ" ? "大王" : "小王";
    return d;
  }
  const suit = code[0], rank = rankOf(code);
  if (suit === "H") c += " red";
  if (suit === "D") c += " dia";
  if (isWild(code)) c += " wild";
  else if (isLevel(code)) c += " level";
  d.className = c;
  const badge = isWild(code) ? `<span class="wildbadge">配</span>`
    : isLevel(code) ? `<span class="lvbadge">级</span>` : "";
  const center = "JQK".includes(rank)
    ? `<div class="center"><div class="facebadge">${rank}</div></div>`
    : `<div class="center">${SUITS[suit]}</div>`;
  d.innerHTML = `<div class="corner"><div class="rank${rank === "10" ? " ten" : ""}">${rank}</div><div class="suit">${SUITS[suit]}</div></div>${badge}${center}`;
  d.title = code + (isWild(code) ? "（逢人配）" : isLevel(code) ? "（级牌）" : "");
  return d;
}

// ---------- 座位 / 出牌区 ----------

function pendingSeats() {
  // 进贡/还贡阶段待行动座位（高亮用）
  const out = new Set();
  if (view && view.tribute && (view.phase === "tribute" || view.phase === "return")) {
    for (const p of view.tribute.pairs) {
      if (view.phase === "tribute" && !p.tributeDone) out.add(p.from);
      if (view.phase === "return" && !p.returnDone && p.to !== null) out.add(p.to);
    }
  }
  return out;
}

function seatHtml(seat) {
  const r = roomInfo || {};
  const p = view && view.players ? view.players[seat] : null;
  const occupied = p ? !!p.name : !!(lobby && lobby.seats && lobby.seats[seat]);
  if (!occupied) {
    return `<img src="${SEAT_AVATARS[seat]}" alt="" class="dimimg"><div><div class="sname">${SEAT_NAMES[seat]}</div><div class="ssub">空位 · 等待加入</div></div>`;
  }
  const badges = [];
  if (seat === r.hostSeat && r.hostPresent) badges.push("房主");
  if (r.aiSeats && r.aiSeats[seat]) badges.push("AI");
  if (r.autoSeats && r.autoSeats[seat]) badges.push("托管");
  let sub = relLabel(seat);
  let backs = "";
  if (p) {
    if (p.rank) badges.push(RANK_LABEL[p.rank] || "");
    sub += ` · 余${p.handCount}张`;
    if (p.reported) sub += " · 报牌！";
    if (p.handCount > 0) {
      backs = `<div class="backstack">${[0, 1, 2].map((k) =>
        `<div class="pcard back bs${k}"></div>`).join("")}` +
        `<span class="cnt${p.reported ? " low" : ""}">${p.handCount}</span></div>`;
    }
  } else {
    sub += " · 已入座";
  }
  return `<img src="${SEAT_AVATARS[seat]}" alt=""><div><div class="sname">` +
    `<span class="teamdot ${isAlly(seat) ? "ally" : "foe"}"></span>${escapeHtml(seatName(seat))}` +
    (badges.length ? ` <span class="seatbadge">${badges.join(" · ")}</span>` : "") +
    `</div><div class="ssub${p && p.reported ? " reported" : ""}">${escapeHtml(sub)}</div></div>${backs}`;
}

function renderSeats() {
  const base = mySeat >= 0 ? mySeat : 0;
  const pos = { Top: (base + 2) % 4, Right: (base + 1) % 4, Left: (base + 3) % 4 };
  const pend = pendingSeats();
  for (const [k, seat] of Object.entries(pos)) {
    const el = $("#seat" + k);
    el.innerHTML = seatHtml(seat);
    const turn = view && ((view.phase === "playing" && view.turn === seat) || pend.has(seat));
    el.classList.toggle("turn", !!turn);
  }
}

function playSlot(el, entry, seat) {
  el.innerHTML = "";
  if (!entry) return;
  if (!entry.cards) {
    el.innerHTML = `<span class="passstamp">不出</span>`;
    return;
  }
  entry.cards.forEach((c) => el.appendChild(cardEl(c, "mini")));
  if (view.lastPlay && view.lastPlay.seat === seat && view.lastPlay.combo) {
    const t = document.createElement("span");
    t.className = "typetag";
    t.textContent = view.lastPlay.combo.label;
    el.appendChild(t);
  }
}

function renderPlays() {
  const base = mySeat >= 0 ? mySeat : 0;
  const pos = { Top: (base + 2) % 4, Right: (base + 1) % 4, Left: (base + 3) % 4, Bottom: base };
  const bySeat = {};
  if (view && Array.isArray(view.trick)) {
    for (const t of view.trick) bySeat[t.seat] = t;
  }
  for (const [k, seat] of Object.entries(pos)) playSlot($("#play" + k), bySeat[seat], seat);
  const badge = $("#centerBadge");
  if (!view) {
    badge.innerHTML = `掼蛋<br><span>等待开局</span>`;
  } else {
    const dealerSide = view.dealerTeam === (mySeat >= 0 ? mySeat % 2 : 0) ? "我方" : "对方";
    const anti = view.tribute && view.tribute.anti && view.phase === "playing" &&
      (!view.trick || view.trick.length === 0);
    badge.innerHTML = `打 ${escapeHtml(view.level)}<br><span>♥${escapeHtml(view.level)} 逢人配</span>` +
      `<div class="centersub">${dealerSide}庄家${anti ? " · 抗贡！" : ""}</div>`;
  }
}

// ---------- 进贡 / 还贡面板 ----------

function renderTribute() {
  const tc = $("#tributeCard");
  if (!view || (view.phase !== "tribute" && view.phase !== "return") || !view.tribute) {
    tc.classList.add("hidden");
    return;
  }
  const t = view.tribute;
  const mine = Array.isArray(view.eligibleCards) && view.eligibleCards.length > 0;
  const flows = t.pairs.map((p) => {
    const done = view.phase === "tribute" ? p.tributeDone : p.returnDone;
    const from = view.phase === "tribute" ? p.from : p.to;
    const to = view.phase === "tribute" ? p.to : p.from;
    const card = view.phase === "tribute" ? p.card : p.returned;
    return `<div class="flow">${escapeHtml(seatName(from))} ──▶ ${to === null ? "待分配" : escapeHtml(seatName(to))}` +
      `${card ? `（${escapeHtml(card)}）` : ""} ${done ? "✓" : "…"}</div>`;
  }).join("");
  const rule = view.phase === "tribute"
    ? (mine ? "选除逢人配外最大的一张进贡（高亮可选）" : "等待进贡…")
    : (mine ? "选一张不超过 10 的非级牌还贡（高亮可选）" : "等待还贡…");
  tc.innerHTML = `<h3>${view.phase === "tribute" ? "进贡" : "还贡"}阶段（${t.kind === "double" ? "双下双贡" : "单贡"}）</h3>` +
    flows + `<div class="rule">${rule}</div><div class="slot" id="tributeSlot"></div>`;
  tc.classList.remove("hidden");
  renderTributeSlot();
}
function renderTributeSlot() {
  const slot = $("#tributeSlot");
  if (!slot || !view) return;
  const sel = selectedCodes();
  slot.innerHTML = "";
  if (sel.length === 1) slot.appendChild(cardEl(sel[0], "mini"));
  else slot.innerHTML = `<div class="emptyslot">?</div>`;
}

// ---------- 手牌 ----------

function handItems() {
  const hand = view && Array.isArray(view.hand) ? view.hand : [];
  const items = hand.map((code, idx) => ({ idx, code }));
  if (sortMode === "suit") {
    const suitOrder = { S: 0, H: 1, C: 2, D: 3 };
    items.sort((a, b) =>
      (strength(b.code) > 15) - (strength(a.code) > 15) ||
      (suitOrder[a.code[0]] ?? 9) - (suitOrder[b.code[0]] ?? 9) ||
      strength(b.code) - strength(a.code));
  }
  return items;
}
function selectedCodes() {
  const hand = view && Array.isArray(view.hand) ? view.hand : [];
  return [...selected].sort((a, b) => a - b).map((i) => hand[i]).filter(Boolean);
}
function actionable() {
  // 当前能否选牌：出牌阶段（可预选）或进贡/还贡轮到我
  if (!view) return false;
  if (view.phase === "playing") return true;
  if (view.phase === "tribute" || view.phase === "return") {
    return Array.isArray(view.eligibleCards) && view.eligibleCards.length > 0;
  }
  return false;
}
function renderHand() {
  const wrap = $("#hand");
  if (!wrap) return;
  wrap.innerHTML = "";
  const items = handItems();
  const eligible = view && Array.isArray(view.eligibleCards) ? view.eligibleCards : [];
  const inTribute = view && (view.phase === "tribute" || view.phase === "return");
  const canPick = actionable();
  const mobile = matchMedia("(max-width: 1139px)").matches;
  const rows = mobile && items.length > 14
    ? [items.slice(0, Math.ceil(items.length / 2)), items.slice(Math.ceil(items.length / 2))]
    : [items];
  rows.forEach((row) => {
    const r = document.createElement("div");
    r.className = "handrow";
    row.forEach((card) => {
      const el = cardEl(card.code);
      el.dataset.idx = card.idx;
      if (selected.has(card.idx)) el.classList.add("sel");
      if (inTribute && eligible.length > 0) {
        if (eligible.includes(card.code)) el.classList.add("eligible");
        else el.classList.add("dim");
      } else if (!canPick) {
        el.classList.add("dim");
      }
      r.appendChild(el);
    });
    wrap.appendChild(r);
  });
}

// 前端粗判（标注以服务端为准）：只给个大概牌型名
function roughLabel(codes) {
  const n = codes.length;
  if (!n) return "";
  const ranks = codes.map(rankOf);
  const wilds = codes.filter(isWild).length;
  const same = ranks.every((r) => r === ranks[0]) || wilds > 0 &&
    ranks.filter((r) => r !== level()).every((r, _, a) => r === a[0]);
  let label;
  if (n === 1) label = "单张";
  else if (n === 2 && same) label = "对子";
  else if (n === 3 && same) label = "三同张";
  else if (n === 4 && codes.every((c) => c === "BJ" || c === "RJ")) label = "四大天王";
  else if (n >= 4 && same) label = n + "张炸弹";
  else if (n === 5) label = "顺子/三带二/同花顺";
  else if (n === 6) label = "三连对/钢板";
  else label = "已选" + n + "张";
  let note = "（粗判，以服务端为准）";
  if (view && view.lastPlay && view.phase === "playing" && view.myTurn &&
      n !== view.lastPlay.cards.length && !(n >= 4 && same)) {
    note = "（张数与上家不同，炸弹除外）";
  }
  if (wilds) note += " 逢人配由服务端取最强解释";
  return label + note;
}

// ---------- 操作区 ----------

function renderActions() {
  const pill = $("#hintPill");
  const playBtn = $("#playBtn");
  const passBtn = $("#passBtn");
  const hintBtn = $("#hintBtn");
  const cd = $("#cdBox");
  const sel = selectedCodes();
  cd.innerHTML = "";
  const deadline = view && view.turnDeadline ? view.turnDeadline : null;
  const cdHtml = deadline ? `<span data-deadline="${deadline}">${cdSeconds(deadline)}s</span>` : "";

  if (!view) {
    pill.textContent = "等待开局";
    pill.classList.remove("ok");
    playBtn.disabled = true; passBtn.disabled = true; hintBtn.disabled = true;
    passBtn.classList.remove("primary");
    return;
  }
  if (view.phase === "tribute" || view.phase === "return") {
    const mine = Array.isArray(view.eligibleCards) && view.eligibleCards.length > 0;
    playBtn.textContent = view.phase === "tribute" ? "确认进贡" : "确认还贡";
    playBtn.disabled = !(mine && sel.length === 1);
    passBtn.classList.add("hidden");
    passBtn.classList.remove("primary");
    hintBtn.classList.add("hidden");
    pill.textContent = mine
      ? (sel.length === 1 ? `已选 ${sel[0]}，点确认` : (view.phase === "tribute" ? "选一张最大牌进贡" : "选一张 ≤10 还贡"))
      : (view.phase === "tribute" ? "等待他人进贡…" : "等待他人还贡…");
    pill.classList.toggle("ok", mine && sel.length === 1);
    cd.innerHTML = cdHtml;
    return;
  }
  playBtn.textContent = "出牌";
  passBtn.classList.remove("hidden");
  hintBtn.classList.remove("hidden");
  if (view.phase === "over" || view.phase === "matchOver") {
    playBtn.disabled = true; passBtn.disabled = true; hintBtn.disabled = true;
    passBtn.classList.remove("primary");
    pill.textContent = view.phase === "over" ? "本副结束" : "整场结束";
    pill.classList.remove("ok");
    cd.innerHTML = view.phase === "over" ? cdHtml : "";
    return;
  }
  // playing
  const myTurn = !!view.myTurn;
  // 没有比上家大的牌（引擎 hint=null 且可过）：出牌明确禁用、不出高亮，
  // 避免选了牌出牌按钮亮起、点了才被服务端拒绝的误解（2027-01-01 实机反馈）
  const noBeat = myTurn && view.canPass && !view.hint;
  playBtn.disabled = !(myTurn && sel.length > 0) || noBeat;
  playBtn.title = noBeat ? "没有比上家大的牌，点「不出」过牌" : "";
  passBtn.disabled = !(myTurn && view.canPass);
  passBtn.classList.toggle("primary", noBeat);
  hintBtn.disabled = !myTurn;
  if (noBeat) {
    pill.textContent = sel.length > 0
      ? "压不过，所选出不了，点「不出」"
      : "压不过，点「不出」过牌";
    pill.classList.add("ok");
  } else if (sel.length > 0) {
    pill.textContent = roughLabel(sel);
    pill.classList.add("ok");
  } else if (myTurn) {
    pill.textContent = view.hint
      ? `轮到你 · 可出${view.hint.combo ? view.hint.combo.label : ""}`
      : (view.canPass ? "压不过上家，点「不出」过牌" : "轮到你领出");
    pill.classList.add("ok");
  } else {
    const me = view.players[mySeat];
    pill.textContent = me && me.rank
      ? `已出完（${RANK_LABEL[me.rank]}），等待本副结束`
      : `等待 ${seatName(view.turn)} 出牌…`;
    pill.classList.remove("ok");
  }
  cd.innerHTML = cdHtml;
}

// ---------- 大厅 / 结算 / 顶栏 ----------

function renderLobbyBar() {
  const bar = $("#lobbyBar");
  const r = roomInfo || {};
  if (view && view.phase !== "matchOver") { bar.classList.add("hidden"); return; }
  bar.classList.remove("hidden");
  const seats = (lobby && lobby.seats) || r.seats || [];
  const count = seats.filter(Boolean).length;
  const aiCount = (r.aiSeats || []).filter(Boolean).length;
  const empty = seats.filter((n) => !n).length;
  const hint = $("#lobbyHint");
  const startBtn = $("#startBtn");
  if (view && view.phase === "matchOver") {
    hint.textContent = "整场结束，可在结算框再来一场";
    startBtn.classList.add("hidden");
  } else if (count < 4) {
    hint.textContent = `房主：${hostLabel()}；等待玩家加入（${count}/4，四人齐开局，可加 AI 陪玩）…`;
    startBtn.classList.add("hidden");
  } else if (canIStart()) {
    hint.textContent = `房主：${hostLabel()}${r.youAreHost ? "（你）" : "（未在线，你可代开）"}；四人齐，${seatName(r.nextDealer)} 首副领出`;
    startBtn.classList.remove("hidden");
    startBtn.textContent = r.youAreHost ? "开始牌局（房主）" : "代开牌局";
  } else {
    hint.textContent = `房主：${hostLabel()}，等待房主开局…`;
    startBtn.classList.add("hidden");
  }
  const aiBtns = $("#aiBtns");
  aiBtns.innerHTML = "";
  if (canManageAi()) {
    if (empty > 0) {
      const b = document.createElement("button");
      b.textContent = "🤖 加入 AI";
      b.onclick = () => send({ t: "addai" });
      aiBtns.appendChild(b);
    }
    if (aiCount > 0) {
      const b = document.createElement("button");
      b.textContent = "移除 AI";
      b.onclick = () => send({ t: "removeai" });
      aiBtns.appendChild(b);
    }
  } else if (aiCount > 0) {
    aiBtns.innerHTML = `<span class="dim">🤖 AI 陪玩 ${aiCount} 位</span>`;
  }
}

function renderSettle() {
  const ov = $("#settleOverlay");
  if (!view || (view.phase !== "over" && view.phase !== "matchOver") || !view.lastResult) {
    ov.classList.add("hidden");
    return;
  }
  const res = view.lastResult;
  const key = view.phase + ":" + res.deal;
  if (settleDismissedKey === key) { ov.classList.add("hidden"); return; }
  const myTeam = mySeat >= 0 ? mySeat % 2 : 0;
  const winSide = res.winnerTeam === myTeam ? "我方" : "对方";
  const partnerRank = res.ranks[(res.finishOrder[0] + 2) % 4];
  const kindLabel = res.doubleDown ? "双下" : partnerRank === 3 ? "一三" : "一四";
  const levels = res.levelsAfter;
  const myLevel = levels[myTeam], foeLevel = levels[1 - myTeam];
  let title, axis, nextInfo;
  if (view.phase === "matchOver") {
    title = `🏆 ${winSide}打过 A，整场获胜！`;
    axis = `我方 ${myLevel} · 对方 ${foeLevel} · 共 ${view.history ? view.history.length : "?"} 副`;
    nextInfo = "再来一场将重置双方级数，从 2 打起";
  } else {
    title = `${winSide}${kindLabel}，升 ${res.upgrade} 级`;
    axis = `我方 ${myLevel} · 对方 ${foeLevel}（本副打 ${res.levelPlayed}${res.aFail ? "，打 A 未过留 A" : ""}）`;
    nextInfo = res.doubleDown
      ? "下副双贡：双下两人各进最大牌（握两大王可抗贡）"
      : "下副单贡：末游进贡上游最大牌，还贡 ≤10（握两大王可抗贡）";
  }
  const rows = res.finishOrder.map((seat) => {
    const p = view.players[seat];
    const revealed = p && p.revealedHand && p.revealedHand.length
      ? `<div class="revealedrow">${p.revealedHand.map((c) => cardEl(c, "mini").outerHTML).join("")}</div>`
      : "";
    return `<div class="rankrow"><span class="rankbadge">${RANK_LABEL[res.ranks[seat]]}</span>` +
      `<img src="${SEAT_AVATARS[seat]}" alt="">` +
      `<span class="rname"><span class="teamdot ${isAlly(seat) ? "ally" : "foe"}"></span>${escapeHtml(seatName(seat))}${seat === mySeat ? "（我）" : ""}</span>` +
      `<span class="rsub">${isAlly(seat) ? "我方" : "对方"}${p && p.handCount ? ` · 余${p.handCount}张` : ""}</span></div>` + revealed;
  }).join("");
  const canNext = canIStart() || (roomInfo && (roomInfo.youAreHost || !roomInfo.hostOnline));
  const deadline = view.turnDeadline;
  $("#settleBox").innerHTML =
    `<h2>${title}</h2><div class="axis">${axis}</div>` +
    `<div class="ranks">${rows}</div><p class="next">${nextInfo}</p>` +
    `<div class="settlebtns">` +
    (canNext
      ? `<button class="primary" id="nextBtn">${view.phase === "matchOver" ? "再来一场" : "下一副"}` +
        `${roomInfo && roomInfo.youAreHost ? "（房主）" : "（代开）"}</button>` +
        `${view.phase === "over" && deadline ? `<span class="dim"><span data-deadline="${deadline}">${cdSeconds(deadline)}s</span> 后自动开</span>` : ""}`
      : `<span class="dim">等待房主（${escapeHtml(hostLabel())}）${view.phase === "matchOver" ? "再来一场" : "开下一副"}` +
        `${view.phase === "over" && deadline ? `，<span data-deadline="${deadline}">${cdSeconds(deadline)}s</span> 后自动开` : ""}…</span>`) +
    `<button id="viewBtn">查看牌桌</button><a class="back" href="/" data-leave>退出房间</a></div>`;
  ov.classList.remove("hidden");
  const nb = $("#nextBtn");
  if (nb) nb.onclick = () => send({ t: "act", type: "next" });
  $("#viewBtn").onclick = () => { settleDismissedKey = key; ov.classList.add("hidden"); };
}

function render() {
  $("#roomTag").textContent = "房间 " + roomCode;
  // 手牌变化（出牌成功/进贡还贡交换）清选中；他人动作不影响我的选中
  const handKey = view && Array.isArray(view.hand) ? view.hand.join(",") + "|" + view.phase : "";
  if (handKey !== lastHandKey) {
    selected.clear();
    lastHandKey = handKey;
  }
  const pill = $("#levelPill");
  if (view) {
    const myTeam = mySeat >= 0 ? mySeat % 2 : 0;
    pill.textContent = `第${view.deal + 1}副 · 本副打 ${view.level} · 我方 ${view.levels[myTeam]} | 对方 ${view.levels[1 - myTeam]}`;
  } else {
    pill.textContent = "掼蛋 · 等待开局";
  }
  const autoOn = !!(roomInfo && roomInfo.autoSeats && mySeat >= 0 && roomInfo.autoSeats[mySeat]);
  const ab = $("#autoBtn");
  ab.textContent = autoOn ? "🤖 托管中（点取消）" : "🤖 托管";
  ab.classList.toggle("primary", autoOn);
  renderLobbyBar();
  renderSeats();
  renderPlays();
  renderTribute();
  renderHand();
  renderActions();
  renderSettle();
  const me = view && view.players ? view.players[mySeat] : null;
  $("#myBar").innerHTML = mySeat >= 0
    ? `<span class="teamdot ally"></span>${escapeHtml(seatName(mySeat))}（我）` +
      (me ? ` · 余 <b>${me.handCount}</b> 张${me.reported ? " · <b class='reported'>报牌！</b>" : ""}` +
        `${me.rank ? ` · ${RANK_LABEL[me.rank]}` : ""}` : " · 已入座")
    : "";
  $("#log").innerHTML = view && view.log
    ? view.log.slice(-12).map((l) => `<div>${escapeHtml(l)}</div>`).join("")
    : "";
}

// ---------- 选牌：点按 + 横向滑动多选（只切 .sel 不重建 DOM） ----------

let sweeping = null;
function cardAt(e) {
  const el = document.elementFromPoint(e.clientX, e.clientY);
  const card = el && el.closest ? el.closest(".hand .pcard") : null;
  return card && !card.classList.contains("dim") ? card : null;
}
$("#hand").addEventListener("pointerdown", (e) => {
  const el = cardAt(e);
  if (!el) return;
  const idx = Number(el.dataset.idx);
  sweeping = selected.has(idx) ? "off" : "on";
  applySelect(idx, sweeping);
  e.preventDefault();
});
$("#hand").addEventListener("pointermove", (e) => {
  if (!sweeping || !(e.buttons & 1)) return;
  if (view && (view.phase === "tribute" || view.phase === "return")) return;
  const el = cardAt(e);
  if (el) applySelect(Number(el.dataset.idx), sweeping);
});
const endSweep = () => { sweeping = null; };
addEventListener("pointerup", endSweep);
addEventListener("pointercancel", endSweep);
addEventListener("blur", endSweep);
function applySelect(idx, mode) {
  if (view && (view.phase === "tribute" || view.phase === "return")) {
    selected.clear();
    document.querySelectorAll(".hand .pcard.sel").forEach((el) => el.classList.remove("sel"));
  }
  if (mode === "on") selected.add(idx); else selected.delete(idx);
  const el = document.querySelector(`.hand .pcard[data-idx="${idx}"]`);
  if (el) el.classList.toggle("sel", selected.has(idx));
  renderActions();
  renderTributeSlot();
}

// ---------- 按钮 ----------

$("#sortBtn").addEventListener("click", () => {
  sortMode = sortMode === "rank" ? "suit" : "rank";
  $("#sortBtn").textContent = "理牌·" + (sortMode === "rank" ? "点数" : "花色");
  renderHand();
});
$("#hintBtn").addEventListener("click", () => {
  if (!view || !view.myTurn) return;
  selected.clear();
  if (view.hint && Array.isArray(view.hint.cards)) {
    const need = [...view.hint.cards];
    (view.hand || []).forEach((code, idx) => {
      const i = need.indexOf(code);
      if (i >= 0) { selected.add(idx); need.splice(i, 1); }
    });
  } else {
    showToast("压不过上家，建议不出");
  }
  renderHand();
  renderActions();
});
$("#passBtn").addEventListener("click", () => send({ t: "act", type: "pass" }));
// 退出房间回大厅（与卡五星一致）：大厅/结算释放座位与令牌；
// 对局中保留座位与令牌，凭房间号重新加入可接回。
document.addEventListener("click", (e) => {
  const a = e.target.closest ? e.target.closest("[data-leave]") : null;
  if (!a) return;
  e.preventDefault();
  const playing = view && ["playing", "tribute", "return"].includes(view.phase);
  if (playing && !confirm("牌局进行中，退出后座位保留，凭房间号重新加入可接回。确定退出？")) return;
  send({ t: "leave" });
  stopReconnect = true;
  if (!playing) sessionStorage.removeItem(`gameplat:${roomCode}:token`);
  if (ws) { ws.onclose = null; try { ws.close(); } catch {} }
  location.href = "/";
});
$("#playBtn").addEventListener("click", () => {
  if (!view) return;
  const cards = selectedCodes();
  if (!cards.length) return;
  if (view.phase === "tribute" || view.phase === "return") {
    send({ t: "act", type: view.phase, cards: [cards[0]] });
  } else if (view.phase === "playing") {
    // 选中恰为提示牌时透传引擎 choice（逢人配配点），自选则由引擎取最强解释
    const hint = view.hint;
    const sameAsHint = hint && Array.isArray(hint.cards) &&
      [...cards].sort().join() === [...hint.cards].sort().join();
    send({ t: "act", type: "play", cards, ...(sameAsHint && hint.choice ? { choice: hint.choice } : {}) });
  }
});
$("#startBtn").addEventListener("click", () => send({ t: "start" }));
$("#autoBtn").addEventListener("click", () => {
  const on = !!(roomInfo && roomInfo.autoSeats && mySeat >= 0 && roomInfo.autoSeats[mySeat]);
  send({ t: "auto", on: !on });
});

// ---------- debug 日志（默认隐藏，🐞 / D 键 / ?debug=1 打开，与卡五星共用开关） ----------
function setDebug(on) {
  document.body.classList.toggle("debug", on);
  try { localStorage.setItem("gameplat:debug", on ? "1" : "0"); } catch {}
}
(function initDebug() {
  const q = new URLSearchParams(location.search).get("debug");
  let on = false;
  try { on = localStorage.getItem("gameplat:debug") === "1"; } catch {}
  if (q === "1") on = true;
  if (q === "0") on = false;
  setDebug(on);
  const b = $("#debugBtn");
  if (b) b.onclick = () => setDebug(!document.body.classList.contains("debug"));
  document.addEventListener("keydown", (e) => {
    if ((e.key === "d" || e.key === "D") &&
        !/INPUT|TEXTAREA/.test(document.activeElement?.tagName || "")) {
      setDebug(!document.body.classList.contains("debug"));
    }
  });
})();

$("#roomTag").textContent = "房间 " + roomCode;
connect();
