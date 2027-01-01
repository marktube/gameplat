const $ = (s) => document.querySelector(s);

// Safari 工具栏伸缩时 dvh 会跳动：用 visualViewport 实际可用高度驱动布局
function syncAppHeight() {
  const h = window.visualViewport ? window.visualViewport.height : window.innerHeight;
  if (h > 0) document.documentElement.style.setProperty("--app-h", h + "px");
}
syncAppHeight();
window.addEventListener("resize", syncAppHeight);
window.addEventListener("orientationchange", () => setTimeout(syncAppHeight, 60));
if (window.visualViewport) window.visualViewport.addEventListener("resize", syncAppHeight);
let ws = null;
let view = null;
let roomInfo = null;
let selectedEl = null;
let mySeat = -1;
let roomCode = "";
let reconnectTimer = null;
let reconnectDelay = 1500;
let pingTimer = null;
let stopReconnect = false;
let liangMode = false; // 明牌选牌模式
let selectedGame = "kawuxing"; // 大厅选中的游戏（建房/加入路由用）

const SUIT_CLASS = { d: "td", b: "tb", z: "tz" };

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

function tileText(t) {
  if (t === "back") return "牌背";
  const s = t[0], n = t.slice(1);
  if (s === "d") return n + "筒";
  if (s === "b") return n + "条";
  return { 1: "红中", 2: "发财", 3: "白板" }[n] || t;
}

// ---- 图案牌面（原创 SVG 绘制，参考日式麻将牌的筒/条纹样排布）----
// 筒子：同心圆 + 花瓣点；条子：竹节；一条：鸟；字牌：中/发/白板框
const INK = { blue: "#1d4f9c", green: "#1e7a3c", red: "#c0272d", black: "#23272e" };

function dotMotif(cx, cy, r, color) {
  let petals = "";
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    petals += `<circle cx="${(cx + Math.cos(a) * r * 0.62).toFixed(1)}" cy="${(cy + Math.sin(a) * r * 0.62).toFixed(1)}" r="${(r * 0.16).toFixed(1)}" fill="${color}"/>`;
  }
  return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${color}" stroke-width="${Math.max(1.4, r * 0.22)}"/>` +
    petals +
    `<circle cx="${cx}" cy="${cy}" r="${(r * 0.3).toFixed(1)}" fill="${color}"/>`;
}

function bambooMotif(cx, cy, h, color) {
  const w = h * 0.46;
  const seg = (y) =>
    `<rect x="${(cx - w / 2).toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${(h * 0.3).toFixed(1)}" rx="${(w * 0.45).toFixed(1)}" fill="${color}"/>` +
    `<rect x="${(cx - w * 0.16).toFixed(1)}" y="${(y + h * 0.05).toFixed(1)}" width="${(w * 0.32).toFixed(1)}" height="${(h * 0.2).toFixed(1)}" rx="${(w * 0.16).toFixed(1)}" fill="#f7f3e8" opacity="0.85"/>`;
  return seg(cy - h / 2) + seg(cy - h * 0.15) + seg(cy + h * 0.2) +
    `<rect x="${(cx - w * 0.62).toFixed(1)}" y="${(cy - h * 0.19).toFixed(1)}" width="${(w * 1.24).toFixed(1)}" height="${(h * 0.07).toFixed(1)}" rx="1" fill="${color}"/>` +
    `<rect x="${(cx - w * 0.62).toFixed(1)}" y="${(cy + h * 0.13).toFixed(1)}" width="${(w * 1.24).toFixed(1)}" height="${(h * 0.07).toFixed(1)}" rx="1" fill="${color}"/>`;
}

// 点位布局（60x84 画布）：[x, y, 颜色]
const DOT_LAYOUTS = {
  2: [[30, 24, "blue"], [30, 60, "green"]],
  3: [[18, 20, "blue"], [30, 42, "red"], [42, 64, "green"]],
  4: [[19, 24, "blue"], [41, 24, "green"], [19, 60, "green"], [41, 60, "blue"]],
  5: [[18, 22, "blue"], [42, 22, "green"], [30, 42, "red"], [18, 62, "green"], [42, 62, "blue"]],
  6: [[19, 20, "green"], [41, 20, "green"], [19, 42, "red"], [41, 42, "red"], [19, 64, "red"], [41, 64, "red"]],
  7: [[16, 16, "green"], [28, 22, "green"], [40, 28, "green"], [19, 52, "red"], [41, 52, "red"], [19, 70, "red"], [41, 70, "red"]],
  8: [[19, 16, "blue"], [41, 16, "blue"], [19, 36, "blue"], [41, 36, "blue"], [19, 56, "blue"], [41, 56, "blue"], [19, 74, "blue"], [41, 74, "blue"]],
  9: [[16, 20, "green"], [30, 20, "green"], [44, 20, "green"], [16, 42, "red"], [30, 42, "red"], [44, 42, "red"], [16, 64, "blue"], [30, 64, "blue"], [44, 64, "blue"]],
};
const BAMBOO_LAYOUTS = {
  2: [[30, 24, "blue"], [30, 60, "green"]],
  3: [[30, 20, "blue"], [19, 58, "green"], [41, 58, "green"]],
  4: [[19, 24, "blue"], [41, 24, "green"], [19, 60, "green"], [41, 60, "blue"]],
  5: [[18, 22, "blue"], [42, 22, "green"], [30, 42, "red"], [18, 62, "green"], [42, 62, "blue"]],
  6: [[19, 20, "green"], [41, 20, "green"], [19, 42, "green"], [41, 42, "green"], [19, 64, "green"], [41, 64, "green"]],
  7: [[30, 16, "red"], [17, 42, "green"], [30, 42, "green"], [43, 42, "green"], [17, 66, "green"], [30, 66, "green"], [43, 66, "green"]],
  8: [[19, 17, "blue"], [41, 17, "blue"], [19, 38, "blue"], [41, 38, "blue"], [19, 59, "blue"], [41, 59, "blue"], [19, 76, "blue"], [41, 76, "blue"]],
  9: [[16, 20, "green"], [30, 20, "green"], [44, 20, "green"], [16, 42, "red"], [30, 42, "red"], [44, 42, "red"], [16, 64, "blue"], [30, 64, "blue"], [44, 64, "blue"]],
};

function birdSvg() {
  // 一条：程式化小鸟（绿身、红冠、蓝尾）
  return `<g>
    <path d="M30 78 L14 52 L24 54 L18 38 L28 46 L30 34 L34 48 L44 40 L38 56 L48 54 L34 78 Z" fill="${INK.blue}"/>
    <ellipse cx="31" cy="42" rx="11" ry="15" fill="${INK.green}" transform="rotate(-12 31 42)"/>
    <path d="M24 34 Q38 30 40 46 Q30 52 23 44 Z" fill="#2e9e57"/>
    <circle cx="27" cy="24" r="8" fill="${INK.green}"/>
    <path d="M20 22 L9 26 L20 29 Z" fill="#e8a13a"/>
    <circle cx="25" cy="23" r="1.8" fill="#fff"/><circle cx="25" cy="23" r="0.9" fill="#111"/>
    <path d="M27 16 Q24 8 18 6 M29 16 Q29 7 24 3 M31 17 Q35 9 40 8" stroke="${INK.red}" stroke-width="2.2" fill="none" stroke-linecap="round"/>
    <circle cx="18" cy="6" r="2.4" fill="${INK.red}"/><circle cx="24" cy="3" r="2.4" fill="${INK.red}"/><circle cx="40" cy="8" r="2.4" fill="${INK.red}"/>
    <path d="M28 56 L26 66 M35 55 L36 66" stroke="#8a5a2b" stroke-width="2" stroke-linecap="round"/>
  </g>`;
}

function tileFaceSvg(t) {
  const s = t[0], n = Number(t.slice(1));
  let body = "";
  if (s === "d" && n === 1) {
    body = dotMotif(30, 42, 21, INK.black) + dotMotif(30, 42, 13.5, INK.red) +
      `<circle cx="30" cy="42" r="5" fill="${INK.green}"/>`;
  } else if (s === "d") {
    const r = n <= 4 ? 10.5 : n <= 6 ? 9.5 : 8;
    body = DOT_LAYOUTS[n].map(([x, y, c]) => dotMotif(x, y, r, INK[c])).join("");
  } else if (s === "b" && n === 1) {
    body = birdSvg();
  } else if (s === "b") {
    const h = n <= 5 ? 26 : n <= 7 ? 21 : 16;
    body = BAMBOO_LAYOUTS[n].map(([x, y, c]) => bambooMotif(x, y, h, INK[c])).join("");
  } else if (n === 1) {
    body = `<text x="30" y="60" text-anchor="middle" font-size="42" font-weight="700" fill="${INK.red}" font-family="'Noto Serif SC','Songti SC',serif">中</text>`;
  } else if (n === 2) {
    body = `<text x="30" y="60" text-anchor="middle" font-size="42" font-weight="700" fill="${INK.green}" font-family="'Noto Serif TC','Noto Serif SC','Songti TC',serif">發</text>`;
  } else {
    body = `<rect x="13" y="12" width="34" height="60" rx="4" fill="none" stroke="${INK.blue}" stroke-width="3.5"/>` +
      `<rect x="19" y="18" width="22" height="48" rx="3" fill="none" stroke="${INK.blue}" stroke-width="1.6"/>`;
  }
  return `<svg class="face" viewBox="0 0 60 84" aria-hidden="true">${body}</svg>`;
}

// 图案牌面；back 为牌背（他人暗杠，橙色背）
function tileInner(t) {
  if (t === "back") return `<span class="backface"></span>`;
  return tileFaceSvg(t);
}

function makeTile(t, cls) {
  const b = document.createElement("button");
  b.className = "tile " + (SUIT_CLASS[t[0]] || "") + (cls ? " " + cls : "");
  b.innerHTML = tileInner(t);
  b.title = tileText(t);
  return b;
}

function makeMini(t) {
  const cls = t === "back" ? "back" : SUIT_CLASS[t[0]] || "";
  return `<span class="tile mini ${cls}" title="${escapeHtml(tileText(t))}">${tileInner(t)}</span>`;
}

function meldLabel(m) {
  if (m.type === "peng") return "碰";
  return { ming: "明杠", an: "暗杠", bu: "补杠" }[m.kind] || "杠";
}

// 碰/杠牌组：标签 + 一组小牌面（不再是文字连写）
function meldGroup(m) {
  const tiles = (m.tiles || []).map(makeMini).join("");
  return `<span class="meldgroup ${escapeHtml(m.type)} ${escapeHtml(m.kind || "")}">` +
    `<span class="meldlabel">${meldLabel(m)}</span>${tiles}</span>`;
}

function setStatus(text) {
  const el = $("#connStatus");
  if (el) el.textContent = text;
}

function connect(room) {
  roomCode = room;
  stopReconnect = false;
  clearTimeout(reconnectTimer);
  clearInterval(pingTimer);
  if (ws) {
    ws.onclose = null;
    try { ws.close(); } catch {}
  }
  const proto = location.protocol === "https:" ? "wss://" : "ws://";
  const token = sessionStorage.getItem(`gameplat:${room}:token`) || "";
  setStatus("连接中…");
  ws = new WebSocket(proto + location.host + "/api/ws?room=" + encodeURIComponent(room));
  ws.onopen = () => {
    reconnectDelay = 1500;
    setStatus("已连接");
    ws.send(JSON.stringify({ t: "join", token, game: selectedGame }));
    pingTimer = setInterval(() => send({ t: "ping" }), 25000);
  };
  ws.onmessage = (e) => {
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    if (m.t === "err") {
      if (m.fatal) stopReconnect = true;
      setStatus(m.msg);
      alert(m.msg);
      return;
    }
    if (m.t === "joined") {
      mySeat = m.seat;
      if (m.token && room === roomCode) sessionStorage.setItem(`gameplat:${room}:token`, m.token);
      if (m.game && m.game !== "kawuxing") {
        stopReconnect = true;
        try { ws.close(); } catch {}
        location.href = "/guandan/?room=" + encodeURIComponent(room);
      }
      return;
    }
    if (m.t === "lobby") { roomInfo = m.room || null; renderLobby(m); }
    if (m.t === "state") {
      if (m.s && m.s.serverNow) serverClockOffsetMs = m.s.serverNow - Date.now();
      voiceOnState(m.s);
      view = m.s;
      roomInfo = m.room || null;
      mySeat = m.s.yourSeat ?? mySeat;
      render();
    }
  };
  ws.onclose = (ev) => {
    clearInterval(pingTimer);
    if (stopReconnect || ev.code === 4001 || ev.code === 4002) {
      if (ev.code === 4001) sessionStorage.removeItem(`gameplat:${room}:token`);
      setStatus(ev.code === 4001 ? "座位已在其它设备接管" : "连接已关闭，刷新页面可重新加入");
      return;
    }
    setStatus("断线，正在重连…");
    reconnectTimer = setTimeout(() => connect(room), reconnectDelay);
    reconnectDelay = Math.min(15000, Math.round(reconnectDelay * 1.6));
  };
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
// 每步行动统一 20 秒。deadline 是服务端 epoch，必须先用 serverNow 校准
// 本机时钟偏差再相减，否则桌面时钟慢几十秒时倒计时会从 59s 之类开始。

let serverClockOffsetMs = 0;

function cdSeconds(deadlineMs) {
  const serverNow = Date.now() + serverClockOffsetMs;
  return Math.min(20, Math.max(0, Math.ceil((deadlineMs - serverNow) / 1000)));
}

function cdSpan(deadlineMs) {
  if (!deadlineMs) return "";
  return `<span class="cd" data-deadline="${deadlineMs}">${cdSeconds(deadlineMs)}s</span>`;
}

setInterval(() => {
  document.querySelectorAll("[data-deadline]").forEach((el) => {
    const dl = parseInt(el.dataset.deadline, 10);
    if (!dl) return;
    el.textContent = cdSeconds(dl) + "s";
  });
}, 1000);

// ---------- 开局权限：房主开局（庄家只决定先手/轮空），房主离线可代开 ----------

function canIStart() {
  const r = roomInfo;
  if (!r || !r.canStart || mySeat < 0) return false;
  if (r.aiSeats && r.aiSeats[mySeat]) return false;
  return !!r.youAreHost || !r.hostOnline;
}

// 加入/移除 AI 限房主操作（房主离线时任一真人可代管，与服务端一致）
function canManageAi() {
  const r = roomInfo;
  if (!r || mySeat < 0) return false;
  if (r.aiSeats && r.aiSeats[mySeat]) return false;
  return !!r.youAreHost || !r.hostOnline;
}

function hostLabel() {
  const r = roomInfo || {};
  return r.hostSeat >= 0 ? seatName(r.seats, r.hostSeat) : "房主";
}

function renderAiBtns() {
  const el = $("#aiBtns");
  if (!el) return;
  el.innerHTML = "";
  const r = roomInfo || {};
  const seats = r.seats || [];
  const aiCount = (r.aiSeats || []).filter(Boolean).length;
  const empty = seats.filter((n) => !n).length;
  if (!canManageAi()) {
    if (aiCount > 0) el.innerHTML = `<span class="dim">🤖 AI 陪玩 ${aiCount} 位（拿什么打什么，能和自动和）</span>`;
    return;
  }
  if (empty > 0) {
    const b = document.createElement("button");
    b.textContent = "🤖 加入 AI 陪玩";
    b.onclick = () => send({ t: "addai" });
    el.appendChild(b);
  }
  if (aiCount > 0) {
    const b = document.createElement("button");
    b.textContent = "移除 AI";
    b.onclick = () => send({ t: "removeai" });
    el.appendChild(b);
  }
  const tip = document.createElement("span");
  tip.className = "dim";
  tip.textContent = "AI：拿什么打什么，能和自动和（房主操作）";
  el.appendChild(tip);
}

// 房主本人开局 vs 房主离线时代开
function startBtnText(base) {
  const r = roomInfo || {};
  return r.youAreHost ? `${base}（房主）` : "代开牌局";
}

// 四座固定名（东南西北），与服务端 SEAT_NAMES 一致
const SEAT_NAMES = ["东方不败", "南宫问天", "西门吹雪", "北冥有鱼"];
function seatName(seats, i) {
  return (seats && seats[i]) || SEAT_NAMES[i] || `座位${i + 1}`;
}

// ---------- 大厅 ----------

function renderLobby(m) {
  enterBoard(roomCode);
  updateAutoBtn();
  $("#claimOverlay").classList.add("hidden");
  mySeat = m.yourSeat ?? mySeat;
  const r = roomInfo || {};
  const el = $("#players");
  el.innerHTML = "";
  m.seats.forEach((n, i) => {
    const d = document.createElement("div");
    const badges = [];
    if (i === r.hostSeat && r.hostPresent) badges.push("房主");
    if (r.aiSeats && r.aiSeats[i]) badges.push("AI");
    if (i === r.nextDealer) badges.push("庄");
    if (i === r.nextSittingOut) badges.push("轮空");
    if (i === mySeat) badges.push("我");
    d.className = "player" + (i === r.nextDealer ? " dealer" : "") +
      (i === r.nextSittingOut ? " sitting" : "") + (i === mySeat ? " me" : "");
    d.innerHTML = `<b>${escapeHtml(n || "空位")}</b>` +
      `<span>${badges.join(" · ") || `座位${i + 1}`}</span>` +
      `<span>${(m.points && m.points[i]) || 0} 分</span>`;
    el.appendChild(d);
  });
  renderAiBtns();
  const stg = $("#stage");
  if (stg) stg.innerHTML = `<div class="stage-lobby">🀄 等待开局<br><span>四人房间 · 三人上场 · 赢者轮空</span></div>`;
  const hd = $("#hand"); if (hd) hd.innerHTML = "";
  const ac = $("#actions"); if (ac) ac.innerHTML = "";
  const count = m.seats.filter(Boolean).length;
  const btn = $("#startBtn");
  const hint = $("#lobbyHint");
  if (count < 3) {
    btn.classList.add("hidden");
    hint.textContent = `房主：${hostLabel()}；等待玩家加入（${count}/4，四人房间，三人即可开局）…`;
  } else if (canIStart()) {
    btn.classList.remove("hidden");
    btn.textContent = startBtnText("开始牌局");
    hint.textContent = `房主：${hostLabel()}${r.youAreHost ? "（你）" : r.hostOnline ? "" : "（未在线，你可代开）"}；下一局庄家：${seatName(m.seats, r.nextDealer)}；` +
      (count === 4
        ? `四人齐，三人上场，${seatName(m.seats, r.nextSittingOut)} 本局轮空`
        : "三人齐，可开局；再来一位则四人轮空");
  } else {
    btn.classList.add("hidden");
    hint.textContent = `房主：${hostLabel()}，等待房主开局…（下一局庄家：${seatName(m.seats, r.nextDealer)}${mySeat === r.nextSittingOut ? "，你本局轮空" : ""}）`;
  }
}

// ---------- 牌局 ----------


// ---------- 雀魂式牌桌（相对座位：我=下，下家=右，轮空/对家=上，上家=左） ----------

function seatPositions(v) {
  const pos = { bottom: mySeat, right: -1, top: -1, left: -1 };
  const base = mySeat >= 0 ? mySeat : 0;
  const active = (v.active || []).filter((i) => v.players[i]);
  if (active.includes(mySeat)) {
    const i = active.indexOf(mySeat);
    pos.right = active[(i + 1) % active.length];
    pos.left = active[(i + active.length - 1) % active.length];
    // 上方：轮空者；三人局无轮空则为空位（-1）
    pos.top = v.players.findIndex((p) => p.sittingOut);
  } else {
    // 我轮空/观战：三名上场者按座位顺序从我下家起排右/上/左
    const order = [...active].sort((a, b) =>
      ((a - base + 4) % 4) - ((b - base + 4) % 4));
    [pos.right, pos.top, pos.left] = [order[0] ?? -1, order[1] ?? -1, order[2] ?? -1];
  }
  return pos;
}

// 四家头像图按座位固定分配（角色名不显示）
const SEAT_AVATARS = [
  "/avatars/shorekeeper.webp",
  "/avatars/camellya.webp",
  "/avatars/yinlin.webp",
  "/avatars/tifa.webp",
];

function seatCard(v, seat, posName) {
  const p = seat >= 0 ? v.players[seat] : null;
  if (!p || !p.name) {
    return `<div class="seatcard pos-${posName} empty"><div class="avatar">空</div>` +
      `<div class="seatmeta"><b>空位</b><span>轮空位</span></div></div>`;
  }
  const badges = [];
  if (roomInfo && seat === roomInfo.hostSeat && roomInfo.hostPresent) badges.push("房主");
  if (roomInfo && roomInfo.aiSeats && roomInfo.aiSeats[seat]) badges.push("AI");
  if (seat === v.dealer) badges.push("庄");
  if (p.liang) badges.push("明");
  if (roomInfo && roomInfo.autoSeats && roomInfo.autoSeats[seat]) badges.push("托管");
  if (p.sittingOut) badges.push("轮空");
  if (seat === mySeat) badges.push("我");
  const turn = v.phase === "playing" && seat === v.turn;
  const winner = v.phase === "over" && (v.lastWins || []).some((w) => w.seat === seat);
  const av = SEAT_AVATARS[seat] || SEAT_AVATARS[0];
  return `<div class="seatcard pos-${posName}${turn ? " turn" : ""}${winner ? " winner" : ""}${p.sittingOut ? " sitting" : ""}">` +
    `<img class="avatar" src="${av}" alt="">` +
    `<div class="seatmeta"><b>${escapeHtml(p.name)}</b>` +
    `<span>${p.points} 分${badges.length ? " · " + badges.join(" · ") : ""}` +
    `${p.active && v.phase === "playing" && seat !== mySeat ? ` · ${p.handCount} 张` : ""}</span></div></div>`;
}

function backsHtml(v, seat, posName) {
  const p = seat >= 0 ? v.players[seat] : null;
  if (!p || !p.active || seat === mySeat) return "";
  // 结算亮牌：牌背位置换成平铺手牌（左右竖列、上下横排），赢家高亮
  if (v.phase === "over" && p.revealedHand && p.revealedHand.length) {
    const winner = (v.lastWins || []).some((w) => w.seat === seat);
    return `<div class="finalhand pos-${posName}${winner ? " winner" : ""}" title="${escapeHtml(p.name || "")} 手牌">` +
      p.revealedHand.map(makeMini).join("") + `</div>`;
  }
  if (v.phase !== "playing") return "";
  const n = Math.min(p.handCount || 0, 14);
  return `<div class="backs pos-${posName}" title="${escapeHtml(p.name || "")} 手牌 ${p.handCount} 张">` +
    `<span class="tile mini back"></span>`.repeat(n) + `</div>`;
}

function meldCorner(v, seat, posName) {
  const p = seat >= 0 ? v.players[seat] : null;
  if (!p) return "";
  const mine = (v.meldsAll || []).filter((m) => m.seat === seat);
  let revealed = "";
  if (p.liang && v.phase === "playing") {
    revealed = `<div class="revealed"><span class="meldlabel">明牌</span>` +
      (p.revealedHand || []).map(makeMini).join("") +
      (p.revealedTing && p.revealedTing.length
        ? `<span class="dim ting">听 ${p.revealedTing.map(makeMini).join("")}</span>` : "") +
      `</div>`;
  }
  if (!mine.length && !revealed) return "";
  return `<div class="meldcorner pos-${posName}">` +
    `<span class="pname">${escapeHtml(p.name || "")}</span>` +
    mine.map(meldGroup).join("") + revealed + `</div>`;
}

function discardZone(v, seat, posName) {
  const p = seat >= 0 ? v.players[seat] : null;
  const pile = seat >= 0 ? (v.discards[seat] || []) : [];
  const last = v.lastDiscard && v.lastDiscard.seat === seat && pile[pile.length - 1] === v.lastDiscard.tile ? pile.length - 1 : -1;
  const tiles = pile.map((t, i) =>
    i === last
      ? makeMini(t).replace('class="tile mini', 'class="tile mini lastdiscard')
      : makeMini(t)).join("");
  return `<div class="discardzone pos-${posName}">` +
    `<span class="pname">${escapeHtml(p && p.name ? p.name : "空位")}</span>` +
    `<div class="pile">${tiles}</div></div>`;
}

function renderStage(v) {
  const st = $("#stage");
  if (!st) return;
  const pos = seatPositions(v);
  const turnPos = Object.keys(pos).find((k) => pos[k] === v.turn && v.phase === "playing") || "";
  const sides = ["bottom", "right", "top", "left"];
  // 按方位分组：桌面 .zone{display:contents} 保持原绝对定位；手机端 grid 分区防重叠
  const zone = (s) =>
    `<div class="zone zone-${s}">` +
    seatCard(v, pos[s], s) + backsHtml(v, pos[s], s) + meldCorner(v, pos[s], s) +
    `</div>`;
  st.innerHTML =
    zone("top") + zone("left") +
    `<div class="river">` +
      sides.map((s) => discardZone(v, pos[s], s)).join("") +
      `<div class="centerpanel">` +
        sides.map((s) => `<span class="turnedge edge-${s}${s === turnPos ? " on" : ""}"></span>`).join("") +
        `<div class="cp-round">第 ${v.round + 1} 局</div>` +
        `<div class="cp-wall">${v.wallRemaining}</div>` +
        `<div class="cp-sub">余牌</div>` +
      `</div>` +
    `</div>` +
    zone("right") + zone("bottom");
}

function render() {
  updateAutoBtn();
  const v = view;
  if (v.phase === "playing") { const ab = $("#aiBtns"); if (ab) ab.innerHTML = ""; }
  else renderAiBtns();
  $("#startBtn").classList.add("hidden");
  $("#lobbyHint").textContent = "";
  const pl = $("#players");
  pl.innerHTML = "";
  v.players.forEach((p) => {
    const d = document.createElement("div");
    const badges = [];
    if (roomInfo && roomInfo.aiSeats && roomInfo.aiSeats[p.seat]) badges.push("AI");
    if (p.seat === v.dealer) badges.push("庄");
    if (p.liang) badges.push("明");
    if (p.sittingOut) badges.push("轮空");
    if (p.seat === mySeat) badges.push("我");
    if (p.active && v.phase === "playing") badges.push(`${p.handCount} 张`);
    d.className = "player" + (p.seat === v.turn ? " turn" : "") +
      (p.seat === mySeat ? " me" : "") + (p.sittingOut ? " sitting" : "");
    d.innerHTML = `<b>${escapeHtml(p.name || "空位")}</b>` +
      `<span>${p.points} 分${badges.length ? " · " + badges.join(" · ") : ""}</span>`;
    pl.appendChild(d);
  });
  renderStage(v);
  renderHand(v);
  renderActions();
  $("#log").innerHTML = (v.log || []).slice(-12)
    .map((l) => `<div>${escapeHtml(l)}</div>`).join("");
}

function renderHand(v) {
  const h = $("#hand");
  h.innerHTML = "";
  selectedEl = null;
  const canLiang = (v.selfOptions && v.selfOptions.canLiangTiles) || [];
  const addHandTile = (t, cls) => {
    const b = makeTile(t, cls);
    if (liangMode && canLiang.includes(t)) b.classList.add("liangable");
    b.onclick = () => {
      if (liangMode) {
        if (!canLiang.includes(t)) { setStatus("打出这张后没听牌，不能明牌"); return; }
        liangMode = false;
        send({ t: "act", type: "liang", tile: t });
        return;
      }
      if (selectedEl === b) {
        selectedEl = null;
        send({ t: "act", type: "discard", tile: t });
      } else {
        selectedEl = b;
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
  // 明牌模式只在自己回合且仍可明牌时有效（杠/胡/跨局后自动退出，防软锁死）
  if (!view || view.phase !== "playing" || view.turn !== mySeat ||
      !(view.selfOptions && view.selfOptions.canLiangTiles && view.selfOptions.canLiangTiles.length)) {
    liangMode = false;
  }
  const a = $("#actions");
  a.innerHTML = "";
  const ov = $("#claimOverlay");
  const r = roomInfo || {};
  const seats = r.seats || view.players.map((p) => p.name);

  if (!view || view.phase !== "playing") {
    ov.classList.add("hidden");
    if (view && view.lastWin) {
      const wins = view.lastWins && view.lastWins.length ? view.lastWins : [view.lastWin];
      const byText = view.lastWin.by === "zimo" ? "自摸" : view.lastWin.by === "qianggang" ? "抢杠和" : "点炮和";
      const names = wins.map((x) =>
        `${escapeHtml(view.players[x.seat]?.name || "")}（${escapeHtml(x.fans.join("、").replace(/胡/g, "和"))}）`).join("、");
      const sitter = r.nextSittingOut >= 0
        ? `，${escapeHtml(seatName(seats, r.nextSittingOut))} 下一局轮空` : "";
      a.innerHTML = `<span class="result">${wins.length > 1 ? "一炮多响！" : ""}${names} ${byText} ` +
        `${makeMini(view.lastWin.tile)}${sitter}</span>`;
    } else if (view) {
      a.innerHTML = `<span class="result">荒庄流局${r.nextSittingOut >= 0 ? "，轮空者不变" : ""}</span>`;
    }
    if (view && mySeat >= 0) {
      if (canIStart()) {
        const b = document.createElement("button");
        b.className = "primary";
        b.textContent = startBtnText("再来一局");
        b.onclick = () => send({ t: "start" });
        a.appendChild(b);
        const tip = document.createElement("span");
        tip.className = "dim";
        tip.textContent = `房主：${hostLabel()}${r.youAreHost ? "（你）" : "（未在线，你可代开）"}；下一局庄家：${seatName(seats, r.nextDealer)}`;
        a.appendChild(tip);
      } else {
        a.innerHTML += `<span class="dim">房主：${escapeHtml(hostLabel())}，等待房主开局…（下一局庄家：${escapeHtml(seatName(seats, r.nextDealer))}${mySeat === r.nextSittingOut ? "，你下一局轮空" : ""}）</span>`;
      }
      const lb = document.createElement("button");
      lb.className = "leavebtn";
      lb.textContent = "退出房间";
      lb.onclick = leaveRoom;
      a.appendChild(lb);
    }
    return;
  }

  // 本局轮空：观战
  if (view.sittingOut === mySeat) {
    ov.classList.add("hidden");
    a.innerHTML = `<span class="dim">本局轮空，观战中，下一局上场</span>`;
    return;
  }

  // 碰/杠/胡 大按钮弹窗
  if (view.pending && view.pending.myOptions && view.pending.myOptions.length) {
    ov.classList.remove("hidden");
    const fromName = view.players[view.pending.from]
      ? view.players[view.pending.from].name : "";
    $("#claimTitle").innerHTML =
      `${escapeHtml(fromName || "")} ${view.pending.kind === "bugang" ? "补杠" : "打出"} ${makeMini(view.pending.tile)}`;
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
    if (view.pending.myOptions.includes("hu")) addBig("和！", "hu", "hu");
    if (view.pending.myOptions.includes("gang")) addBig("杠", "gang", "gang");
    if (view.pending.myOptions.includes("peng")) addBig("碰", "peng", "peng");
    addBig("过", null, "ghost");
    a.innerHTML = `<span class="dim">请选择是否响应</span>`;
    return;
  }
  ov.classList.add("hidden");

  if (view.turn === mySeat) {
    const so0 = view.selfOptions;
    a.innerHTML = `<span class="dim">${liangMode
      ? "明牌：点选一张高亮的牌打出并亮倒（公开手牌，和牌 ×2）"
      : so0 && so0.liang
        ? "已明牌，只能打刚摸的牌"
        : "轮到你，点选一张牌再点一次打出"} ${cdSpan(view.turnDeadline)}</span>` +
      (view.afterGang ? `<span class="dim">（杠后）</span>` : "");
    const so = view.selfOptions;
    if (so && so.canLiangTiles && so.canLiangTiles.length) {
      const b = document.createElement("button");
      b.className = liangMode ? "primary" : "";
      b.textContent = liangMode ? "取消明牌" : "🔆 明牌";
      b.onclick = () => { liangMode = !liangMode; render(); };
      a.appendChild(b);
    }
    if (so) {
      if (so.canHu) {
        const b = document.createElement("button");
        b.className = "primary";
        b.textContent = "自摸和！";
        b.onclick = () => send({ t: "act", type: "hu" });
        a.appendChild(b);
      }
      (so.bugang || []).forEach((t) => {
        const b = document.createElement("button");
        b.className = "tilebtn";
        b.innerHTML = `补杠 ${makeMini(t)}`;
        b.onclick = () => send({ t: "act", type: "bugang", tile: t });
        a.appendChild(b);
      });
      (so.angang || []).forEach((t) => {
        const b = document.createElement("button");
        b.className = "tilebtn";
        b.innerHTML = `暗杠 ${makeMini(t)}`;
        b.onclick = () => send({ t: "act", type: "angang", tile: t });
        a.appendChild(b);
      });
    }
    if (view.ting && view.ting.length) {
      // 用 appendChild 而非 innerHTML +=，否则会清空上面按钮的 onclick
      const s = document.createElement("span");
      s.className = "dim ting";
      s.innerHTML = `听 ${view.ting.map(makeMini).join("")}`;
      a.appendChild(s);
    }
    return;
  }

  liangMode = false;
  if (view.pending) {
    a.innerHTML = `<span class="dim">等待其他人响应 ${cdSpan(view.pending.deadlineMs)}</span>`;
  } else {
    const name = view.players[view.turn] ? view.players[view.turn].name : "";
    a.innerHTML = `<span class="dim">等待 ${escapeHtml(name || "")} 出牌 ${cdSpan(view.turnDeadline)}</span>`;
  }
  // 听牌提示：等待态（13 张等价）才有听牌数据，自己回合恒为空
  if (view.ting && view.ting.length) {
    const s = document.createElement("span");
    s.className = "dim ting";
    s.innerHTML = `听 ${view.ting.map(makeMini).join("")}`;
    a.appendChild(s);
  }
}

// ---------- 语音播报（Fish Audio 性感女声，/voice/*.mp3 同源） ----------

const VOICE_FILES = ["peng", "gang", "hu", "he", "zimo", "liang", "liuju", "start", "dianpao"];
const voiceCache = {};
let voiceOn = true;
try { voiceOn = localStorage.getItem("gameplat:voice") !== "0"; } catch {}
let voiceUnlocked = false;
let voiceCurrent = null;
let voiceLastAt = 0;
let voiceLastName = "";
let prevLog = null; // null = 尚未收到首个状态（不回放历史日志）
let prevPhase = null; // 上一状态 phase，和牌语音边沿触发用
let lastWinKey = ""; // 已播过的和牌标识，防结算态重复广播/stale lastWins 误播

function playVoice(name) {
  if (!voiceOn || !voiceUnlocked || !VOICE_FILES.includes(name)) return;
  const now = Date.now();
  if (name === voiceLastName && now - voiceLastAt < 1200) return; // 同事件多行日志去重
  voiceLastName = name;
  voiceLastAt = now;
  if (voiceCurrent) { try { voiceCurrent.pause(); voiceCurrent.currentTime = 0; } catch {} }
  const a = voiceCache[name] || (voiceCache[name] = new Audio(`/voice/${name}.mp3`));
  a.volume = 0.85;
  voiceCurrent = a;
  a.currentTime = 0;
  a.play().catch(() => {});
}

function voiceForLog(line) {
  const msg = line.replace(/^\[[^\]]+\]\s*/, "");
  if (/荒庄.*流局/.test(msg)) return "liuju";
  if (/局开始/.test(msg)) return "start";
  if (/明牌（亮倒）/.test(msg)) return "liang";
  // 🎉 和牌行不在这里播：由 voiceOnState 按 lastWins 判断赢家（是我→和牌啦）
  if (/ 碰 /.test(msg)) return "peng";
  if (/^(明杠|暗杠|补杠)：/.test(msg)) return "gang"; // 只认结算行，补杠等待抢杠行不播，防双播
  return null;
}

// 和牌语音：赢家含我（含一炮多响）→「和牌啦」；别人自摸→「自摸」；别人点炮和→「点炮啦」
function winsOf(v) {
  return (v.lastWins && v.lastWins.length) ? v.lastWins : (v.lastWin ? [v.lastWin] : []);
}
function winKeyOf(v) {
  const wins = winsOf(v);
  if (!wins.length) return "";
  const seats = wins.map((w) => w.seat).sort((a, b) => a - b).join(",");
  return `${v.round}:${seats}:${wins[0].by || ""}`;
}
function voiceForWin(v) {
  const wins = winsOf(v);
  if (!wins.length) return null;
  const seat = v.yourSeat ?? mySeat;
  if (seat >= 0 && wins.some((w) => w.seat === seat)) return "he";
  const by = wins[0].by;
  if (by === "zimo") return "zimo";
  if (by === "dianpao") return "dianpao";
  return "hu"; // 别人抢杠和
}

function voiceOnState(v) {
  const log = (v && v.log) || [];
  if (prevLog === null) {
    // 首个状态不回放：刷新/重连落在结算态也不误播旧局和牌
    prevLog = log;
    prevPhase = v ? v.phase : null;
    lastWinKey = v ? winKeyOf(v) : "";
    return;
  }
  // 和牌边沿触发：playing→over 且是新赢家才播，结算态重复广播不重播
  const wKey = v ? winKeyOf(v) : "";
  const isNewWin = v && v.phase === "over" && prevPhase === "playing" && wKey && wKey !== lastWinKey;
  prevPhase = v ? v.phase : prevPhase;
  if (v && v.phase === "playing") lastWinKey = "";
  if (isNewWin) {
    lastWinKey = wKey;
    prevLog = log; // 消耗本批日志，避免 🎉 行再触发其它语音
    const wName = voiceForWin(v);
    if (wName) playVoice(wName);
    return;
  }
  // 找新日志行（log 上限 200 行会截断头部，用后缀对齐）
  let fresh = [];
  if (log.length >= prevLog.length && prevLog.every((l, i) => log[i] === l)) {
    fresh = log.slice(prevLog.length);
  } else {
    for (let k = Math.min(prevLog.length, log.length); k > 0; k--) {
      if (prevLog.slice(-k).join("\n") === log.slice(0, k).join("\n")) {
        fresh = log.slice(k);
        break;
      }
    }
    if (!fresh.length && log.length && log[log.length - 1] !== prevLog[prevLog.length - 1]) {
      fresh = [log[log.length - 1]];
    }
  }
  prevLog = log;
  // 一批只播最后一个事件，避免重叠
  let name = null;
  for (const line of fresh) name = voiceForLog(line) || name;
  if (name) playVoice(name);
}

(function initVoice() {
  const b = $("#voiceBtn");
  const sync = () => { if (b) b.textContent = voiceOn ? "🔊" : "🔇"; };
  sync();
  if (b) b.onclick = () => {
    voiceOn = !voiceOn;
    try { localStorage.setItem("gameplat:voice", voiceOn ? "1" : "0"); } catch {}
    if (!voiceOn && voiceCurrent) { try { voiceCurrent.pause(); } catch {} }
    sync();
  };
  // 浏览器自动播放限制：首次交互后解锁并预加载
  document.addEventListener("pointerdown", () => {
    if (voiceUnlocked) return;
    voiceUnlocked = true;
    for (const n of VOICE_FILES) {
      if (!voiceCache[n]) { voiceCache[n] = new Audio(`/voice/${n}.mp3`); voiceCache[n].preload = "auto"; }
    }
  }, { once: false });
})();

// ---------- 托管开关（服务端执行，手动操作自动取消） ----------

function myAuto() {
  return !!(roomInfo && roomInfo.autoSeats && mySeat >= 0 && roomInfo.autoSeats[mySeat]);
}
function updateAutoBtn() {
  const b = $("#autoBtn");
  if (!b) return;
  const on = myAuto();
  b.textContent = on ? "🤖 托管中（点取消）" : "🤖 托管";
  b.classList.toggle("primary", on);
  b.classList.toggle("auto-on", on);
}
(function initAuto() {
  const b = $("#autoBtn");
  if (b) b.onclick = () => send({ t: "auto", on: !myAuto() });
})();

// ---------- debug 栏（左信息/右日志默认隐藏，🐞 / D 键 / ?debug=1 打开） ----------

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

// ---------- 启动 ----------

// ---------- 大厅游戏选择与路由 ----------
// 建房按选中游戏进对应牌桌；加入先查房间游戏（不占座），已建房间以房间游戏为准，
// 未建房号则按选中游戏建房（join 带 game 落 meta）。

const GAME_HINTS = {
  kawuxing: "创建后把房间号发给家人：四人房间，三人上场，赢者轮空（三人也可开局）<br>座位固定名：东方不败 · 南宫问天 · 西门吹雪 · 北冥有鱼",
  guandan: "创建后把房间号发给家人：四人组队（对家一队），双副牌 27 张，从 2 打到 A<br>座位固定名：东方不败 · 南宫问天 · 西门吹雪 · 北冥有鱼",
};

function selectGame(game) {
  selectedGame = game === "guandan" ? "guandan" : "kawuxing";
  document.querySelectorAll(".gamecard[data-game]").forEach((el) =>
    el.classList.toggle("on", el.dataset.game === selectedGame));
  const hint = $("#gameHint");
  if (hint) hint.innerHTML = GAME_HINTS[selectedGame];
}
document.querySelectorAll(".gamecard[data-game]").forEach((el) =>
  el.addEventListener("click", () => selectGame(el.dataset.game)));

function enterRoom(code, game) {
  if (game === "guandan") {
    location.href = "/guandan/?room=" + encodeURIComponent(code);
    return;
  }
  history.replaceState(null, "", "?room=" + encodeURIComponent(code));
  enterBoard(code);
  connect(code);
}

$("#createBtn").onclick = async () => {
  try {
    const r = await fetch("/api/newroom?game=" + encodeURIComponent(selectedGame));
    if (!r.ok) throw new Error("newroom failed");
    const { code } = await r.json();
    if (!/^[3456789ABCDEFGHJKMNPQRSTUVWXYZ]{6}$/.test(code || "")) throw new Error("bad code");
    enterRoom(code, selectedGame);
  } catch {
    alert("创建房间失败，请重试");
  }
};

$("#joinBtn").onclick = async () => {
  const code = ($("#room").value || "").toUpperCase().trim();
  if (!/^[3456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}([3456789ABCDEFGHJKMNPQRSTUVWXYZ]{2})?$/.test(code)) {
    alert("房间号是 6 位（旧房间 4 位也可，不含 0/1/2/I/L/O）");
    return;
  }
  let game = selectedGame;
  try {
    const r = await fetch("/api/roominfo?room=" + encodeURIComponent(code));
    if (r.ok) {
      const info = await r.json();
      if (info.exists && info.game) game = info.game;
    }
  } catch { /* 查不到就按选中游戏进，joined 不符时还会再路由 */ }
  enterRoom(code, game);
};

$("#startBtn").onclick = () => send({ t: "start" });

// 退出房间回大厅（与掼蛋一致）：大厅/结算释放座位与令牌；
// 牌局进行中保留座位与令牌，凭房间号重新加入可接回。
function leaveRoom() {
  const playing = view && view.phase === "playing";
  if (playing && !confirm("牌局进行中，退出后座位保留，凭房间号重新加入可接回。确定退出？")) return;
  send({ t: "leave" });
  stopReconnect = true;
  if (!playing && roomCode) sessionStorage.removeItem(`gameplat:${roomCode}:token`);
  if (ws) { ws.onclose = null; try { ws.close(); } catch {} }
  location.href = "/";
}
$("#leaveBtn").onclick = leaveRoom;

const params = new URLSearchParams(location.search);
if (params.get("game")) selectGame(params.get("game"));
if (params.get("room")) {
  $("#room").value = params.get("room").toUpperCase();
  // 从掼蛋桌路由回来（房号其实是卡五星房）时直接加入
  if (params.get("join") === "1" &&
      /^[3456789ABCDEFGHJKMNPQRSTUVWXYZ]{4}([3456789ABCDEFGHJKMNPQRSTUVWXYZ]{2})?$/.test($("#room").value)) {
    enterRoom($("#room").value, "kawuxing");
  }
}
