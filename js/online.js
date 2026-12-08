/* 친구 플레이 클라이언트: 서버가 보내는 플레이어별 화면(viewFor)을 그리고 액션만 전송 */
(function () {
  'use strict';
  const H = window.Holdem;
  const { RANKS, SUITS, SUIT_SYMBOL } = H.Cards;
  const St = H.Strategy;
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const fmt = (x) => (x == null ? '' : Math.round(x).toLocaleString());
  const NAME_KEY = 'holdemOnline.name', SERVER_KEY = 'holdemOnline.server';
  let account = null; // 로그인 사용자 { id, username }
  const STREET_KO = { preflop: '프리플랍', flop: '플랍', turn: '턴', river: '리버', showdown: '쇼다운' };

  /* ───────── 서버 주소 · 계정 (js/net.js) ───────── */
  const Net = window.HoldemNet;
  const serverBase = Net.serverBase;
  const authToken = () => { const a = Net.getAuth(); return a ? a.token : undefined; };
  const wsUrl = (base) => base.replace(/^http/, 'ws') + '/ws';

  /* ───────── 상태 ───────── */
  let ws = null, base = serverBase(), retry = 0, pingT = null;
  let code = null, tokenKey = null, me = null, st = null, joined = false;
  let raiseVal = 0, deadline = null, nextAt = null, tick = null, unreadChat = 0, lastTurnHand = null;
  let bankroll = null, bonusOk = false, spectator = false, pendingJoin = null, roomPw = '';
  let soundOn = localStorage.getItem('holdemOnline.sound') !== '0', blinkT = null, audioCtx = null;

  function setConn(text, cls) { $('conn').textContent = text; $('conn').className = 'conn ' + (cls || ''); }
  function lobbyErr(t) { $('lobbyErr').textContent = t || ''; }

  function connect() {
    if (!base) { setConn('서버 주소 없음', 'bad'); lobbyErr('서버 주소가 설정되지 않았습니다. 아래 "서버 설정"에 서버 주소를 넣어 주세요.'); $('lobby').querySelector('.lobby-server').open = true; return; }
    try { ws = new WebSocket(wsUrl(base)); } catch (e) { setConn('주소 오류', 'bad'); lobbyErr(e.message); return; }
    setConn(retry ? '재연결 중…' : '연결 중…');
    ws.onopen = () => {
      retry = 0;
      setConn('● 연결됨', 'good');
      lobbyErr('');
      if (code) send({ t: 'join', code, token: spectator ? undefined : sessionStorage.getItem(tokenKey) || undefined, name: $('inName').value.trim(), auth: authToken(), spectate: spectator || undefined, password: roomPw || undefined });
      else {
        const room = new URLSearchParams(location.search).get('room');
        if (room) $('inCode').value = room.toUpperCase();
      }
      clearInterval(pingT);
      pingT = setInterval(() => send({ t: 'ping' }), 25000);
    };
    ws.onmessage = (e) => { let m; try { m = JSON.parse(e.data); } catch (err) { return; } onMsg(m); };
    ws.onclose = () => {
      clearInterval(pingT);
      setConn('연결 끊김 — 재연결 중…', 'bad');
      retry++;
      setTimeout(connect, Math.min(10000, 600 * retry));
      if (retry === 3 && !code) lobbyErr('서버에 연결할 수 없습니다. 무료 서버는 처음 깨어나는 데 30초쯤 걸릴 수 있어요.');
    };
  }
  function send(o) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); }

  /* ───────── 메시지 ───────── */
  function onMsg(m) {
    switch (m.t) {
      case 'welcome':
        code = m.code; me = m.you; joined = true; spectator = !!m.spectator;
        if (pendingJoin && pendingJoin.password) roomPw = pendingJoin.password;
        pendingJoin = null;
        tokenKey = 'holdemOnline.token.' + code;
        if (!spectator) sessionStorage.setItem(tokenKey, m.token);
        document.body.classList.toggle('spectating', spectator);
        $('btnSit').classList.toggle('hidden', !spectator);
        try { history.replaceState(null, '', location.pathname + '?room=' + code); } catch (e) { /* 무시 */ }
        $('log').innerHTML = '';
        $('chatList').innerHTML = '';
        $('lobby').classList.add('hidden');
        $('game').classList.remove('hidden');
        $('btnLeave').classList.remove('hidden');
        break;
      case 'state': st = m; me = m.you; onState(); break;
      case 'log': logLine(m.line); break;
      case 'bank': bankroll = m.bankroll; if (m.bonus != null) bonusOk = m.bonus; renderAccount(); if (st) renderTop(); break;
      case 'settle': showSettle(m.rows, m.reason); break;
      case 'chat': chatLine(m.from, m.text); break;
      case 'error':
        if (m.authExpired) { Net.setAuth(null); account = null; renderAccount(); }
        if (m.needPassword && pendingJoin) {
          const pw = prompt('이 방은 비밀번호가 걸려 있어요. 비밀번호:');
          if (pw) { pendingJoin.password = pw; send(pendingJoin); return; }
        }
        if (!joined || m.fatal) {
          lobbyErr(m.message);
          if (m.fatal) { code = null; joined = false; showLobby(); }
        } else flash(m.message);
        break;
      case 'kicked':
        code = null; st = null; joined = false;
        showLobby();
        lobbyErr(m.message || '방에서 나왔습니다');
        break;
    }
  }
  function showLobby() {
    $('lobby').classList.remove('hidden');
    $('game').classList.add('hidden');
    $('btnLeave').classList.add('hidden');
    $('topInfo').textContent = '';
    try { history.replaceState(null, '', location.pathname); } catch (e) { /* 무시 */ }
  }
  function flash(t) {
    const s = $('statusText');
    s.innerHTML = `<span class="log-bad">⚠ ${esc(t)}</span>`;
    setTimeout(renderStatus, 2500);
  }

  const WS = window.WorkSkin && window.WorkSkin.on ? window.WorkSkin : null;
  const W = WS ? WS.wt : (x) => x;
  function logLine(l) {
    const el = document.createElement('div');
    el.className = 'log-line ' + (l.cls || '');
    el.textContent = W(l.text);
    const box = $('log');
    box.appendChild(el);
    while (box.childNodes.length > 400) box.removeChild(box.firstChild);
    $('tab-log').scrollTop = $('tab-log').scrollHeight;
  }
  function chatLine(from, text) {
    const el = document.createElement('div');
    el.className = 'chat-line';
    el.innerHTML = `<b>${esc(from)}</b> ${esc(text)}`;
    $('chatList').appendChild(el);
    $('chatList').scrollTop = $('chatList').scrollHeight;
    if ($('tab-chat').classList.contains('hidden')) { unreadChat++; $('chatBadge').textContent = unreadChat; $('chatBadge').classList.remove('hidden'); }
  }

  /* ───────── 렌더 ───────── */
  const isHost = () => st && st.host === me;
  const view = () => st && st.view;
  const myP = () => view() && view().players[me];
  const myTurn = () => { const v = view(); return !!(v && !v.handOver && !v.runoutPending && v.toAct === me && v.legal); };

  function onState() {
    deadline = st.timeLeft != null ? Date.now() + st.timeLeft : null;
    nextAt = st.nextIn != null ? Date.now() + st.nextIn : null;
    document.body.classList.toggle('is-host', isHost());
    $('roomCode').textContent = $('roomCode2').textContent = st.code;
    const started = st.started && st.view;
    $('roomPanel').classList.toggle('hidden', !!started);
    $('tableWrap').classList.toggle('hidden', !started);
    $('sheetView').classList.toggle('hidden', !started);
    $('actionBar').classList.toggle('hidden', !started || spectator);
    if (!started) renderRoom();
    else {
      const v = view();
      if (myTurn() && lastTurnHand !== v.handNo + ':' + v.actions.length) {
        lastTurnHand = v.handNo + ':' + v.actions.length;
        const L = v.legal;
        if (v.street === 'preflop') raiseVal = v.currentBet <= v.bb ? Math.round(2.5 * v.bb) : v.currentBet * 3;
        else raiseVal = v.currentBet === 0 ? Math.round(v.pot * 0.66) : v.currentBet * 3;
        raiseVal = Math.max(L.minTo, Math.min(L.maxTo, raiseVal));
        if (navigator.vibrate && !WS) try { navigator.vibrate(80); } catch (e) { /* 무시 */ }
        alertTurn();
      }
      renderTable();
      renderActionBar();
    }
    renderTop();
    renderPeople();
    if (WS) for (const id of ['peopleList', 'lobbySeats']) $(id).innerHTML = W($(id).innerHTML);
    clearInterval(tick);
    if (deadline || nextAt) tick = setInterval(() => { renderStatus(); renderTimerBar(); }, 250);
    if (!blinkT) document.title = WS ? (myTurn() ? '* ' : '') + 'Q4_실적취합_v3 - 스프레드시트' : myTurn() ? '▶ 내 차례 — 홀덤' : '홀덤 트레이너 · 친구와 플레이';
    if (!myTurn()) stopBlink();
  }

  /* ───────── 내 차례 알림: 소리 + (다른 탭 보는 중이면) 탭 제목 깜빡임 ───────── */
  function beep() {
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      const o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.type = 'sine'; o.frequency.value = 880;
      g.gain.setValueAtTime(0.0001, audioCtx.currentTime);
      g.gain.exponentialRampToValueAtTime(0.12, audioCtx.currentTime + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + 0.25);
      o.connect(g).connect(audioCtx.destination);
      o.start(); o.stop(audioCtx.currentTime + 0.26);
    } catch (e) { /* 소리 못 냄 */ }
  }
  function stopBlink() { if (blinkT) { clearInterval(blinkT); blinkT = null; } }
  function alertTurn() {
    if (soundOn && !WS) beep();
    if (document.hidden && !blinkT) {
      let on = false;
      const a = WS ? '* Q4_실적취합_v3 - 스프레드시트' : '▶ 내 차례!', b = WS ? 'Q4_실적취합_v3 - 스프레드시트' : '홀덤 트레이너';
      blinkT = setInterval(() => { document.title = (on = !on) ? a : b; if (!document.hidden || !myTurn()) { stopBlink(); if (st) onState(); } }, 900);
    }
  }
  const renderSound = () => { $('btnSound').textContent = soundOn ? '🔔' : '🔕'; $('btnSound').title = soundOn ? '내 차례 알림 소리 켜짐' : '알림 소리 꺼짐'; };
  $('btnSound').onclick = () => { soundOn = !soundOn; localStorage.setItem('holdemOnline.sound', soundOn ? '1' : '0'); renderSound(); if (soundOn) beep(); };
  renderSound();
  if (WS) $('btnSound').classList.add('hidden');

  /* ───────── 정산표 ───────── */
  function ledgerHTML(rows) {
    if (!rows || !rows.length) return '';
    const sorted = rows.slice().sort((x, y) => (x.place && y.place ? x.place - y.place : y.net - x.net));
    return `<table class="ledger"><tr><th>이름</th><th>바이인</th><th>현재</th><th>손익</th></tr>${sorted.map((r) => `<tr class="${r.pid === me ? 'me' : ''}">
      <td>${r.place ? r.place + '위 ' : ''}${esc(r.name)}${r.member ? ' <span class="member">✓</span>' : r.bot ? ' <span class="muted small">봇</span>' : ''}</td>
      <td>${fmt(r.invested)}</td><td>${fmt(r.stack)}</td><td class="${r.net > 0 ? 'pos-net' : r.net < 0 ? 'neg-net' : ''}">${r.net > 0 ? '+' : ''}${fmt(r.net)}</td></tr>`).join('')}</table>`;
  }
  function showSettle(rows, reason) {
    $('settleTitle').textContent = W('정산표 — ' + (reason || '게임 종료'));
    const mine = rows.find((r) => r.pid === me);
    $('settleBody').innerHTML = W(ledgerHTML(rows)) + (mine && mine.member ? `<p class="small">${W(`남은 칩 ${fmt(mine.stack)}이 보유 금액으로 돌아갔어요.`)}</p>` : '');
    if (!$('settleDlg').open) $('settleDlg').showModal();
  }
  $('settleClose').onclick = () => $('settleDlg').close();

  function renderTop() {
    const v = view();
    $('topInfo').innerHTML = W((WS ? '문서' : '방') + ` <b>${esc(st.code)}</b>${st.locked ? ' 🔒' : ''}` + (v && v.handNo ? ` · 핸드 <b>#${v.handNo}</b> · 블라인드 <b>${fmt(v.sb)}/${fmt(v.bb)}</b>${v.ante ? ` · 앤티 ${fmt(v.ante)}` : ''}` : ' · 대기 중')
      + (account && bankroll != null && !spectator ? ` · 보유 <b>${fmt(bankroll)}</b>` : '') + (spectator ? ' · <b>관전 중</b>' : '') + (st.spectators ? ` · 관전 ${st.spectators}명` : ''));
  }

  function profBadge(s) {
    if (!s || !s.isBot) return '';
    const pr = St.PROFILES[s.profile] || St.PROFILES.gto;
    return `<span class="prof prof-${pr.id}" title="${esc(pr.desc)}">${pr.short}</span>`;
  }
  function seatState(s) {
    if (s.isBot) return '봇';
    if (s.left) return '나가는 중';
    if (!s.connected) return '<span class="log-bad">연결 끊김</span>';
    if (s.away) return '자리 비움';
    return '<span class="log-good">접속</span>';
  }

  function renderRoom() {
    const f = $('setForm');
    const S = st.settings;
    for (const k of ['mode', 'sb', 'bb', 'ante', 'stack', 'levelHands', 'actionTime', 'botDelay']) {
      if (document.activeElement !== f[k]) f[k].value = S[k];
      f[k].disabled = !isHost();
    }
    $('hostNote').textContent = isHost() ? '(방장)' : '(방장만 변경 가능)';
    $('lobbySeats').innerHTML = st.seats.map((s, i) => s ? `<div class="lseat ${i === me ? 'me' : ''}">
      <span>${i === st.host ? '👑 ' : ''}${esc(s.name)}${s.member ? '<span class="member" title="회원">✓</span>' : ''} ${profBadge(s)}</span><span class="muted small">${seatState(s)}</span>
      ${isHost() && i !== me ? `<button class="small-btn" data-kick="${i}">내보내기</button>` : ''}</div>` : '').join('');
    const n = st.seats.filter(Boolean).length;
    $('waitNote').textContent = st.status || (isHost() ? (n < 2 ? '친구를 초대하거나 봇을 추가하세요 (2명 이상)' : `${n}명 준비됨`) : '방장이 시작하기를 기다리는 중…');
    $('btnStart').disabled = n < 2;
  }

  function renderPeople() {
    const v = view();
    $('peopleList').innerHTML = st.seats.map((s, i) => {
      if (!s) return '';
      const p = v && v.players[i];
      return `<div class="lseat ${i === me ? 'me' : ''}"><span>${i === st.host ? '👑 ' : ''}${esc(s.name)}${s.member ? '<span class="member" title="회원">✓</span>' : ''} ${profBadge(s)}</span>
        <span class="muted small">${p && !p.out ? fmt(p.stack) + ' · ' : ''}${seatState(s)}</span>
        ${isHost() && i !== me ? `<button class="small-btn" data-kick="${i}">내보내기</button>` : ''}</div>`;
    }).join('');
    $('ledgerBox').innerHTML = st.ledger ? `<h4 class="ledger-h">정산표</h4>${ledgerHTML(st.ledger)}` : '';
  }

  function cardHTML(c, extra) {
    if (c === undefined) return '<div class="card slot"></div>';
    if (c === null) return '<div class="card back"></div>';
    const r = RANKS[c >> 2], s = SUITS[c & 3];
    return `<div class="card ${s} ${extra || ''}"><span>${r === 'T' ? '10' : r}</span><span class="s">${SUIT_SYMBOL[s]}</span></div>`;
  }

  function renderTable() {
    const v = view();
    const n = v.players.length;
    // 빈 자리는 그리지 않고, 앉은 사람만 원형 배치 (나를 아래쪽)
    const seated = v.players.filter((p) => st.seats[p.id]);
    const k = seated.length;
    const myIdx = Math.max(0, seated.findIndex((p) => p.id === me));
    const winners = new Set();
    if (v.handOver && v.result) for (const pot of v.result.pots) for (const id of pot.winners) winners.add(id);
    let html = '';
    seated.forEach((p, idx) => {
      const s = st.seats[p.id];
      const rel = (idx - myIdx + k) % k;
      const ang = Math.PI / 2 + (rel * 2 * Math.PI) / k;
      const cos = Math.cos(ang), sin = Math.sin(ang);
      const x = 50 + 43 * cos, y = 50 + 39 * sin;
      const cls = ['seat'];
      if (p.id === me) cls.push('me');
      if (p.out || (p.stack === 0 && !p.inHand)) cls.push('out');
      else if (p.inHand && p.folded) cls.push('folded');
      if (!v.handOver && v.toAct === p.id && !v.runoutPending) cls.push('active');
      if (winners.has(p.id)) cls.push('winner');
      let cards = '';
      if (p.inHand && p.cards.length && (!p.folded || p.id === me)) cards = p.cards.map((c) => cardHTML(c)).join('');
      let tag = '';
      if (p.lastAction && p.inHand) {
        const la = p.lastAction;
        const t = { fold: '폴드', check: '체크', call: '콜', bet: '벳', raise: '레이즈', allin: '올인' }[la.type] || '';
        tag = `<div class="tag ${la.type}">${t}${la.type === 'bet' || la.type === 'raise' ? ' ' + fmt(la.to) : ''}</div>`;
      }
      const status = !s.isBot && !s.connected ? '<div class="thinking log-bad">연결 끊김</div>' : s.away ? '<div class="thinking">자리 비움</div>'
        : !v.handOver && v.toAct === p.id && !v.runoutPending ? `<div class="thinking">${p.id === me ? '내 차례' : '생각 중…'}</div>` : '';
      const hn = p.shown && p.handName ? `<div class="hand-name">${esc(p.handName)}</div>` : '';
      const timer = !v.handOver && v.toAct === p.id && deadline && !s.isBot ? `<div class="timer-bar" data-timer="1"></div>` : '';
      const net = v.handOver && p.inHand && p.won != null ? p.won - p.total : 0;
      html += `<div class="${cls.join(' ')}" style="left:${x}%;top:${y}%">
        <div class="hole">${cards}</div>
        <div class="plate">${tag}
          <div class="name">${esc(p.name)}${p.posLabel && p.inHand ? `<span class="pos">${p.posLabel}</span>` : ''}${profBadge(s)}</div>
          <div class="stack">${p.out ? (p.place ? p.place + '위' : 'OUT') : fmt(p.stack)}${v.handOver && p.inHand && net ? ` <span class="${net > 0 ? 'pos-net' : 'neg-net'}">${net > 0 ? '+' : ''}${fmt(net)}</span>` : ''}</div>
          ${hn}${status}${timer}
        </div></div>`;
      if (p.bet > 0) html += `<div class="bet-chip" style="left:${50 + 30 * cos}%;top:${50 + 28 * sin}%">${fmt(p.bet)}</div>`;
      if (p.id === v.button && v.handNo > 0) {
        const a2 = ang + 0.22;
        html += `<div class="dealer-btn" style="left:${50 + 33 * Math.cos(a2)}%;top:${50 + 29 * Math.sin(a2)}%">D</div>`;
      }
    });
    $('seats').innerHTML = html;
    if (WS) {
      const mp = myP();
      $('sheetView').innerHTML = WS.gameSheet(v, {
        me, fmt, skip: (p) => !st.seats[p.id], name: (p) => W(p.name),
        net: (p) => (v.handOver && p.inHand && p.won != null ? p.won - p.total : 0),
        tag: (p) => (st.seats[p.id] && st.seats[p.id].isBot ? ' · 담당' : ''),
        note: (p) => { const s = st.seats[p.id]; return !s ? '' : !s.isBot && !s.connected ? '연결 끊김' : s.away ? '자리 비움' : ''; },
        toCall: myTurn() ? v.legal.toCall : null,
        formula: myTurn() ? `=결재대기(합계 ${fmt(v.pot)}, 요청 ${fmt(v.legal.toCall)}, 잔액 ${fmt(mp.stack)})` : v.handOver ? '=정산완료()' : '=처리중()',
      });
      WS.status(myTurn() ? '입력' : v.handOver ? '준비' : '계산 중…', `개수: ${v.players.filter((p) => p.inHand).length}  합계: ${mp ? fmt(mp.stack) : 0}`);
    }
    renderTimerBar();
    let b = '';
    for (let i = 0; i < 5; i++) b += cardHTML(v.board[i]);
    $('board').innerHTML = b;
    $('streetLabel').textContent = v.handNo ? (v.handOver ? '핸드 종료' : STREET_KO[v.street] || '') : '';
    const bets = v.players.reduce((s, p) => s + p.bet, 0);
    $('pot').innerHTML = v.handOver && v.result ? `팟 ${fmt(v.result.pots.reduce((s, p) => s + p.amount, 0))}`
      : `팟 ${fmt(v.pot - bets)}${bets ? `<span class="side-pots">베팅 포함 ${fmt(v.pot)}</span>` : ''}`;
    const banner = $('banner');
    if (v.handOver && v.result) {
      const lines = v.result.pots.map((pt) => `${esc(pt.winners.map((id) => v.players[id].name).join(' · '))} +${fmt(pt.amount)}${pt.handName ? ` — ${esc(pt.handName)}` : ''}`);
      if (v.gameOver) { const w = v.players.find((p) => !p.out && st.seats[p.id]); lines.push(`🏁 우승 ${esc(w ? w.name : '')}`); }
      banner.innerHTML = lines.join('<br>');
      banner.classList.remove('hidden');
    } else banner.classList.add('hidden');
  }
  function renderTimerBar() {
    const el = document.querySelector('[data-timer]');
    if (!el || !deadline || !st) return;
    const total = (st.settings.actionTime || 30) * 1000;
    el.style.width = Math.max(0, Math.min(100, ((deadline - Date.now()) / total) * 100)) + '%';
  }

  function presetList(L) {
    const v = view(), out = [];
    if (v.street === 'preflop') {
      if (v.currentBet <= v.bb) for (const x of [2, 2.5, 3, 4]) out.push([x + 'BB', Math.round(x * v.bb)]);
      else for (const x of [2.5, 3, 4]) out.push([x + 'x', Math.round(v.currentBet * x)]);
    } else for (const [lab, f] of [['33%', 0.33], ['50%', 0.5], ['75%', 0.75], ['팟', 1]]) out.push([lab, Math.round(v.currentBet === 0 ? v.pot * f : v.currentBet + f * (v.pot + L.toCall))]);
    return out.map(([l, x]) => [l, Math.max(L.minTo, Math.min(L.maxTo, x))]);
  }

  function renderActionBar() {
    const v = view(), p = myP();
    const mine = myTurn();
    const over = v.handOver || !v.handNo;
    const needRebuy = st.needsRebuy;
    const away = st.seats[me] && st.seats[me].away;
    $('controls').classList.toggle('hidden', over && !mine);
    $('nextRow').classList.toggle('hidden', !(needRebuy || away || over));
    $('btnRebuy').classList.toggle('hidden', !needRebuy);
    $('btnRebuy').textContent = `리바이 (+${fmt(st.settings.stack)})`;
    $('btnBack').classList.toggle('hidden', !away);
    $('btnAway').classList.toggle('hidden', !!away || needRebuy || !p || p.out);
    $('btnShow').classList.toggle('hidden', !(v.handOver && p && p.inHand && !p.shown && p.cards.length === 2 && p.cards[0] != null));
    if (needRebuy) $('btnRebuy').textContent = W(account ? `바이인 (보유 금액에서 ${fmt(st.settings.stack)})` : `리바이 (+${fmt(st.settings.stack)})`);
    renderStatus();
    for (const id of ['btnFold', 'btnCall', 'btnRaise', 'btnAllin']) { $(id).disabled = !mine; $(id).classList.remove('suggest'); }
    if (!mine) { $('presets').innerHTML = ''; $('raiseSlider').disabled = $('raiseInput').disabled = true; return; }
    const L = v.legal;
    $('btnFold').disabled = L.toCall === 0;
    $('btnCall').innerHTML = W(L.toCall > 0 ? `콜 ${fmt(L.toCall)}` : '체크') + ' <kbd>C</kbd>';
    raiseVal = Math.max(L.minTo, Math.min(L.maxTo, raiseVal));
    $('btnRaise').disabled = !L.canRaise;
    $('btnAllin').disabled = !L.canRaise && L.toCall === 0;
    $('btnAllin').innerHTML = W(`올인 ${fmt(L.maxTo)}`) + ' <kbd>A</kbd>';
    $('btnRaise').innerHTML = W(raiseVal >= L.maxTo ? '올인' : `${L.isBet ? '벳' : '레이즈'} ${fmt(raiseVal)}`) + ' <kbd>R</kbd>';
    const sl = $('raiseSlider'), inp = $('raiseInput');
    sl.disabled = inp.disabled = !L.canRaise;
    sl.min = inp.min = L.minTo; sl.max = inp.max = L.maxTo; sl.step = 1;
    sl.value = raiseVal;
    if (document.activeElement !== inp) inp.value = raiseVal;
    $('presets').innerHTML = L.canRaise ? presetList(L).map(([l, x]) => `<button data-v="${x}">${l}</button>`).join('') : '';
  }

  function renderStatus() {
    if (!st) return;
    const v = view();
    let s = '';
    const secs = (t) => Math.max(0, Math.ceil((t - Date.now()) / 1000));
    if (!v) s = '';
    else if (v.gameOver) s = '<b>게임 종료</b>' + (isHost() ? ' — 참가자 탭에서 대기실로 돌아가 새 게임을 시작하세요' : '');
    else if (st.status) s = esc(st.status);
    else if (st.needsRebuy) s = '<b>칩을 모두 잃었습니다.</b> 리바이하면 다음 핸드부터 참여합니다';
    else if (v.handOver) s = `핸드 종료${nextAt ? ` — ${secs(nextAt)}초 후 다음 핸드` : ''}`;
    else if (v.runoutPending) s = '올인 — 보드 오픈 중…';
    else if (myTurn()) {
      const L = v.legal, p = myP();
      s = `<b>내 차례</b> · ${L.toCall ? `콜 ${fmt(L.toCall)}` : '체크 가능'} · 팟 ${fmt(v.pot)} · 내 스택 ${fmt(p.stack)}${deadline ? ` · ⏱ ${secs(deadline)}초` : ''}`;
    } else {
      const p = v.players[v.toAct];
      s = p ? `${esc(p.name)}(${p.posLabel}) 차례${deadline ? ` · ${secs(deadline)}초` : ''}` : '';
      const mp = myP();
      if (mp && mp.inHand && mp.folded) s += ' · 이번 핸드는 폴드했습니다';
      if (mp && !mp.inHand && !mp.out) s += ' · 다음 핸드부터 참여';
    }
    $('statusText').innerHTML = W(s);
  }

  /* ───────── 입력 ───────── */
  function act(type, amount) {
    if (!myTurn()) return;
    const L = view().legal;
    if (type === 'raise' && amount >= L.maxTo) type = 'allin';
    send({ t: 'act', type, amount });
    // 중복 클릭 방지: 서버 응답 올 때까지 비활성
    st.view = Object.assign({}, st.view, { legal: null });
    renderActionBar();
  }
  $('btnFold').onclick = () => act('fold');
  $('btnCall').onclick = () => { const L = view().legal; act(L.toCall > 0 ? 'call' : 'check'); };
  $('btnRaise').onclick = () => act('raise', raiseVal);
  $('btnAllin').onclick = () => act('allin');
  $('raiseSlider').oninput = (e) => { raiseVal = +e.target.value; renderActionBar(); };
  $('raiseInput').onchange = (e) => { raiseVal = +e.target.value; renderActionBar(); };
  $('raiseInput').onkeydown = (e) => { if (e.key === 'Enter') { raiseVal = +e.target.value; act('raise', raiseVal); } };
  $('presets').onclick = (e) => { const x = e.target.dataset && e.target.dataset.v; if (x) { raiseVal = +x; renderActionBar(); } };
  $('btnRebuy').onclick = () => send({ t: 'rebuy' });
  $('btnBack').onclick = () => send({ t: 'back' });
  $('btnAway').onclick = () => send({ t: 'away' });
  $('btnShow').onclick = () => { send({ t: 'show' }); $('btnShow').classList.add('hidden'); };
  document.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
    if (!myTurn()) return;
    const L = view().legal, k = e.key.toLowerCase();
    if (k === 'f' && L.toCall > 0) act('fold');
    else if (k === 'c' || k === 'x') act(L.toCall > 0 ? 'call' : 'check');
    else if (k === 'r' && L.canRaise) act('raise', raiseVal);
    else if (k === 'a') act('allin');
  });

  $('inName').value = localStorage.getItem(NAME_KEY) || '';
  const nameOk = () => {
    if (account) return account.username;
    const n = $('inName').value.trim();
    if (!n) { lobbyErr('이름을 입력하세요'); $('inName').focus(); return null; }
    localStorage.setItem(NAME_KEY, n);
    return n;
  };
  $('btnCreate').onclick = () => { const n = nameOk(); if (n) { roomPw = ''; send({ t: 'create', name: n, auth: authToken() }); } };
  const join = () => {
    const n = nameOk();
    const c = $('inCode').value.trim().toUpperCase();
    if (!n) return;
    if (c.length !== 5) { lobbyErr('코드 5자리를 입력하세요'); return; }
    code = c; tokenKey = 'holdemOnline.token.' + c;
    pendingJoin = { t: 'join', code: c, name: n, token: sessionStorage.getItem(tokenKey) || undefined, auth: authToken() };
    send(pendingJoin);
    code = null; // welcome 받을 때 확정
  };
  $('btnJoin').onclick = join;
  // 관전: 자리 없이 구경 (이름 없어도 됨)
  $('btnWatch').onclick = () => {
    const c = $('inCode').value.trim().toUpperCase();
    if (c.length !== 5) { lobbyErr('코드 5자리를 입력하세요'); return; }
    pendingJoin = { t: 'join', code: c, name: account ? account.username : $('inName').value.trim(), spectate: true };
    send(pendingJoin);
  };
  $('btnSit').onclick = () => {
    const n = nameOk();
    if (!n || !code) return;
    pendingJoin = { t: 'join', code, name: n, auth: authToken(), password: roomPw || undefined };
    send(pendingJoin);
  };
  const setPw = (id) => { send({ t: 'password', password: $(id).value.trim() }); };
  $('btnRoomPw').onclick = () => setPw('inRoomPw');
  $('btnRoomPw2').onclick = () => setPw('inRoomPw2');
  $('inCode').onkeydown = (e) => { if (e.key === 'Enter') join(); };
  $('btnLeave').onclick = () => {
    if (!confirm('방에서 나갈까요?')) return;
    send({ t: 'leave' });
    if (tokenKey) sessionStorage.removeItem(tokenKey);
    code = null; st = null; joined = false;
    showLobby();
  };
  $('inServer').value = localStorage.getItem(SERVER_KEY) || window.HOLDEM_SERVER || '';
  $('btnServer').onclick = () => {
    const v = $('inServer').value.trim();
    Net.setServer(v);
    base = serverBase();
    initAccount();
    if (ws) { ws.onclose = null; ws.close(); }
    retry = 0;
    connect();
  };

  // 설정 (방장)
  $('setForm').addEventListener('change', () => {
    if (!isHost()) return;
    const f = $('setForm'), s = {};
    for (const k of ['sb', 'bb', 'ante', 'stack', 'levelHands', 'actionTime', 'botDelay']) s[k] = +f[k].value;
    s.mode = f.mode.value;
    send({ t: 'settings', settings: s });
  });
  const profOpts = Object.values(St.PROFILES).map((p) => `<option value="${p.id}">${p.name}</option>`).join('');
  $('botProfile').innerHTML = $('botProfile2').innerHTML = profOpts;
  $('btnAddBot').onclick = () => send({ t: 'addBot', profile: $('botProfile').value });
  $('btnAddBot2').onclick = () => send({ t: 'addBot', profile: $('botProfile2').value });
  $('btnStart').onclick = () => send({ t: 'start' });
  $('btnStop').onclick = () => { if (confirm('게임을 끝내고 대기실로 돌아갈까요? (칩 초기화)')) send({ t: 'stop' }); };
  document.addEventListener('click', (e) => {
    const k = e.target.dataset && e.target.dataset.kick;
    if (k != null && confirm(`${st.seats[+k].name}을(를) 내보낼까요?`)) send({ t: 'kick', pid: +k });
  });
  const inviteLink = () => {
    const u = new URL(location.href);
    u.search = '?room=' + st.code;
    const saved = localStorage.getItem(SERVER_KEY);
    if (saved && saved !== window.HOLDEM_SERVER) u.searchParams.set('server', saved);
    return u.toString();
  };
  const copyLink = (btn) => {
    const link = inviteLink();
    const done = () => { const t = btn.textContent; btn.textContent = '복사됨!'; setTimeout(() => (btn.textContent = t), 1200); };
    if (navigator.clipboard) navigator.clipboard.writeText(link).then(done, () => prompt('초대 링크', link));
    else prompt('초대 링크', link);
  };
  $('btnCopyLink').onclick = () => copyLink($('btnCopyLink'));
  $('btnCopyLink2').onclick = () => copyLink($('btnCopyLink2'));
  if (navigator.share) {
    $('btnShare').classList.remove('hidden');
    $('btnShare').onclick = () => navigator.share({ title: '홀덤 같이 하자', text: `초대 코드 ${st.code}`, url: inviteLink() }).catch(() => {});
  }

  // 채팅 · 탭
  $('chatForm').onsubmit = (e) => { e.preventDefault(); const t = $('chatIn').value.trim(); if (t) send({ t: 'chat', text: t }); $('chatIn').value = ''; };
  $('tabs').onclick = (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    const name = b.dataset.tab;
    document.querySelectorAll('#tabs button').forEach((x) => x.classList.toggle('active', x === b));
    for (const t of ['log', 'chat', 'people']) $('tab-' + t).classList.toggle('hidden', t !== name);
    if (name === 'chat') { unreadChat = 0; $('chatBadge').classList.add('hidden'); $('chatIn').focus(); }
  };

  // 초대 링크로 들어온 경우 이름만 넣으면 바로 입장
  const roomQ = new URLSearchParams(location.search).get('room');
  if (roomQ) {
    $('inCode').value = roomQ.toUpperCase();
    const tok = sessionStorage.getItem('holdemOnline.token.' + roomQ.toUpperCase());
    if (tok) { code = roomQ.toUpperCase(); tokenKey = 'holdemOnline.token.' + code; } // 새로고침 → 같은 자리로 자동 재접속
    else setTimeout(() => ($('inName').value ? $('btnJoin') : $('inName')).focus(), 0);
  }
  /* ───────── 계정 ───────── */
  let acctMode = 'guest';
  function renderAccount() {
    $('acctIn').classList.toggle('hidden', !account);
    $('acctOut').classList.toggle('hidden', !!account);
    if (account) $('acctName').textContent = account.username;
    document.querySelectorAll('#acctTabs button').forEach((b) => b.classList.toggle('on', b.dataset.m === acctMode));
    $('nameRow').classList.toggle('hidden', acctMode !== 'guest');
    $('authRow').classList.toggle('hidden', acctMode === 'guest');
    $('btnAuth').textContent = acctMode === 'signup' ? '가입하고 로그인' : '로그인';
    $('inPw').autocomplete = acctMode === 'signup' ? 'new-password' : 'current-password';
    $('profileLink').classList.toggle('hidden', !account);
    $('acctBank').textContent = bankroll != null ? fmt(bankroll) : '-';
    $('btnBonus').classList.toggle('hidden', !account || !bonusOk);
  }
  $('btnBonus').onclick = async () => {
    try { const d = await Net.api('POST', '/api/bonus'); bankroll = d.bankroll; bonusOk = false; renderAccount(); if (st) renderTop(); }
    catch (e) { lobbyErr(e.message); bonusOk = false; renderAccount(); }
  };
  async function initAccount() {
    const a = Net.getAuth();
    account = a ? a.user : null;
    renderAccount();
    if (a && serverBase()) {
      account = await Net.me();
      if (account && account.bank) { bankroll = account.bank.bankroll; bonusOk = account.bank.bonus; }
      renderAccount();
    }
  }
  $('acctTabs').onclick = (e) => { const b = e.target.closest('button'); if (b) { acctMode = b.dataset.m; lobbyErr(''); renderAccount(); (acctMode === 'guest' ? $('inName') : $('inUser')).focus(); } };
  async function doAuth() {
    const u = $('inUser').value.trim(), pw = $('inPw').value;
    if (!u || !pw) { lobbyErr('아이디와 비밀번호를 입력하세요'); return; }
    $('btnAuth').disabled = true;
    try {
      account = acctMode === 'signup' ? await Net.signup(u, pw) : await Net.login(u, pw);
      $('inPw').value = '';
      lobbyErr('');
      renderAccount();
    } catch (e) { lobbyErr(e.message); }
    $('btnAuth').disabled = false;
  }
  $('btnAuth').onclick = doAuth;
  $('inPw').onkeydown = (e) => { if (e.key === 'Enter') doAuth(); };
  $('btnLogout').onclick = async () => { await Net.logout(); account = null; acctMode = 'guest'; renderAccount(); };
  if (WS) WS.mount();
  $('btnWork').onclick = () => window.WorkSkin && window.WorkSkin.toggle(!WS);
  initAccount();
  connect();
})();
