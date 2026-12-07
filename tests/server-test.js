// node tests/server-test.js — 실시간 서버 통합 테스트 (클라이언트 3명 + 봇 1)
const WebSocket = require('ws');
const { server, rooms, wss, setDb, flushAll } = require('../server/server.js');
const DB = require('../server/db.js');

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log('  ✗ ' + m); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function client(port, name) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const c = { ws, name, state: null, welcome: null, errors: [], logs: [], leaks: 0, kicked: false };
  ws.on('message', (d) => {
    const m = JSON.parse(d);
    if (m.t === 'state') {
      c.state = m;
      if (m.view) for (const p of m.view.players) if (p.id !== m.you && !p.shown && p.cards.some((x) => x !== null)) c.leaks++;
    } else if (m.t === 'welcome') c.welcome = m;
    else if (m.t === 'error') c.errors.push(m.message);
    else if (m.t === 'log') c.logs.push(m.line.text);
    else if (m.t === 'kicked') c.kicked = true;
  });
  c.send = (o) => ws.send(JSON.stringify(o));
  c.open = new Promise((r) => ws.on('open', r));
  return c;
}

(async () => {
  const db = await DB.connect({ DB_DIR: ':memory:' });
  setDb(db);
  await new Promise((r) => server.listen(0, r));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const api = async (method, path, body, token) => {
    const r = await fetch(base + path, { method, headers: Object.assign({ 'content-type': 'application/json' }, token ? { authorization: 'Bearer ' + token } : {}), body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() };
  };
  console.log('▶ 계정 API');
  let r = await api('POST', '/api/signup', { username: '철수', password: 'pw1234' });
  ok(r.status === 200 && r.body.token && r.body.user.username === '철수', '회원가입');
  let tokA = r.body.token;
  r = await api('POST', '/api/signup', { username: '철수', password: 'zzzzzz' });
  ok(r.status === 409, '중복 아이디 거부');
  r = await api('POST', '/api/signup', { username: 'x', password: '1' });
  ok(r.status === 400, '형식 검증');
  r = await api('POST', '/api/login', { username: '철수', password: 'wrong!' });
  ok(r.status === 401, '틀린 비밀번호 거부');
  r = await api('POST', '/api/login', { username: '철수', password: 'pw1234' });
  ok(r.status === 200 && r.body.token !== tokA, '로그인 → 새 세션');
  tokA = r.body.token;
  r = await api('GET', '/api/me', null, tokA);
  ok(r.status === 200 && r.body.user.username === '철수', '/api/me');
  r = await api('GET', '/api/me', null, 'deadbeef');
  ok(r.status === 401, '잘못된 토큰 거부');
  const row = (await db.query('SELECT pass_hash FROM holdem_users')).rows[0];
  ok(row.pass_hash.startsWith('scrypt$') && !row.pass_hash.includes('pw1234'), '비밀번호는 해시로만 저장');
  const tokB = (await api('POST', '/api/signup', { username: '영희', password: 'secret1' })).body.token;

  console.log('▶ 실시간 서버 (포트 ' + port + ')');
  const a = client(port, '철수'); await a.open;
  a.send({ t: 'create', name: '아무거나', auth: tokA });
  await sleep(100);
  ok(a.welcome && a.welcome.code.length === 5, '방 생성');
  const code = a.welcome.code;
  const b = client(port, '영희'), c = client(port, '민수');
  await Promise.all([b.open, c.open]);
  b.send({ t: 'join', code, name: '무시됨', auth: tokB });
  c.send({ t: 'join', code, name: '민수' });
  await sleep(100);
  ok(b.welcome && c.welcome && b.welcome.you !== c.welcome.you, '입장 · 자리 배정');
  ok(a.state.seats[0].name === '철수' && a.state.seats[0].member && a.state.seats.filter((x) => x && x.member).length === 2, '로그인 사용자는 계정 이름 · 회원 표시');
  b.send({ t: 'join', code: 'ZZZZZ', name: 'x' });
  await sleep(50);
  ok(b.errors.some((e) => e.includes('찾을 수 없')), '없는 방 → 오류');

  b.send({ t: 'start' });
  await sleep(50);
  ok(b.errors.some((e) => e.includes('방장')), '방장이 아니면 시작 불가');
  a.send({ t: 'settings', settings: { sb: 10, bb: 20, stack: 1000, actionTime: 30, botDelay: 0 } });
  a.send({ t: 'addBot', profile: 'lag' });
  await sleep(50);
  ok(a.state.seats.filter(Boolean).length === 4, '봇 추가');
  a.send({ t: 'start' });
  await sleep(150);
  ok(a.state.started && a.state.view && a.state.view.handNo === 1, '게임 시작');

  const room = rooms.get(code);
  room.settings.nextDelay = 50;
  const clients = [a, b, c];
  let hands = 0, acts = 0, wrongTurnChecked = false, reconnected = false;
  const total0 = 4000;
  const t0 = Date.now();
  while (hands < 25 && Date.now() - t0 < 60000) {
    await sleep(15);
    const g = room.game;
    if (g.handNo > hands) hands = g.handNo - 1;
    // 칩 보존 (핸드 사이)
    if (g.handOver) {
      const sum = g.players.reduce((s, p) => s + p.stack, 0), inv = g.players.reduce((s, p) => s + p.invested, 0);
      if (sum !== inv) { ok(false, `칩 불일치 ${sum} vs ${inv}`); break; }
      for (const cl of clients) if (cl.state && cl.state.needsRebuy) cl.send({ t: 'rebuy' });
      continue;
    }
    for (const cl of clients) {
      const s = cl.state;
      if (!s || !s.view || !s.view.legal) continue;
      if (s.view.toAct !== s.you || g.toAct !== s.you) continue;
      // 차례 아닌 사람 액션 → 오류 확인 (1회)
      if (!wrongTurnChecked) {
        const other = clients.find((x) => x !== cl);
        other.send({ t: 'act', type: 'call' });
        await sleep(30);
        ok(other.errors.some((e) => e.includes('차례')), '차례 아닌 액션 거부');
        wrongTurnChecked = true;
      }
      const L = s.view.legal;
      const r = Math.random();
      if (r < 0.25 && L.toCall > 0) cl.send({ t: 'act', type: 'fold' });
      else if (r < 0.45 && L.canRaise) cl.send({ t: 'act', type: 'raise', amount: L.minTo });
      else cl.send({ t: 'act', type: L.toCall > 0 ? 'call' : 'check' });
      cl.state = Object.assign({}, s, { view: Object.assign({}, s.view, { legal: null }) });
      acts++;
      // 재접속 테스트: 5핸드 이후 한 번, c 연결을 끊고 토큰으로 다시
      if (!reconnected && g.handNo >= 5) {
        reconnected = true;
        const tok = c.welcome.token, you = c.welcome.you;
        c.ws.close();
        await sleep(80);
        ok(room.seats[you] && !room.seats[you].ws, '끊긴 자리 유지');
        const c2 = client(port, '민수'); await c2.open;
        c2.send({ t: 'join', code, token: tok });
        await sleep(80);
        ok(c2.welcome && c2.welcome.you === you, '토큰으로 같은 자리 재접속');
        clients[2] = c2;
      }
    }
  }
  ok(hands >= 20, `여러 핸드 진행 (${hands}핸드, 사람 액션 ${acts}회)`);
  ok(clients.every((cl) => cl.leaks === 0) && a.leaks === 0 && c.leaks === 0, '다른 사람 홀카드 유출 없음');
  ok(a.logs.some((l) => l.startsWith('핸드 #')), '로그 수신');

  console.log('▶ 핸드 기록 · 통계');
  await sleep(300);
  r = await api('GET', '/api/stats', null, tokA);
  ok(r.status === 200 && r.body.hands >= 10, `통계 핸드 수 (${r.body.hands})`);
  const recent = (await api('GET', '/api/hands?limit=5', null, tokA)).body.hands;
  ok(recent.length === 5 && recent[0].id > recent[4].id && recent[0].cards.length === 2, '최근 핸드 목록');
  const one = (await api('GET', '/api/hands/' + recent[0].id, null, tokA)).body;
  const meP = one.hand.players.find((p) => p.id === one.seat);
  ok(meP && meP.cards && meP.cards.length === 2 && meP.isHuman, '기록: 내 카드 보임');
  ok(one.hand.players.every((p) => p.id === one.seat || p.shown || p.cards === null), '기록: 남의 카드는 쇼다운 공개분만');
  const sumNet = (await db.query('SELECT sum(net) AS s FROM holdem_hand_players WHERE user_id = (SELECT id FROM holdem_users WHERE username = $1)', ['철수'])).rows[0].s;
  ok(Number(sumNet) === r.body.net, '통계 손익 = 핸드 합계');
  const guestHand = (await api('GET', '/api/hands/' + recent[0].id, null, tokB)).body;
  ok(guestHand.hand ? guestHand.seat !== one.seat : true, '다른 사용자는 자기 자리 기준으로만');
  r = await api('GET', '/api/leaderboard', null, tokA);
  ok(r.status === 200 && Array.isArray(r.body.rows), '랭킹');

  console.log('▶ 서버 재시작 후 방 복원');
  {
    const g = room.game;
    const handNo = g.handNo, stacks = g.players.map((p) => p.stack + p.total).join();
    await flushAll();
    // 재시작 흉내: 메모리의 방과 연결을 모두 버림
    for (const rr of rooms.values()) if (rr.timer) clearTimeout(rr.timer);
    rooms.clear();
    for (const cl of [a, b, clients[2]]) cl.ws.removeAllListeners('close');
    const a2 = client(port, '철수'); await a2.open;
    a2.send({ t: 'join', code, token: a.welcome.token });
    await sleep(400);
    const rr = rooms.get(code);
    ok(rr && a2.welcome && a2.welcome.you === a.welcome.you, '같은 코드 · 같은 자리로 복원');
    ok(rr && rr.game.handNo >= handNo && rr.game.players.map((p) => p.stack + p.total).join() === stacks || rr.game.handNo > handNo, '스택 · 핸드 상태 유지');
    const a3 = client(port, '철수'); await a3.open;
    a3.send({ t: 'join', code, auth: tokA });
    await sleep(200);
    ok(a3.welcome && a3.welcome.you === a.welcome.you, '로그인 계정으로 다른 기기에서 자리 되찾기');
    a2.ws.close(); a3.ws.close();
  }

  console.log('▶ 비밀번호 변경 · 탈퇴');
  r = await api('POST', '/api/password', { oldPassword: 'pw1234', newPassword: 'newpw99' }, tokA);
  ok(r.status === 200, '비밀번호 변경');
  ok((await api('GET', '/api/me', null, tokA)).status === 401, '변경 후 기존 세션 만료');
  ok((await api('POST', '/api/login', { username: '철수', password: 'newpw99' })).status === 200, '새 비밀번호로 로그인');
  r = await api('POST', '/api/delete-account', { password: 'secret1' }, tokB);
  ok(r.status === 200 && (await api('POST', '/api/login', { username: '영희', password: 'secret1' })).status === 401, '탈퇴');

  // 채팅 + 퇴장
  a.send({ t: 'chat', text: '안녕 <b>' });
  await sleep(50);
  a.send({ t: 'kick', pid: b.welcome.you });
  await sleep(100);
  ok(b.kicked || room.seats[b.welcome.you] === null || (room.seats[b.welcome.you] && room.seats[b.welcome.you].left), '강퇴');

  for (const cl of clients) cl.ws.close();
  b.ws.close();
  await sleep(50);
  console.log(`\n결과: ${pass} 통과, ${fail} 실패`);
  wss.close(); server.close(); await db.close();
  for (const r of rooms.values()) if (r.timer) clearTimeout(r.timer);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
