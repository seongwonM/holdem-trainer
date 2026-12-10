/* 홀덤 트레이너 — 친구 플레이용 실시간 서버 (권위 서버)
 *
 * - 정적 파일(index.html, online.html …)도 같이 서비스 → 서버 주소 하나로 접속
 * - WebSocket /ws : 방 만들기/입장, 액션, 채팅
 * - 덱과 홀카드는 서버만 알고, 각 플레이어에게는 game.viewFor(pid) 만 전송
 *
 * 실행: npm install → npm start (PORT 환경변수, 기본 8787)
 * DB: DATABASE_URL(Postgres, 예: Neon) — 방 상태(재시작 후 이어하기), 계정·세션, 핸드 기록·통계
 *     없으면 PGlite(로컬 파일 Postgres, server/data/pglite)
 * HTTP API: /api/signup · login · logout · me · password · delete-account · stats · hands · hands/:id · leaderboard
 *           bank · bonus · hands/:id/share · shared/:token
 * 보유 금액: 로그인 사용자는 게임 시작·중간 참여·리바이 때 계정 보유 금액에서 바이인하고,
 *           자리에서 일어나거나(퇴장·강퇴) 게임이 끝나면(종료·우승 결정) 남은 칩이 돌아감. 게스트·봇은 무료 칩
 */
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const DB = require('./db');

const ROOT = path.join(__dirname, '..');
for (const f of ['cards', 'evaluator', 'ranges', 'equity', 'engine', 'strategy']) require(path.join(ROOT, 'js', f + '.js'));
const H = globalThis.Holdem;
const St = H.Strategy;

const PORT = +process.env.PORT || 8787;
const MAX_SEATS = 9;
const DEFAULTS = { sb: 50, bb: 100, stack: 10000, ante: 0, mode: 'cash', levelHands: 10, actionTime: 30, botDelay: 900, nextDelay: 5000 };
const STREET_KO = { preflop: '프리플랍', flop: '플랍', turn: '턴', river: '리버', showdown: '쇼다운' };
const MIN_BUYIN_BB = 20; // 보유 금액이 시작 칩보다 적으면 가진 만큼 바이인 (최소 20BB)
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

/* ───────── 정적 파일 ───────── */
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.json': 'application/json', '.md': 'text/markdown; charset=utf-8',
};
const BLOCKED = /^\/(server|node_modules|tests|tools|\.git)(\/|$)|\/\.|package(-lock)?\.json$/;
const server = http.createServer((req, res) => {
  let url;
  try { url = decodeURIComponent(new URL(req.url, 'http://x').pathname); } catch (e) { res.writeHead(400); return res.end(); }
  if (url === '/health') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('ok ' + rooms.size); }
  if (url.startsWith('/api/')) { api(req, res, url).catch((e) => { log('api error', url, e.message); sendJson(res, 500, { error: '서버 오류' }); }); return; }
  if (url === '/') url = '/index.html';
  const file = path.normalize(path.join(ROOT, url));
  if (!file.startsWith(ROOT + path.sep) || BLOCKED.test(url) || !MIME[path.extname(file)]) { res.writeHead(404); return res.end('not found'); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)], 'cache-control': 'no-cache' });
    res.end(data);
  });
});

/* ───────── DB ───────── */
let db = null;
function setDb(repo) { db = repo; log('DB:', repo.kind); }
const saving = new Map(); // code → { timer, running, again }
function scheduleSave(room) {
  if (!db) return;
  let st = saving.get(room.code);
  if (!st) saving.set(room.code, (st = { timer: null, running: null, again: false }));
  if (st.timer) return;
  st.timer = setTimeout(() => { st.timer = null; flushSave(room); }, 400);
}
function flushSave(room) {
  if (!db) return Promise.resolve();
  const st = saving.get(room.code) || { timer: null, running: null, again: false };
  saving.set(room.code, st);
  if (st.timer) { clearTimeout(st.timer); st.timer = null; }
  if (st.running) { st.again = true; return st.running; }
  const data = snapshot(room);
  st.running = db.saveRoom(room.code, data)
    .catch((e) => log('저장 실패', room.code, e.message))
    .then(() => { st.running = null; if (st.again) { st.again = false; return flushSave(room); } });
  return st.running;
}
async function flushAll() { await Promise.all([...rooms.values()].map((r) => flushSave(r))); }

function snapshot(room) {
  return {
    v: 1, code: room.code, settings: room.settings, host: room.host, status: room.status, savedAt: Date.now(),
    seats: room.seats.map((s) => s && { name: s.name, token: s.token, userId: s.userId || null, isBot: s.isBot, profile: s.profile, away: !!s.away, left: !!s.left, misses: s.misses || 0, funded: !!s.funded }),
    password: room.password || '',
    game: room.game ? room.game.serialize({ history: false }) : null,
    log: room.log.slice(-120), chat: room.chat.slice(-50),
  };
}
function restoreRoom(d) {
  const room = {
    code: d.code, settings: Object.assign({}, DEFAULTS, d.settings), seats: d.seats.map((s) => s && Object.assign({}, s, { ws: null })),
    host: d.host || 0, game: null, log: d.log || [], chat: d.chat || [], timer: null, deadline: null, nextAt: null,
    status: d.status || '', lastActive: Date.now(), graceUntil: Date.now() + 3 * 60 * 1000, resumed: true,
    password: d.password || '', spectators: new Set(),
  };
  if (d.game) {
    room.game = H.Game.restore(d.game);
    room.game.on((ev) => onEvent(room, ev));
  }
  rooms.set(room.code, room);
  return room;
}
// 메모리에 없는 방 → 저장소에서 불러오기 (동시 요청은 하나로)
const loading = new Map();
function loadRoom(code) {
  if (rooms.has(code)) return Promise.resolve(rooms.get(code));
  if (!loading.has(code)) {
    if (!db) return Promise.resolve(null);
    loading.set(code, db.loadRoom(code).then((d) => {
      if (!d || rooms.has(code)) return rooms.get(code) || null;
      const room = restoreRoom(d);
      log('복원', code, room.game ? `핸드 #${room.game.handNo}` : '대기실');
      addLog(room, '↻ 서버 재시작 후 방을 복원했습니다', 'log-note');
      return room;
    }).catch((e) => { log('불러오기 실패', code, e.message); return null; }).finally(() => loading.delete(code)));
  }
  return loading.get(code);
}

/* ───────── 방 ───────── */
const rooms = new Map();
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function newCode() {
  for (;;) {
    let c = '';
    for (let i = 0; i < 5; i++) c += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
    if (!rooms.has(c)) return c;
  }
}
const token = () => crypto.randomBytes(16).toString('hex');
const cleanName = (s) => String(s || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 12);
const num = (v, lo, hi, d) => { v = Math.round(Number(v)); return isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d; };

function createRoom() {
  const room = {
    code: newCode(), settings: Object.assign({}, DEFAULTS), seats: new Array(MAX_SEATS).fill(null),
    host: 0, game: null, log: [], chat: [], timer: null, deadline: null, nextAt: null, status: '', lastActive: Date.now(),
    password: '', spectators: new Set(),
  };
  rooms.set(room.code, room);
  return room;
}
const humans = (room) => room.seats.filter((s) => s && !s.isBot);
const seatOf = (room, ws) => room.seats.findIndex((s) => s && s.ws === ws);

function addLog(room, text, cls) {
  const l = { text, cls: cls || '' };
  room.log.push(l);
  if (room.log.length > 300) room.log.shift();
  everyone(room, { t: 'log', line: l });
}
// 앉은 사람 + 관전자 모두에게
function everyone(room, msg) {
  for (const s of room.seats) if (s && s.ws) send(s.ws, msg);
  for (const w of room.spectators) send(w, msg);
}
function send(ws, msg) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg)); }

function publicSeats(room) {
  return room.seats.map((s) => s && { name: s.name, isBot: s.isBot, profile: s.profile, member: !!s.userId, connected: s.isBot || !!s.ws, away: !!s.away, left: !!s.left });
}
function broadcast(room) {
  scheduleSave(room);
  const g = room.game;
  const base = {
    t: 'state', code: room.code, host: room.host, settings: room.settings, seats: publicSeats(room), status: room.status,
    started: !!g, timeLeft: room.deadline ? Math.max(0, room.deadline - Date.now()) : null,
    nextIn: room.nextAt ? Math.max(0, room.nextAt - Date.now()) : null,
    locked: !!room.password, spectators: room.spectators.size, ledger: ledger(room),
  };
  for (let pid = 0; pid < MAX_SEATS; pid++) {
    const s = room.seats[pid];
    if (!s || !s.ws) continue;
    const view = g ? g.viewFor(pid) : null;
    send(s.ws, Object.assign({}, base, { you: pid, view, needsRebuy: g ? !!g.players[pid].needsRebuy : false }));
  }
  if (room.spectators.size) {
    const msg = JSON.stringify(Object.assign({}, base, { you: -1, spectator: true, view: g ? g.viewFor(null) : null, needsRebuy: false }));
    for (const w of room.spectators) if (w.readyState === 1) w.send(msg);
  }
}
// 정산표: 자리마다 들어간 칩(바이인+리바이)과 지금 칩
function ledger(room) {
  const g = room.game;
  if (!g) return null;
  return room.seats.map((s, pid) => {
    if (!s) return null;
    const p = g.players[pid];
    const now = p.stack + (g.handOver ? 0 : p.total);
    return { pid, name: s.name, member: !!s.userId, bot: !!s.isBot, invested: p.invested, stack: now, net: now - p.invested, place: p.place || null };
  }).filter(Boolean);
}

/* ───────── 보유 금액 ───────── */
function bankMsg(room, pid, bal) {
  const s = room.seats[pid];
  if (s && s.ws && bal != null) send(s.ws, { t: 'bank', bankroll: bal });
}
// 계정 보유 금액에서 바이인 → 그 칩을 자리에 놓음. 성공하면 실제 금액, 실패하면 0
async function fundSeat(room, pid, reason) {
  const s = room.seats[pid], g = room.game, S = room.settings;
  if (!s || !s.userId || !g || !db) return 0;
  const r = await db.buyIn(s.userId, S.stack, Math.min(S.stack, S.bb * MIN_BUYIN_BB), reason, room.code);
  // 기다리는 동안 게임이나 자리가 바뀌었으면 되돌림
  if (room.game !== g || room.seats[pid] !== s) {
    if (r.taken) db.credit(s.userId, r.taken, '바이인 취소', room.code).catch(() => {});
    return 0;
  }
  bankMsg(room, pid, r.balance);
  return r.taken;
}
// 자리의 칩을 계정으로 돌려줌 (한 번만)
function cashOut(room, pid, reason) {
  const s = room.seats[pid], g = room.game;
  if (!s || !s.userId || !s.funded || !g) return;
  const p = g.players[pid];
  const amt = p.stack + (g.handOver ? 0 : p.total);
  s.funded = false;
  if (!db) return;
  // 자리가 곧 비워지거나(나가기·강퇴) 연결이 이미 끊겼을 수 있으니, 보낼 곳을 미리 잡아 둠
  const w = s.ws || s.exitWs;
  db.credit(s.userId, amt, reason, room.code)
    .then((bal) => { if (bal != null) send(w, { t: 'bank', bankroll: bal }); })
    .catch((e) => log('정산 실패', room.code, e.message));
}
function settleAll(room, reason) {
  const rows = ledger(room);
  if (rows) everyone(room, { t: 'settle', rows, reason });
  room.seats.forEach((s, pid) => cashOut(room, pid, reason));
}
// 중간에 들어온 회원 · 리바이 대기 → 바이인 후 바로 다음 핸드 가능하면 진행
async function fundLate(room, pid, reason) {
  const g = room.game, p = g.players[pid], s = room.seats[pid];
  const taken = await fundSeat(room, pid, reason);
  if (room.game !== g || room.seats[pid] !== s) return taken;
  if (taken) {
    if (p.needsRebuy || p.stack === 0) g.rebuy(pid, taken); else { p.stack += taken; p.invested += taken; }
    s.funded = true;
  } else if (s.ws) send(s.ws, { t: 'error', message: '보유 금액이 부족합니다 — 내 기록에서 일일 지원금을 받을 수 있어요' });
  if (g.handOver && !room.timer && !g.gameOver && g.seated().length >= 2 && room.status) nextHand(room);
  else broadcast(room);
  return taken;
}

/* ───────── 게임 ───────── */
function buildGame(room) {
  const S = room.settings;
  const players = room.seats.map((s) => (s ? { name: s.name, stack: S.stack, isHuman: !s.isBot, profile: s.profile || 'gto' } : { name: '', stack: 0 }));
  const g = new H.Game({ players, sb: S.sb, bb: S.bb, ante: S.ante, mode: S.mode, levelHands: S.levelHands, autoRebuy: true });
  g.players.forEach((p, i) => { if (!room.seats[i]) p.out = true; });
  g.on((ev) => onEvent(room, ev));
  room.game = g;
}

// 진행 중 게임에 새 자리 활성화 (다음 핸드부터 참여)
function activateSeat(room, pid) {
  const g = room.game, s = room.seats[pid], S = room.settings;
  if (!g) return;
  const p = g.players[pid];
  Object.assign(p, {
    name: s.name, isHuman: !s.isBot, profile: s.profile || 'gto', stack: S.stack, buyIn: S.stack, invested: p.invested + S.stack,
    out: false, needsRebuy: false, inHand: false, folded: true, cards: [], bet: 0, total: 0, place: null, lastAction: null, shown: false,
  });
  // 회원은 무료 칩 대신 보유 금액에서 바이인 (fundLate)
  if (s.userId && db) { p.stack = 0; p.invested -= S.stack; p.needsRebuy = true; s.funded = false; fundLate(room, pid, '바이인'); }
}
function freeSeat(room, pid) {
  const s = room.seats[pid];
  if (!s) return;
  cashOut(room, pid, '자리 정리');
  if (s.ws) send(s.ws, { t: 'kicked' });
  room.seats[pid] = null;
  if (room.game) { const p = room.game.players[pid]; p.out = true; p.needsRebuy = false; }
  addLog(room, `${s.name} 퇴장`, 'log-note');
  if (room.host === pid) {
    const next = room.seats.findIndex((x) => x && !x.isBot && x.ws) >= 0 ? room.seats.findIndex((x) => x && !x.isBot && x.ws) : room.seats.findIndex((x) => x && !x.isBot);
    room.host = next >= 0 ? next : 0;
    if (next >= 0) addLog(room, `방장 → ${room.seats[next].name}`, 'log-note');
  }
}

function onEvent(room, ev) {
  const g = room.game;
  const fmt = (x) => Math.round(x).toLocaleString('en-US');
  const cs = (cards) => cards.map((c) => H.Cards.cardStr(c)).join(' ');
  switch (ev.type) {
    case 'handStart': addLog(room, `핸드 #${g.handNo} · 버튼 ${g.players[g.button].name} · ${fmt(g.sb)}/${fmt(g.bb)}${g.ante ? ' 앤티 ' + fmt(g.ante) : ''}`, 'log-hand'); break;
    case 'action': {
      const r = ev.rec, p = ev.player;
      if (r.type === 'post' && r.blind === 'ANTE') break;
      const t = r.type === 'post' ? `${r.blind} ${fmt(r.amount)}` : r.type === 'fold' ? '폴드' : r.type === 'check' ? '체크'
        : r.type === 'call' ? `콜 ${fmt(r.amount)}` : `${r.type === 'bet' ? '벳' : '레이즈'} ${fmt(r.to)}`;
      addLog(room, `${p.name}(${p.posLabel}) ${t}${r.allIn ? ' 올인' : ''}`);
      break;
    }
    case 'street': addLog(room, `── ${STREET_KO[ev.street]}: ${cs(ev.board)} (팟 ${fmt(g.pot())})`, 'log-street'); break;
    case 'refund': addLog(room, `${g.players[ev.pid].name}에게 콜되지 않은 ${fmt(ev.amount)} 반환`, 'log-note'); break;
    case 'handEnd':
      for (const p of g.players) if (p.shown) addLog(room, `${p.name}: ${cs(p.cards)} — ${p.handName}`);
      for (const pot of ev.result.pots) addLog(room, `🏆 ${pot.winners.map((id) => g.players[id].name).join(', ')} ${fmt(pot.amount)}${pot.handName ? ' (' + pot.handName + ')' : ''}`, 'log-win');
      recordHand(room);
      break;
    case 'level': addLog(room, `⬆ 블라인드 ${fmt(ev.sb)}/${fmt(ev.bb)}`, 'log-win'); break;
    case 'eliminated': addLog(room, `${ev.player.name} 탈락${ev.place ? ` (${ev.place}위)` : ''}`, 'log-bad'); break;
    case 'rebuy': addLog(room, `${ev.player.name} 리바이`, 'log-note'); break;
    case 'gameOver': addLog(room, `🏁 우승: ${ev.winner.name}`, 'log-win'); break;
  }
}

// 로그인한 참가자가 있는 핸드는 DB에 기록
function recordHand(room) {
  const g = room.game;
  const hist = g.history[g.history.length - 1];
  if (!db || !hist || hist.handNo !== g.handNo) return;
  const players = [];
  for (const hp of hist.players) { const s = room.seats[hp.id]; if (s && s.userId) players.push({ userId: s.userId, pid: hp.id }); }
  if (!players.length) return;
  room.lastHand = { no: g.handNo, id: db.recordHand(room.code, hist, players).catch((e) => { log('핸드 기록 실패', room.code, e.message); return null; }) };
}

function clearTimer(room) { if (room.timer) clearTimeout(room.timer); room.timer = null; room.deadline = null; room.nextAt = null; }

function safeAct(room, pid, type, amount) {
  try { room.game.act(pid, type, amount); }
  catch (e) {
    log('act error', room.code, e.message);
    try { const L = room.game.legal(room.game.players[pid]); room.game.act(pid, L.toCall > 0 ? 'fold' : 'check'); } catch (e2) { log('fallback fail', e2.message); }
  }
  advance(room);
}

function advance(room) {
  clearTimer(room);
  const g = room.game;
  if (!g) { broadcast(room); return; }
  room.lastActive = Date.now();
  if (g.handOver) {
    if (g.gameOver) { room.status = '게임 종료 — 방장이 새 게임을 시작할 수 있습니다'; settleAll(room, '게임 종료 정산'); broadcast(room); return; }
    room.nextAt = Date.now() + room.settings.nextDelay;
    room.timer = setTimeout(() => nextHand(room), room.settings.nextDelay);
    broadcast(room);
    return;
  }
  if (g.runoutPending) {
    room.timer = setTimeout(() => { room.timer = null; g.dealNextStreet(); advance(room); }, 1200);
    broadcast(room);
    return;
  }
  const pid = g.toAct;
  const p = g.players[pid], s = room.seats[pid];
  if (!s || s.isBot) {
    room.timer = setTimeout(() => {
      room.timer = null;
      const d = St.decide(g, p, { iters: 300 });
      safeAct(room, pid, d.type, d.amount);
    }, room.settings.botDelay);
  } else {
    // 서버 복원 직후에는 다들 다시 접속할 시간을 줌
    const grace = room.graceUntil && room.graceUntil > Date.now();
    const ms = s.left ? 300 : s.away ? 2500 : !s.ws && !grace ? Math.min(15000, room.settings.actionTime * 1000) : room.settings.actionTime * 1000;
    room.deadline = Date.now() + ms;
    room.timer = setTimeout(() => {
      room.timer = null;
      if (!s.left && !s.away && !(room.graceUntil > Date.now() && !s.ws)) {
        s.misses = (s.misses || 0) + 1;
        if (s.misses >= 2) { s.away = true; addLog(room, `${s.name} 자리 비움 (자동 체크/폴드)`, 'log-note'); }
        else addLog(room, `${s.name} 시간 초과`, 'log-note');
      }
      const L = g.legal(p);
      safeAct(room, pid, L.toCall > 0 ? 'fold' : 'check');
    }, ms);
  }
  broadcast(room);
}

function nextHand(room) {
  clearTimer(room);
  const g = room.game;
  if (!g || g.gameOver) return;
  // 떠난 자리 정리
  room.seats.forEach((s, pid) => { if (s && s.left) freeSeat(room, pid); });
  if (g.seated().length < 2) {
    room.status = '플레이어가 2명 이상 필요합니다 (리바이하거나 친구·봇을 추가하세요)';
    broadcast(room);
    return;
  }
  room.status = '';
  g.startHand();
  advance(room);
}

async function startGame(room) {
  const n = room.seats.filter(Boolean).length;
  if (n < 2) return '2명 이상 필요합니다 (봇 추가 가능)';
  if (room.starting) return '시작하는 중입니다';
  room.starting = true;
  room.seats.forEach((s) => { if (s) { s.left = false; s.away = false; s.misses = 0; s.funded = false; } });
  buildGame(room);
  const g = room.game;
  // 회원은 보유 금액에서 바이인
  try {
    await Promise.all(room.seats.map(async (s, pid) => {
      if (!s || !s.userId || !db) return;
      const p = g.players[pid];
      const taken = await fundSeat(room, pid, '바이인');
      p.stack = taken; p.invested = taken; p.buyIn = room.settings.stack;
      if (taken) s.funded = true;
      else if (room.settings.mode === 'cash') p.needsRebuy = true;
      else { p.out = true; addLog(room, `${s.name} 보유 금액 부족 — 이번 토너먼트는 관전`, 'log-note'); }
    }));
  } finally { room.starting = false; }
  if (room.game !== g) return null;
  addLog(room, `게임 시작 — ${n}명 · ${room.settings.mode === 'cash' ? '캐시' : '토너먼트'} · ${room.settings.sb}/${room.settings.bb} · 스택 ${room.settings.stack}`, 'log-hand');
  nextHand(room);
  return null;
}

/* ───────── 메시지 ───────── */
function handle(ws, msg) {
  const t = msg && msg.t;
  if (t === 'ping') return send(ws, { t: 'pong' });

  if (t === 'create') {
    const name = msg.user ? msg.user.username : cleanName(msg.name);
    if (!name) return send(ws, { t: 'error', message: '이름을 입력하세요' });
    detach(ws);
    const room = createRoom();
    const tk = token();
    room.seats[0] = { name, token: tk, userId: msg.user ? msg.user.id : null, isBot: false, ws };
    room.host = 0;
    ws.room = room;
    send(ws, { t: 'welcome', code: room.code, token: tk, you: 0 });
    if (msg.user && db) db.bank(msg.user.id).then((b) => b && send(ws, Object.assign({ t: 'bank' }, b))).catch(() => {});
    for (const l of room.log) send(ws, { t: 'log', line: l });
    addLog(room, `${name}님이 방을 만들었습니다 (코드 ${room.code})`, 'log-note');
    log('create', room.code, name);
    broadcast(room);
    return;
  }

  if (t === 'join') {
    const room = rooms.get(String(msg.code || '').toUpperCase().trim());
    if (!room) return send(ws, { t: 'error', message: '방을 찾을 수 없습니다 (7일 동안 안 쓴 방은 삭제돼요)', fatal: true });
    const user = msg.user || null;
    const name = user ? user.username : cleanName(msg.name);
    if (msg.spectate) {
      if (room.password && msg.password !== room.password) return send(ws, { t: 'error', message: '비밀번호가 필요합니다', needPassword: true });
      detach(ws);
      ws.room = room; ws.spectator = true; ws.specName = name || '관전자';
      room.spectators.add(ws);
      send(ws, { t: 'welcome', code: room.code, you: -1, spectator: true });
      for (const l of room.log.slice(-120)) send(ws, { t: 'log', line: l });
      for (const c of room.chat.slice(-30)) send(ws, { t: 'chat', from: c.from, text: c.text });
      addLog(room, `${ws.specName} 관전 입장`, 'log-note');
      broadcast(room);
      return;
    }
    let pid = msg.token ? room.seats.findIndex((s) => s && s.token === msg.token) : -1;
    // 로그인 사용자: 내 계정 자리 되찾기 (다른 기기에서도)
    if (pid < 0 && user) pid = room.seats.findIndex((s) => s && s.userId === user.id);
    // 게스트: 같은 이름의 끊긴 게스트 자리 되찾기
    if (pid < 0 && name && !user) pid = room.seats.findIndex((s) => s && !s.isBot && !s.ws && !s.userId && s.name === name);
    let rejoin = pid >= 0;
    if (!rejoin) {
      if (room.password && msg.password !== room.password) return send(ws, { t: 'error', message: '비밀번호가 필요합니다', needPassword: true });
      if (!name) return send(ws, { t: 'error', message: '이름을 입력하세요' });
      if (room.seats.some((s) => s && s.name === name)) return send(ws, { t: 'error', message: user ? '같은 이름의 게스트가 이미 앉아 있습니다' : '같은 이름이 이미 있습니다' });
      if (room.game && room.settings.mode === 'tournament' && room.game.handNo > 0) return send(ws, { t: 'error', message: '토너먼트 진행 중에는 입장할 수 없습니다' });
      pid = room.seats.findIndex((s) => !s);
      if (pid < 0) return send(ws, { t: 'error', message: '자리가 꽉 찼습니다 (최대 9명)' });
      room.seats[pid] = { name, token: token(), userId: user ? user.id : null, isBot: false };
      if (room.game) activateSeat(room, pid);
    }
    const s = room.seats[pid];
    detach(ws);
    if (s.ws && s.ws !== ws) { send(s.ws, { t: 'kicked', message: '다른 곳에서 같은 자리로 접속했습니다' }); s.ws.room = null; }
    s.ws = ws; s.left = false; s.exitWs = null;
    ws.room = room;
    send(ws, { t: 'welcome', code: room.code, token: s.token, you: pid });
    if (s.userId && db) db.bank(s.userId).then((b) => b && send(ws, Object.assign({ t: 'bank' }, b))).catch(() => {});
    for (const l of room.log.slice(-120)) send(ws, { t: 'log', line: l });
    for (const c of room.chat.slice(-30)) send(ws, { t: 'chat', from: c.from, text: c.text });
    addLog(room, rejoin ? `${s.name} 재접속` : `${s.name} 입장${room.game ? ' (다음 핸드부터 참여)' : ''}`, 'log-note');
    if (room.resumed) { room.resumed = false; if (room.game && !room.game.gameOver) { if (room.game.handOver) nextHand(room); else advance(room); return; } }
    if (room.game && room.status && room.game.seated().length >= 2 && !room.timer && room.game.handOver && !room.game.gameOver) nextHand(room);
    else broadcast(room);
    return;
  }

  const room = ws.room;
  if (!room) return send(ws, { t: 'error', message: '방에 입장하지 않았습니다' });
  if (ws.spectator) {
    if (t === 'chat') {
      const text = String(msg.text || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 200);
      if (!text) return;
      const from = ws.specName + '(관전)';
      room.chat.push({ from, text });
      if (room.chat.length > 100) room.chat.shift();
      everyone(room, { t: 'chat', from, text });
    } else if (t === 'leave') detach(ws);
    return;
  }
  const me = seatOf(room, ws);
  if (me < 0) return send(ws, { t: 'error', message: '자리 정보가 없습니다' });
  const seat = room.seats[me];
  const isHost = room.host === me;
  room.lastActive = Date.now();

  switch (t) {
    case 'act': {
      const g = room.game;
      if (!g || g.handOver || g.runoutPending || g.toAct !== me) return send(ws, { t: 'error', message: '지금은 내 차례가 아닙니다' });
      const type = ['fold', 'check', 'call', 'raise', 'allin'].includes(msg.type) ? msg.type : null;
      if (!type) return send(ws, { t: 'error', message: '잘못된 액션' });
      try { g.act(me, type, Number(msg.amount)); }
      catch (e) { return send(ws, { t: 'error', message: e.message }); }
      seat.misses = 0;
      if (seat.away) { seat.away = false; addLog(room, `${seat.name} 복귀`, 'log-note'); }
      advance(room);
      return;
    }
    case 'back':
      if (seat.away) { seat.away = false; seat.misses = 0; addLog(room, `${seat.name} 복귀`, 'log-note'); broadcast(room); }
      return;
    case 'away':
      seat.away = true; addLog(room, `${seat.name} 자리 비움`, 'log-note'); broadcast(room);
      return;
    case 'rebuy': {
      const g = room.game;
      if (!g || !g.players[me].needsRebuy) return;
      if (seat.userId && db) {
        if (seat.rebuying) return;
        seat.rebuying = true;
        fundLate(room, me, '리바이').finally(() => { seat.rebuying = false; });
        return;
      }
      g.rebuy(me);
      if (g.handOver && !room.timer && !g.gameOver) nextHand(room); else broadcast(room);
      return;
    }
    case 'show': {
      // 핸드가 끝난 뒤 내 카드 보여주기 (폴드했거나 쇼다운 없이 이겼을 때)
      const g = room.game;
      if (!g || !g.handOver) return;
      const p = g.players[me];
      if (!p.inHand || p.shown || p.cards.length !== 2) return;
      p.shown = true;
      const hist = g.history[g.history.length - 1];
      if (hist && hist.handNo === g.handNo) { const hp = hist.players.find((x) => x.id === me); if (hp) hp.shown = true; }
      addLog(room, `${seat.name} 카드 공개: ${p.cards.map((c) => H.Cards.cardStr(c)).join(' ')}`, 'log-me');
      if (room.lastHand && room.lastHand.no === g.handNo && db) room.lastHand.id.then((id) => id && db.revealCards(id, me)).catch(() => {});
      broadcast(room);
      return;
    }
    case 'chat': {
      const text = String(msg.text || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 200);
      if (!text) return;
      room.chat.push({ from: seat.name, text });
      if (room.chat.length > 100) room.chat.shift();
      everyone(room, { t: 'chat', from: seat.name, text });
      return;
    }
    case 'leave': {
      const g = room.game;
      const inHand = g && !g.handOver && g.players[me].inHand && !g.players[me].folded;
      seat.exitWs = ws; // 로비로 돌아간 뒤에도 정산된 보유 금액을 받도록
      seat.ws = null; ws.room = null;
      if (inHand) { seat.left = true; addLog(room, `${seat.name} 나가는 중 (이번 핸드 자동 폴드)`, 'log-note'); if (g.toAct === me) advance(room); else broadcast(room); }
      else { freeSeat(room, me); broadcast(room); }
      return;
    }
  }

  // ── 방장 전용 ──
  if (!isHost) return send(ws, { t: 'error', message: '방장만 할 수 있습니다' });
  switch (t) {
    case 'settings': {
      if (room.game && !room.game.gameOver) return send(ws, { t: 'error', message: '게임 중에는 바꿀 수 없습니다' });
      const s = msg.settings || {}, S = room.settings;
      S.bb = num(s.bb, 2, 1e6, S.bb);
      S.sb = num(s.sb, 1, S.bb - 1, Math.floor(S.bb / 2));
      S.ante = num(s.ante, 0, S.bb, 0);
      S.stack = num(s.stack, S.bb * 5, S.bb * 1000, S.stack);
      S.mode = s.mode === 'tournament' ? 'tournament' : 'cash';
      S.levelHands = num(s.levelHands, 2, 100, S.levelHands);
      S.actionTime = num(s.actionTime, 5, 120, S.actionTime);
      S.botDelay = num(s.botDelay, 0, 5000, S.botDelay);
      broadcast(room);
      return;
    }
    case 'addBot': {
      const pid = room.seats.findIndex((s) => !s);
      if (pid < 0) return send(ws, { t: 'error', message: '자리가 꽉 찼습니다' });
      const profile = St.PROFILES[msg.profile] ? msg.profile : 'gto';
      const used = new Set(room.seats.filter(Boolean).map((s) => s.name));
      let k = 1;
      while (used.has('봇' + k)) k++;
      room.seats[pid] = { name: '봇' + k, isBot: true, profile };
      if (room.game) {
        if (room.settings.mode === 'tournament' && room.game.handNo > 0 && !room.game.gameOver) { room.seats[pid] = null; return send(ws, { t: 'error', message: '토너먼트 중에는 추가할 수 없습니다' }); }
        activateSeat(room, pid);
      }
      addLog(room, `봇${k}(${St.PROFILES[profile].short}) 추가`, 'log-note');
      if (room.game && room.status && room.game.seated().length >= 2 && room.game.handOver && !room.game.gameOver) nextHand(room);
      else broadcast(room);
      return;
    }
    case 'kick': {
      const pid = num(msg.pid, 0, MAX_SEATS - 1, -1);
      if (pid === me || !room.seats[pid]) return;
      const g = room.game;
      if (g && !g.handOver && g.players[pid].inHand && !g.players[pid].folded) {
        room.seats[pid].left = true;
        if (room.seats[pid].ws) { send(room.seats[pid].ws, { t: 'kicked' }); room.seats[pid].ws.room = null; room.seats[pid].ws = null; }
        if (g.toAct === pid) advance(room); else broadcast(room);
      } else { freeSeat(room, pid); broadcast(room); }
      return;
    }
    case 'start': {
      if (room.game && !room.game.gameOver) return send(ws, { t: 'error', message: '이미 진행 중입니다' });
      startGame(room).then((err) => { if (err) send(ws, { t: 'error', message: err }); }).catch((e) => log('start error', e.message));
      return;
    }
    case 'password': {
      room.password = String(msg.password || '').trim().slice(0, 20);
      addLog(room, room.password ? '방에 비밀번호를 걸었습니다' : '방 비밀번호를 풀었습니다', 'log-note');
      broadcast(room);
      return;
    }
    case 'stop': {
      if (!room.game) return;
      clearTimer(room);
      if (!room.game.gameOver) settleAll(room, '게임 종료 정산');
      room.game = null; room.status = '';
      addLog(room, '방장이 게임을 종료했습니다', 'log-note');
      broadcast(room);
      return;
    }
  }
}

function detach(ws) {
  const room = ws.room;
  if (!room) return;
  if (ws.spectator) { room.spectators.delete(ws); ws.spectator = false; ws.room = null; broadcast(room); return; }
  const pid = seatOf(room, ws);
  if (pid >= 0) {
    room.seats[pid].ws = null;
    addLog(room, `${room.seats[pid].name} 연결 끊김`, 'log-note');
    const g = room.game;
    if (g && !g.handOver && g.toAct === pid) advance(room); // 타이머를 짧게
    else broadcast(room);
  }
  ws.room = null;
}

/* ───────── HTTP API (계정 · 기록) ─────────
 * 인증: Authorization: Bearer <토큰> (쿠키를 안 써서 GitHub Pages 등 다른 주소에서도 동작) */
function sendJson(res, code, obj) {
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store',
    'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type, authorization', 'access-control-allow-methods': 'GET, POST, OPTIONS',
  });
  res.end(JSON.stringify(obj));
}
function readJson(req) {
  return new Promise((resolve) => {
    let size = 0, body = '';
    req.on('data', (c) => { size += c.length; if (size > 8192) { req.destroy(); resolve(null); } else body += c; });
    req.on('end', () => { try { resolve(body ? JSON.parse(body) : {}); } catch (e) { resolve(null); } });
    req.on('error', () => resolve(null));
  });
}
const clientIp = (req) => String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || '?';
// 간단한 시도 횟수 제한 (메모리)
const limits = new Map();
function limited(key, max, windowMs) {
  const now = Date.now();
  let e = limits.get(key);
  if (!e || e.reset < now) limits.set(key, (e = { n: 0, reset: now + windowMs }));
  e.n++;
  if (limits.size > 5000) for (const [k, v] of limits) if (v.reset < now) limits.delete(k);
  return e.n > max;
}
const USER_RE = /^[A-Za-z0-9_가-힣]{2,12}$/;
const pwOk = (p) => typeof p === 'string' && p.length >= 6 && p.length <= 72;

async function api(req, res, url) {
  if (req.method === 'OPTIONS') return sendJson(res, 204, {});
  if (!db) return sendJson(res, 503, { error: 'DB가 준비되지 않았습니다' });
  const ip = clientIp(req);
  const body = req.method === 'POST' ? await readJson(req) : {};
  if (body === null) return sendJson(res, 400, { error: '잘못된 요청' });
  const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const auth = async () => (bearer ? db.userBySession(bearer) : null);
  const route = req.method + ' ' + url;
  const mask = (d, seat) => Object.assign(d, { players: d.players.map((p) => Object.assign({}, p, { cards: p.id === seat || p.shown ? p.cards : null, isHuman: p.id === seat })) });

  // 공유된 핸드 (로그인 불필요)
  const sm = url.match(/^\/api\/shared\/([A-Za-z0-9_-]{8,40})$/);
  if (req.method === 'GET' && sm) {
    if (limited('shared:' + ip, 120, 600e3)) return sendJson(res, 429, { error: '잠시 후 다시 시도하세요' });
    const h = await db.sharedHand(sm[1]);
    if (!h) return sendJson(res, 404, { error: '공유된 핸드를 찾을 수 없습니다' });
    return sendJson(res, 200, { id: h.id, room: h.room, at: h.at, seat: h.seat, by: h.username, hand: mask(h.data, h.seat) });
  }

  if (route === 'POST /api/signup') {
    if (limited('signup:' + ip, 5, 3600e3)) return sendJson(res, 429, { error: '잠시 후 다시 시도하세요' });
    const username = String(body.username || '').trim(), password = body.password;
    if (!USER_RE.test(username)) return sendJson(res, 400, { error: '아이디는 2~12자 (한글·영문·숫자·_)' });
    if (!pwOk(password)) return sendJson(res, 400, { error: '비밀번호는 6자 이상' });
    const r = await db.createUser(username, password);
    if (r.error) return sendJson(res, 409, { error: r.error });
    const token = await db.createSession(r.user.id);
    log('signup', username);
    return sendJson(res, 200, { token, user: r.user });
  }
  if (route === 'POST /api/login') {
    const username = String(body.username || '').trim();
    if (limited('login:' + ip, 30, 600e3) || limited('login:' + username.toLowerCase(), 10, 600e3)) return sendJson(res, 429, { error: '로그인 시도가 너무 많습니다. 10분 후 다시 시도하세요' });
    if (!username || typeof body.password !== 'string') return sendJson(res, 400, { error: '아이디와 비밀번호를 입력하세요' });
    const user = await db.verifyUser(username, body.password);
    if (!user) return sendJson(res, 401, { error: '아이디 또는 비밀번호가 맞지 않습니다' });
    const token = await db.createSession(user.id);
    return sendJson(res, 200, { token, user });
  }
  if (route === 'POST /api/logout') { if (bearer) await db.deleteSession(bearer); return sendJson(res, 200, { ok: true }); }

  const user = await auth();
  if (!user) return sendJson(res, 401, { error: '로그인이 필요합니다' });
  if (route === 'GET /api/me') return sendJson(res, 200, { user, bank: await db.bank(user.id) });
  if (route === 'GET /api/bank') return sendJson(res, 200, Object.assign(await db.bank(user.id), { history: await db.bankHistory(user.id, 40) }));
  if (route === 'POST /api/bonus') {
    const bal = await db.claimBonus(user.id);
    if (bal == null) return sendJson(res, 409, { error: '오늘은 이미 받았어요. 내일 다시 받을 수 있어요' });
    for (const room of rooms.values()) room.seats.forEach((s, pid) => { if (s && s.userId === user.id) bankMsg(room, pid, bal); });
    return sendJson(res, 200, { bankroll: bal });
  }
  if (route === 'POST /api/password') {
    if (limited('pw:' + user.id, 10, 600e3)) return sendJson(res, 429, { error: '잠시 후 다시 시도하세요' });
    if (!pwOk(body.newPassword)) return sendJson(res, 400, { error: '새 비밀번호는 6자 이상' });
    if (!(await db.changePassword(user.id, String(body.oldPassword || ''), body.newPassword))) return sendJson(res, 401, { error: '현재 비밀번호가 맞지 않습니다' });
    const token = await db.createSession(user.id);
    return sendJson(res, 200, { token, user });
  }
  if (route === 'POST /api/delete-account') {
    if (limited('del:' + user.id, 5, 600e3)) return sendJson(res, 429, { error: '잠시 후 다시 시도하세요' });
    if (!(await db.verifyUser(user.username, String(body.password || '')))) return sendJson(res, 401, { error: '비밀번호가 맞지 않습니다' });
    await db.deleteUser(user.id);
    for (const room of rooms.values()) for (const s of room.seats) if (s && s.userId === user.id) s.userId = null;
    log('delete account', user.username);
    return sendJson(res, 200, { ok: true });
  }
  if (route === 'GET /api/stats') return sendJson(res, 200, Object.assign(await db.stats(user.id), { rivals: await db.rivals(user.id), bank: await db.bank(user.id) }));
  if (req.method === 'GET' && url === '/api/hands') {
    const qs = new URL(req.url, 'http://x').searchParams;
    if (qs.get('full') === '1') {
      // 리크 분석용: 최근 핸드 원본 (내 카드 + 공개된 카드만)
      const rows = await db.handsFull(user.id, num(qs.get('limit'), 1, 200, 100));
      return sendJson(res, 200, { hands: rows.map((h) => ({ id: h.id, room: h.room, at: h.at, seat: h.seat, hand: mask(h.data, h.seat) })) });
    }
    const limit = num(qs.get('limit'), 1, 100, 30), before = qs.get('before') ? num(qs.get('before'), 1, Number.MAX_SAFE_INTEGER, null) : null;
    return sendJson(res, 200, { hands: await db.history(user.id, limit, before) });
  }
  const m = url.match(/^\/api\/hands\/(\d{1,15})$/);
  if (req.method === 'GET' && m) {
    const h = await db.hand(user.id, Number(m[1]));
    if (!h) return sendJson(res, 404, { error: '기록이 없습니다' });
    // 내 카드와 쇼다운에서 공개된 카드만
    return sendJson(res, 200, { id: h.id, room: h.room, at: h.at, seat: h.seat, hand: mask(h.data, h.seat) });
  }
  const shm = url.match(/^\/api\/hands\/(\d{1,15})\/share$/);
  if (req.method === 'POST' && shm) {
    if (limited('share:' + user.id, 60, 600e3)) return sendJson(res, 429, { error: '잠시 후 다시 시도하세요' });
    const tk = await db.createShare(user.id, Number(shm[1]));
    if (!tk) return sendJson(res, 404, { error: '기록이 없습니다' });
    return sendJson(res, 200, { token: tk });
  }
  if (route === 'GET /api/leaderboard') return sendJson(res, 200, { rows: await db.leaderboard(20), rich: await db.richList() });
  return sendJson(res, 404, { error: '없는 API' });
}

/* ───────── WebSocket ───────── */
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4096 });
wss.on('connection', (ws) => {
  ws.alive = true;
  ws.on('pong', () => (ws.alive = true));
  ws.on('message', (data) => {
    ws.alive = true;
    let msg;
    try { msg = JSON.parse(data); } catch (e) { return; }
    if (!msg || typeof msg !== 'object') return;
    const run = () => { try { handle(ws, msg); } catch (e) { log('handle error', e); send(ws, { t: 'error', message: '서버 오류: ' + e.message }); } };
    if (msg.t !== 'join' && msg.t !== 'create') return run();
    // 입장/생성은 비동기 준비: 로그인 토큰 확인 + 메모리에 없는 방은 DB에서 복원
    (async () => {
      msg.user = null;
      if (msg.auth && db) {
        msg.user = await db.userBySession(String(msg.auth)).catch(() => null);
        if (!msg.user) return send(ws, { t: 'error', message: '로그인이 만료되었습니다. 다시 로그인하세요', authExpired: true });
      }
      const code = msg.t === 'join' && String(msg.code || '').toUpperCase().trim();
      if (code && !rooms.has(code)) await loadRoom(code);
      run();
    })();
  });
  ws.on('close', () => detach(ws));
});
// 죽은 연결 정리 + 오래 빈 방 삭제
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.alive) { ws.terminate(); continue; }
    ws.alive = false;
    try { ws.ping(); } catch (e) { /* 무시 */ }
  }
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (!humans(room).some((s) => s.ws) && now - room.lastActive > 30 * 60 * 1000) {
      clearTimer(room);
      rooms.delete(code);
      if (!room.seats.some(Boolean)) { if (db) db.removeRoom(code).catch(() => {}); }
      else flushSave(room); // 메모리에서만 내림 — 저장소에 남아 있어 코드로 다시 열 수 있음
      log('room unloaded', code);
    }
  }
}, 30000).unref();

// 오래된 방 정리 (7일 이상 안 쓴 방)
async function cleanup() {
  if (!db) return;
  try {
    // 지우기 전에 남아 있던 회원 칩을 보유 금액으로 돌려줌
    for (const d of await db.expiringRooms(7)) {
      if (rooms.has(d.code) || !d.game) continue;
      const g = d.game;
      (d.seats || []).forEach((s, pid) => {
        const p = g.players && g.players[pid];
        if (s && s.userId && s.funded && p) db.credit(s.userId, p.stack + (g.handOver ? 0 : p.total || 0), '방 만료 정산', d.code).catch(() => {});
      });
    }
    const n = await db.cleanup(7);
    if (n) log('오래된 방·세션 정리', n);
  } catch (e) { log('정리 실패', e.message); }
}
setInterval(cleanup, 6 * 3600 * 1000).unref();

// 종료 신호(배포·슬립) → 저장 마저 하고 종료
let stopping = false;
async function shutdown(sig) {
  if (stopping) return;
  stopping = true;
  log(sig, '— 방 상태 저장 후 종료');
  try { await flushAll(); if (db) await db.close(); } catch (e) { log('종료 중 오류', e.message); }
  process.exit(0);
}

if (require.main === module) {
  DB.connect().then((repo) => {
    setDb(repo);
    cleanup();
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
    server.listen(PORT, () => log(`홀덤 서버 http://localhost:${PORT}  (온라인: /online.html)`));
  }).catch((e) => { console.error('DB 연결 실패:', e.message); process.exit(1); });
}
module.exports = { server, rooms, wss, setDb, flushAll, restoreRoom, loadRoom, snapshot };
