/* UI 컨트롤러: 게임 루프 · 렌더링 · 가이드 · 설정 · 차트 · 통계 */
(function () {
  'use strict';
  const H = window.Holdem;
  const { RANKS, SUITS, SUIT_SYMBOL } = H.Cards;
  const St = H.Strategy, Rg = H.Ranges, Ev = H.Evaluator;
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const STORE = 'holdemTrainer.settings.v1';
  const BOT_NAMES = ['나', '민준', '서연', '도윤', '지우', '하준', '서윤', '시우', '하은', '지호'];

  /* ───────── 설정 ───────── */
  function defaultSettings() {
    return {
      numPlayers: 6, humanSeat: 0,
      players: BOT_NAMES.map((name) => ({ name, stack: 10000, profile: 'gto' })),
      sb: 50, bb: 100, ante: 0, bbAnte: false, mode: 'cash', levelHands: 10, autoRebuy: true, buttonSeat: -1,
      uiMode: 'practice', botDelay: 800, actionTimer: 0, autoNext: false, nextDelay: 2500,
      showBotCards: false, unitBB: false, fourColor: true, eqIters: 600,
    };
  }
  function loadSettings() {
    try {
      const s = JSON.parse(localStorage.getItem(STORE) || 'null');
      if (s) {
        const d = defaultSettings();
        const m = Object.assign(d, s);
        while (m.players.length < 10) m.players.push(d.players[m.players.length]);
        return m;
      }
    } catch (e) { /* 무시 */ }
    return defaultSettings();
  }
  const saveSettings = () => { try { localStorage.setItem(STORE, JSON.stringify(S)); } catch (e) { /* 무시 */ } };
  let S = loadSettings();

  /* ───────── 상태 ───────── */
  let game = null;
  let gen = 0;
  let paused = false;
  let humanAdvice = null, guideInfo = null, hintRevealed = false;
  let raiseVal = 0;
  let timerInt = null, timerLeft = 0;
  let stats = null;
  let handLogs = {};
  let recentReads = [];
  let curHandFlags = null;
  let oppStats = {}, oppCountedHand = 0;
  let decisions = [];   // 내 모든 결정 (리크 파인더)
  let graph = [];       // 누적 손익 [{h, bb}]
  let scenario = null;  // 상황 재현 {hand, pos, board, stackBB, repeat}
  const SESSION = 'holdemTrainer.session.v1';
  const Rv = H.Review;
  const WS = window.WorkSkin && window.WorkSkin.on ? window.WorkSkin : null;  // 업무 모드 스킨
  const W = WS ? WS.wt : (x) => x;
  let panicPaused = false;

  const human = () => game && game.players.find((p) => p.isHuman);
  const fmt = (x) => {
    if (x == null) return '';
    if (S.unitBB && game) { const v = x / game.bb; return (Math.round(v * 10) / 10).toLocaleString() + 'BB'; }
    return Math.round(x).toLocaleString();
  };
  const isMyTurn = () => {
    const me = human();
    return !!(game && me && !game.handOver && !game.runoutPending && game.toAct === me.id);
  };

  function schedule(fn, ms) {
    const g = gen;
    setTimeout(() => { if (g === gen && !paused) fn(); }, ms);
  }
  // 일시정지 해제: 멈춰 있던 예약은 gen 으로 무효화하고 다시 진행
  function resume() {
    paused = false;
    gen++;
    $('btnPause').textContent = '일시정지';
    if (!game) return;
    if (game.handOver) { render(); if (S.autoNext && !game.gameOver) schedule(startNext, 600); } else step();
  }

  /* ───────── 카드 HTML ───────── */
  function cardHTML(c, extra) {
    if (c == null) return `<div class="card slot"></div>`;
    if (c === 'back') return `<div class="card back"></div>`;
    const r = RANKS[c >> 2], s = SUITS[c & 3];
    return `<div class="card ${s} ${extra || ''}"><span>${r === 'T' ? '10' : r}</span><span class="s">${SUIT_SYMBOL[s]}</span></div>`;
  }
  function miniCard(c) {
    const r = RANKS[c >> 2], s = SUITS[c & 3];
    return `<span class="mini-card ${s}">${r === 'T' ? '10' : r}${SUIT_SYMBOL[s]}</span>`;
  }
  const cardsText = (cs) => cs.map((c) => (RANKS[c >> 2] === 'T' ? '10' : RANKS[c >> 2]) + SUIT_SYMBOL[SUITS[c & 3]]).join(' ');

  /* ───────── 게임 시작 ───────── */
  function newGame() {
    gen++;
    paused = false;
    $('btnPause').textContent = '일시정지';
    clearTimer();
    clearSession();
    const n = S.numPlayers;
    if (S.humanSeat >= n) S.humanSeat = 0;
    const players = [];
    for (let i = 0; i < n; i++) {
      const pc = S.players[i];
      players.push({ name: pc.name || BOT_NAMES[i] || '봇' + i, stack: Math.max(1, +pc.stack || 10000), isHuman: i === S.humanSeat, profile: pc.profile || 'gto' });
    }
    game = new H.Game({
      players, sb: +S.sb, bb: +S.bb, ante: +S.ante, bbAnte: !!S.bbAnte, mode: S.mode,
      levelHands: +S.levelHands || 10, autoRebuy: !!S.autoRebuy, buttonSeat: +S.buttonSeat,
    });
    game.on(onEvent);
    stats = { hands: 0, netBB: 0, net: 0, vpip: 0, pfr: 0, tbOpp: 0, tb: 0, sawFlop: 0, wtsd: 0, wsd: 0, pre: 0, preMatch: 0, post: 0, postMatch: 0, mistakes: [] };
    handLogs = {};
    recentReads = [];
    oppStats = {}; oppCountedHand = 0;
    decisions = []; graph = [{ h: 0, bb: 0 }];
    $('log').innerHTML = '';
    logLine(0, 'log-hand', `새 게임 — ${n}인 · ${S.mode === 'cash' ? '캐시' : '토너먼트'} · 블라인드 ${S.sb}/${S.bb}${+S.ante ? ' · 앤티 ' + S.ante : ''}`);
    document.body.classList.toggle('four', !!S.fourColor);
    startNext();
  }

  function startNext() {
    gen++;
    clearTimer();
    $('banner').classList.add('hidden');
    const me = human();
    if (me && me.needsRebuy) { render(); return; }
    let opts = {}, isScenario = false;
    if (scenario) {
      try { opts = scenarioOpts(); isScenario = true; }
      catch (e) { logLine(game.handNo, 'log-bad', '상황 연습 설정 오류: ' + e.message); scenario = null; }
    }
    if (!game.startHand(opts)) { render(); return; }
    if (isScenario) logLine(game.handNo, 'log-note', '🎯 상황 연습 핸드 (손익 그래프·통계에서 제외, 리크 분석에는 포함)');
    humanAdvice = null; guideInfo = null; hintRevealed = false; recentReads = [];
    curHandFlags = { inHand: me && me.inHand, scenario: isScenario };
    step();
  }

  function step() {
    clearTimer();
    render();
    if (!game || game.handOver) { if (game && game.handOver) onHandOver(); return; }
    if (paused) return;
    if (game.runoutPending) { schedule(() => { game.dealNextStreet(); step(); }, 1000); return; }
    const p = game.players[game.toAct];
    if (p.isHuman) { beginHumanTurn(p); return; }
    const g = gen;
    schedule(() => {
      if (g !== gen) return;
      const d = St.decide(game, p, { iters: Math.min(+S.eqIters || 500, 500) });
      doAct(p, d.type, d.amount);
    }, +S.botDelay);
  }

  function doAct(p, type, amount) {
    try { game.act(p.id, type, amount); }
    catch (e) { console.error(e); $('statusText').textContent = '⚠ ' + e.message; return; }
    step();
  }

  /* ───────── 사람 차례 ───────── */
  function beginHumanTurn(p) {
    humanAdvice = St.advise(game, p, { iters: +S.eqIters || 600 });
    hintRevealed = S.uiMode === 'guide';
    guideInfo = null;
    if (hintRevealed) {
      guideInfo = H.Guide.analyze(game, p, { iters: +S.eqIters || 600, advice: humanAdvice });
      showTab('guide');
    }
    const L = humanAdvice.L;
    if (S.uiMode === 'guide') raiseVal = humanAdvice.raiseTo;
    else if (game.street === 'preflop') raiseVal = game.currentBet <= game.bb ? Math.round(2.5 * game.bb) : game.currentBet * 3;
    else raiseVal = game.currentBet === 0 ? Math.round(game.pot() * 0.66) : game.currentBet * 3;
    raiseVal = Math.max(L.minTo, Math.min(L.maxTo, raiseVal || L.minTo));
    render();
    if (+S.actionTimer > 0) {
      timerLeft = +S.actionTimer;
      timerInt = setInterval(() => {
        timerLeft--;
        renderStatus();
        if (timerLeft <= 0) { clearTimer(); humanAction(game.legal(p).toCall > 0 ? 'fold' : 'check'); }
      }, 1000);
    }
  }
  function clearTimer() { if (timerInt) clearInterval(timerInt); timerInt = null; }

  function humanAction(type, amount) {
    if (!isMyTurn() || paused) return;
    clearTimer();
    const p = human();
    const L = game.legal(p);
    if (type === 'raise' && amount >= L.maxTo) type = 'allin';
    if (humanAdvice) gradeAction(p, humanAdvice, type, L);
    doAct(p, type, amount);
  }

  // 내 액션이 가이드(차트)와 맞는지 평가 + EV 손실 근사 + 리크용 기록
  function gradeAction(p, adv, type, L) {
    let ev;
    try { ev = Rv.evalDecision(game, p, adv, type, { iters: Math.min(+S.eqIters || 500, 500) }); }
    catch (e) { console.error(e); return; }
    const rec = Rv.decisionRecord(game, p, adv, ev);
    decisions.push(rec);
    if (decisions.length > 3000) decisions.shift();
    const recTxt = recText(adv, L);
    const kindKo = { raise: L.isBet ? '벳/레이즈' : '레이즈', call: L.toCall ? '콜' : '체크', fold: '폴드' }[ev.kind];
    const evTxt = ev.evLoss ? ` · EV 손실 약 ${ev.evLoss.toFixed(1)}BB` : '';
    if (game.street === 'preflop') {
      stats.pre++;
      if (ev.ok) { stats.preMatch++; logLine(game.handNo, 'log-note log-good', `✓ 차트 일치 (${kindKo} ${Math.round(ev.fq * 100)}%)`); }
      else logLine(game.handNo, 'log-note log-bad', `✗ 차트와 다름 — ${rec.hand} @ ${p.posLabel}: 권장 ${recTxt}${evTxt}`);
    } else {
      stats.post++;
      if (ev.ok) stats.postMatch++;
      else logLine(game.handNo, 'log-note log-bad', `△ 가이드와 다름 — 권장 ${recTxt}${ev.eq != null ? ` (에쿼티 ${(ev.eq * 100).toFixed(0)}%${ev.potOdds ? `, 필요 ${(ev.potOdds * 100).toFixed(0)}%` : ''})` : ''}${evTxt}`);
    }
    if (!ev.ok) {
      stats.mistakes.unshift({ handNo: game.handNo, street: Rv.STREET_KO[game.street], hand: rec.hand, pos: p.posLabel, did: kindKo, rec: recTxt, situation: adv.situation, evLoss: ev.evLoss });
      if (stats.mistakes.length > 30) stats.mistakes.pop();
    }
  }

  function recText(adv, L) {
    const parts = [];
    const pctS = (x) => Math.round(x * 100) + '%';
    if (adv.pRaise > 0.005) parts.push(`${adv.raiseTo >= L.maxTo ? '올인' : (L.isBet ? '벳 ' : '레이즈 ') + fmt(adv.raiseTo)} ${pctS(adv.pRaise)}`);
    if (L.toCall > 0) {
      if (adv.pCall > 0.005) parts.push(`콜 ${pctS(adv.pCall)}`);
      if (adv.pFold > 0.005) parts.push(`폴드 ${pctS(adv.pFold)}`);
    } else if (adv.pCall + adv.pFold > 0.005) parts.push(`체크 ${pctS(adv.pCall + adv.pFold)}`);
    return parts.join(' / ');
  }

  /* ───────── 핸드 종료 ───────── */
  function onHandOver() {
    clearTimer();
    const me = human();
    if (oppCountedHand !== game.handNo) {
      oppCountedHand = game.handNo;
      for (const p of game.players) {
        if (!p.inHand) continue;
        const o = (oppStats[p.id] = oppStats[p.id] || { hands: 0, vpip: 0, pfr: 0, aggr: 0, pass: 0 });
        const acts = game.actions.filter((a) => a.pid === p.id && a.type !== 'post');
        const pre = acts.filter((a) => a.street === 'preflop');
        o.hands++;
        if (pre.some((a) => a.type === 'call' || a.isRaise)) o.vpip++;
        if (pre.some((a) => a.isRaise)) o.pfr++;
        for (const a of acts) if (a.street !== 'preflop') { if (a.isRaise) o.aggr++; else if (a.type === 'call') o.pass++; }
      }
    }
    if (curHandFlags && curHandFlags.inHand && !curHandFlags.counted && !curHandFlags.scenario) {
      curHandFlags.counted = true;
      const acts = game.actions.filter((a) => a.pid === me.id);
      const pre = acts.filter((a) => a.street === 'preflop' && a.type !== 'post');
      stats.hands++;
      stats.net += me.net;
      stats.netBB += me.net / game.bb;
      if (pre.some((a) => a.type === 'call' || a.isRaise)) stats.vpip++;
      if (pre.some((a) => a.isRaise)) stats.pfr++;
      if (pre.some((a) => a.raisesBefore === 1)) { stats.tbOpp++; if (pre.some((a) => a.raisesBefore === 1 && a.isRaise)) stats.tb++; }
      const foldRec = acts.find((a) => a.type === 'fold');
      const sawFlop = game.board.length >= 3 && (!foldRec || foldRec.street !== 'preflop') && game.actions.some((a) => a.street !== 'preflop');
      if (sawFlop || (game.board.length >= 3 && !foldRec)) stats.sawFlop++;
      if (game.result.type === 'showdown' && me.shown) { stats.wtsd++; if (me.won > 0) stats.wsd++; }
      graph.push({ h: game.handNo, bb: Math.round(stats.netBB * 10) / 10 });
      if (graph.length > 5000) graph.splice(1, 1);
    }
    saveSession();
    render();
    renderHistory();
    renderStats();
    if (game.gameOver) return;
    if (me && me.needsRebuy) return;
    if (S.autoNext) schedule(startNext, +S.nextDelay);
  }

  /* ───────── 이벤트 → 로그 ───────── */
  function actionText(rec) {
    switch (rec.type) {
      case 'post': return rec.blind === 'ANTE' ? `앤티 ${fmt(rec.amount)}` : `${rec.blind} ${fmt(rec.amount)} 포스트`;
      case 'fold': return '폴드';
      case 'check': return '체크';
      case 'call': return rec.allIn ? `콜 ${fmt(rec.amount)} (올인)` : `콜 ${fmt(rec.amount)}`;
      case 'bet': return rec.allIn ? `올인 벳 ${fmt(rec.to)}` : `벳 ${fmt(rec.to)}`;
      case 'raise': return rec.allIn ? `올인 ${fmt(rec.to)}` : `레이즈 → ${fmt(rec.to)}`;
    }
    return rec.type;
  }
  const STREET_KO = { preflop: '프리플랍', flop: '플랍', turn: '턴', river: '리버', showdown: '쇼다운' };

  function onEvent(ev, g) {
    const hn = g.handNo;
    switch (ev.type) {
      case 'handStart': {
        const me = human();
        logLine(hn, 'log-hand', `핸드 #${hn} · 버튼 ${g.players[g.button].name} · ${fmt(g.sb)}/${fmt(g.bb)}${g.ante ? ' 앤티 ' + fmt(g.ante) : ''}`);
        if (me && me.inHand) logLine(hn, 'log-me', `내 카드: ${cardsText(me.cards)} (${Rg.handClass(me.cards[0], me.cards[1])}) · ${me.posLabel}`);
        break;
      }
      case 'action': {
        const p = ev.player, rec = ev.rec;
        if (rec.type === 'post' && rec.blind === 'ANTE' && !g.cfg.bbAnte) break;
        logLine(hn, p.isHuman ? 'log-me' : '', `${p.name}(${p.posLabel}) ${actionText(rec)}`);
        if (!p.isHuman && rec.type !== 'post' && rec.type !== 'fold') {
          const read = readOf(g, p, rec);
          if (read) {
            recentReads.unshift({ who: `${p.name}(${p.posLabel})`, act: actionText(rec), read });
            if (recentReads.length > 6) recentReads.pop();
            if (S.uiMode === 'guide') logLine(hn, 'log-note', '↳ ' + read);
          }
        }
        break;
      }
      case 'street':
        logLine(hn, 'log-street', `── ${STREET_KO[ev.street]}: ${cardsText(ev.board)}  (팟 ${fmt(g.pot())})`);
        break;
      case 'runout': logLine(hn, 'log-note', '올인 — 남은 보드를 끝까지 오픈합니다'); break;
      case 'refund': logLine(hn, 'log-note', `${g.players[ev.pid].name}에게 콜되지 않은 ${fmt(ev.amount)} 반환`); break;
      case 'handEnd': {
        for (const p of g.players) if (p.shown) logLine(hn, '', `${p.name}: ${cardsText(p.cards)} — ${p.handName}`);
        for (const pot of ev.result.pots) {
          const names = pot.winners.map((id) => g.players[id].name).join(', ');
          logLine(hn, 'log-win', `🏆 ${names} ${fmt(pot.amount)} 획득${pot.handName ? ' (' + pot.handName + ')' : ''}${ev.result.pots.length > 1 ? (pot.index === 0 ? ' [메인팟]' : ` [사이드팟 ${pot.index}]`) : ''}`);
        }
        break;
      }
      case 'level': logLine(hn, 'log-win', `⬆ 블라인드 레벨 ${ev.level + 1}: ${ev.sb}/${ev.bb}${ev.ante ? ' 앤티 ' + ev.ante : ''}`); break;
      case 'eliminated': logLine(hn, 'log-bad', `${ev.player.name} 탈락${ev.place ? ` (${ev.place}위)` : ''}`); break;
      case 'rebuy': logLine(hn, 'log-note', `${ev.player.name} 리바이 +${fmt(ev.amount)}`); break;
      case 'gameOver': logLine(hn, 'log-win', `🏁 게임 종료 — 우승: ${ev.winner.name}`); break;
    }
  }

  // 봇 액션을 초보자용 한 줄 해설로
  function readOf(g, p, rec) {
    if (rec.street === 'preflop') {
      const est = St.estimateRange(g, p);
      return `${p.name}의 추정 레인지: ${est.desc} — 전체 핸드의 약 ${est.pct.toFixed(0)}%`;
    }
    if (rec.isRaise) return `${p.name}가 ${rec.type === 'bet' ? '벳' : '레이즈'} → 강한 핸드나 드로우 비중이 커짐 (블러프 일부 포함)`;
    if (rec.type === 'call') return `${p.name} 콜 → 중간 강도 핸드나 드로우가 많음 (아주 강하면 레이즈했을 가능성)`;
    if (rec.type === 'check') return `${p.name} 체크 → 약하거나 중간 핸드 비중이 큼`;
    return '';
  }

  function logLine(hn, cls, text) {
    (handLogs[hn] = handLogs[hn] || []).push({ cls, text });
    appendLogEl(cls, text);
  }
  function appendLogEl(cls, text) {
    const el = document.createElement('div');
    el.className = 'log-line ' + (cls || '');
    el.textContent = W(text);
    const box = $('log');
    box.appendChild(el);
    while (box.childNodes.length > 600) box.removeChild(box.firstChild);
    const body = $('tab-log');
    body.scrollTop = body.scrollHeight;
  }

  /* ───────── 렌더링 ───────── */
  function render() {
    if (!game) return;
    renderTop();
    if (WS) renderSheet(); else renderTable();
    renderActionBar();
    renderGuide();
  }

  function renderTop() {
    const lvl = game.cfg.mode === 'tournament' ? ` · 레벨 <b>${game.level + 1}</b> (다음 상승까지 ${game.cfg.levelHands - ((game.handNo - 1) % game.cfg.levelHands)}핸드)` : '';
    $('topInfo').innerHTML = `핸드 <b>#${game.handNo}</b> · 블라인드 <b>${game.sb.toLocaleString()}/${game.bb.toLocaleString()}</b>${game.ante ? ` · 앤티 <b>${game.ante.toLocaleString()}</b>${game.cfg.bbAnte ? '(BB)' : ''}` : ''}${lvl}`;
    if (scenario) $('topInfo').innerHTML += ` · <b class="sc-on">${WS ? '가상 분석 적용' : '🎯 상황 연습'}${scenario.repeat ? ' (반복)' : ''}</b>`;
    if (WS) $('topInfo').innerHTML = W($('topInfo').innerHTML);
    $('modePractice').classList.toggle('on', S.uiMode === 'practice');
    $('modeGuide').classList.toggle('on', S.uiMode === 'guide');
  }

  function winnersSet() {
    const set = new Set();
    if (game.handOver && game.result) for (const pot of game.result.pots) for (const id of pot.winners) set.add(id);
    return set;
  }

  function renderTable() {
    const n = game.players.length;
    const me = human();
    const h = me ? me.id : 0;
    const winners = winnersSet();
    const showdown = game.handOver && game.result && game.result.type === 'showdown';
    const hl = new Set();
    if (showdown) for (const id of winners) for (const c of game.players[id].best5 || []) hl.add(c);
    let html = '';
    for (const p of game.players) {
      const rel = (p.id - h + n) % n;
      const ang = Math.PI / 2 + (rel * 2 * Math.PI) / n;
      const cos = Math.cos(ang), sin = Math.sin(ang);
      const x = 50 + 43 * cos, y = 50 + 39 * sin;
      const cls = ['seat'];
      if (p.isHuman) cls.push('me');
      if (p.out) cls.push('out');
      else if (p.inHand && p.folded) cls.push('folded');
      if (!game.handOver && game.toAct === p.id && !game.runoutPending) cls.push('active');
      if (winners.has(p.id)) cls.push('winner');
      let cards = '';
      if (p.inHand && p.cards.length) {
        const faceUp = p.isHuman || p.shown || (S.showBotCards && !p.folded) || (S.showBotCards && game.handOver);
        if (p.folded && !p.isHuman && !S.showBotCards) cards = '';
        else cards = p.cards.map((c) => (faceUp ? cardHTML(c, showdown ? (hl.has(c) ? 'hl' : (p.shown ? 'dim' : '')) : '') : cardHTML('back'))).join('');
      }
      let tag = '';
      if (p.lastAction && p.inHand) {
        const la = p.lastAction;
        const t = { fold: '폴드', check: '체크', call: '콜', bet: '벳', raise: '레이즈', allin: '올인' }[la.type] || '';
        tag = `<div class="tag ${la.type}">${t}${la.type === 'bet' || la.type === 'raise' ? ' ' + fmt(la.to) : ''}</div>`;
      }
      const thinking = !game.handOver && game.toAct === p.id && !p.isHuman && !game.runoutPending ? '<div class="thinking">생각 중…</div>' : '';
      const hn = p.shown && p.handName ? `<div class="hand-name">${esc(p.handName)}</div>` : '';
      const timer = p.isHuman && timerInt ? `<div class="timer-bar" style="width:${(timerLeft / S.actionTimer) * 100}%"></div>` : '';
      html += `<div class="${cls.join(' ')}" style="left:${x}%;top:${y}%">
        <div class="hole">${cards}</div>
        <div class="plate">${tag}
          <div class="name">${esc(p.name)}${p.posLabel && p.inHand ? `<span class="pos">${p.posLabel}</span>` : ''}${!p.isHuman ? `<span class="prof prof-${p.profile}" title="${esc((St.PROFILES[p.profile] || St.PROFILES.gto).desc)}">${(St.PROFILES[p.profile] || St.PROFILES.gto).short}</span>` : ''}</div>
          <div class="stack">${p.out ? (p.place ? p.place + '위' : 'OUT') : fmt(p.stack)}${game.handOver && p.inHand && p.net ? ` <span class="${p.net > 0 ? 'pos-net' : 'neg-net'}">${p.net > 0 ? '+' : ''}${fmt(p.net)}</span>` : ''}</div>
          ${hn}${thinking}${timer}
        </div></div>`;
      if (p.bet > 0) html += `<div class="bet-chip" style="left:${50 + 30 * cos}%;top:${50 + 28 * sin}%">${fmt(p.bet)}</div>`;
      if (p.id === game.button && game.handNo > 0) {
        const a2 = ang + 0.22;
        html += `<div class="dealer-btn" style="left:${50 + 33 * Math.cos(a2)}%;top:${50 + 29 * Math.sin(a2)}%">D</div>`;
      }
    }
    $('seats').innerHTML = html;

    // 보드
    let b = '';
    for (let i = 0; i < 5; i++) {
      const c = game.board[i];
      b += c == null ? cardHTML(null) : cardHTML(c, showdown ? (hl.has(c) ? 'hl' : 'dim') : '');
    }
    $('board').innerHTML = b;
    $('streetLabel').textContent = game.handNo ? (game.handOver ? '핸드 종료' : STREET_KO[game.street] || '') : '';

    // 팟
    const pot = game.pot();
    const collected = pot - game.currentBets();
    let potHtml = `팟 ${fmt(collected)}`;
    if (game.currentBets() > 0 && !game.handOver) potHtml += `<span class="side-pots">베팅 포함 ${fmt(pot)}</span>`;
    if (!game.handOver && game.livePlayers().some((p) => p.allIn)) {
      const pots = H.Game.computePots(game.players);
      if (pots.length > 1) potHtml += `<span class="side-pots">${pots.map((pp, i) => (i ? `사이드${i} ` : '메인 ') + fmt(pp.amount)).join(' · ')}</span>`;
    }
    if (game.handOver) potHtml = `팟 ${fmt(game.result.pots.reduce((s, p) => s + p.amount, 0))}`;
    $('pot').innerHTML = potHtml;

    // 배너
    const banner = $('banner');
    if (game.handOver && game.result) {
      const lines = game.result.pots.map((pt) => {
        const names = pt.winners.map((id) => game.players[id].name).join(' · ');
        return `${esc(names)} +${fmt(pt.amount)}${pt.handName ? ` — ${esc(pt.handName)}` : ''}${game.result.pots.length > 1 ? (pt.index ? ` (사이드${pt.index})` : ' (메인)') : ''}`;
      });
      let sub = '';
      const me2 = human();
      if (me2 && me2.inHand) sub = `<div class="sub">내 결과: ${me2.net >= 0 ? '+' : ''}${fmt(me2.net)}</div>`;
      if (game.gameOver) {
        const w = game.players.find((p) => !p.out);
        lines.push(`🏁 게임 종료 — 우승 ${esc(w ? w.name : '')}${me2 && me2.place ? ` · 내 순위 ${me2.place}위` : ''}`);
      }
      banner.innerHTML = lines.join('<br>') + sub;
      banner.classList.remove('hidden');
    } else banner.classList.add('hidden');
  }

  // 업무 모드: 테이블 대신 시트
  function renderSheet() {
    const me = human();
    const mine = isMyTurn() && !paused;
    const L = mine ? game.legal(me) : null;
    let formula = '';
    if (mine) formula = `=결재대기(합계 ${fmt(game.pot())}, 요청 ${fmt(L.toCall)}, 잔액 ${fmt(me.stack)})`;
    else if (!game.handNo) formula = '';
    else if (game.handOver) formula = game.gameOver ? '=최종마감()' : '=정산완료()';
    else if (paused) formula = '=일시정지()';
    else if (game.runoutPending) formula = '=자동집계()';
    else { const p = game.players[game.toAct]; formula = p ? `=처리중("${p.name}")` : ''; }
    const extra = [];
    if (scenario) extra.push([{ v: '가상 분석', cls: 'hl' }, { v: [scenario.hand, scenario.pos, scenario.board].filter(Boolean).join(' · ') || '조건 지정', span: 3 }]);
    if (game.gameOver) { const w = game.players.find((p) => !p.out); extra.push([{ v: '최종', cls: 'hl' }, { v: (w ? w.name : '') + (me && me.place ? ` · 내 순위 ${me.place}위` : ''), span: 3 }]); }
    if (game.cfg.mode === 'tournament') extra.push([{ v: '단위 단계' }, { v: `${game.level + 1}단계 · 다음 상향까지 ${game.cfg.levelHands - ((game.handNo - 1) % game.cfg.levelHands)}건`, span: 3 }]);
    $('sheetView').innerHTML = WS.gameSheet(game, {
      me: me ? me.id : -1, fmt,
      faceUp: (p) => S.showBotCards && (!p.folded || game.handOver),
      net: (p) => p.net || 0,
      tag: (p) => (!p.isHuman && p.profile && p.profile !== 'gto' ? ' · ' + (St.PROFILES[p.profile] || St.PROFILES.gto).short : ''),
      toCall: L ? L.toCall : null, formula, extraRows: extra.length ? extra : null,
    });
    WS.status(paused ? '일시정지' : mine ? '입력' : game.handOver ? '준비' : '계산 중…',
      `평균: ${fmt(game.bb)}  개수: ${game.players.filter((p) => p.inHand).length}  합계: ${me ? fmt(me.stack) : 0}`);
  }

  function presetList(L) {
    const pot = game.pot();
    const bb = game.bb;
    const out = [];
    if (game.street === 'preflop') {
      const limpers = game.actions.filter((a) => a.street === 'preflop' && a.type === 'call' && a.raisesBefore === 0).length;
      if (game.currentBet <= bb) for (const x of [2, 2.5, 3, 4]) out.push([x + 'BB', Math.round((x + limpers) * bb)]);
      else for (const x of [2.5, 3, 4, 5]) out.push([x + 'x', Math.round(game.currentBet * x)]);
    } else {
      for (const [lab, f] of [['33%', 0.33], ['50%', 0.5], ['66%', 0.66], ['75%', 0.75], ['팟', 1], ['1.5팟', 1.5]]) {
        out.push([lab, Math.round(game.currentBet === 0 ? pot * f : game.currentBet + f * (pot + L.toCall))]);
      }
    }
    return out.map(([lab, v]) => [lab, Math.max(L.minTo, Math.min(L.maxTo, v))]);
  }

  function renderActionBar() {
    const me = human();
    const mine = isMyTurn() && !paused;
    const over = game.handOver || !game.handNo;
    $('controls').classList.toggle('hidden', over);
    $('nextRow').classList.toggle('hidden', !over);
    if (over) {
      const needRebuy = me && me.needsRebuy;
      $('btnNext').classList.toggle('hidden', !!needRebuy || game.gameOver);
      $('btnRebuy').classList.toggle('hidden', !needRebuy);
      $('btnSpectate').classList.toggle('hidden', !needRebuy);
      $('btnRebuy').textContent = W(me ? `리바이 (+${fmt(me.buyIn)})` : '리바이');
    }
    renderStatus();
    if (over) return;
    for (const id of ['btnFold', 'btnCall', 'btnRaise', 'btnAllin']) $(id).disabled = !mine;
    $('btnHint').disabled = !mine || S.uiMode === 'guide';
    $('btnHint').classList.toggle('hidden', S.uiMode === 'guide');
    ['btnFold', 'btnCall', 'btnRaise', 'btnAllin'].forEach((id) => $(id).classList.remove('suggest'));
    if (!mine) { $('presets').innerHTML = ''; $('raiseSlider').disabled = true; $('raiseInput').disabled = true; return; }
    const L = game.legal(me);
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
    $('presets').innerHTML = L.canRaise ? presetList(L).map(([lab, v]) => `<button data-v="${v}">${W(lab)}</button>`).join('') : '';
    // 가이드 모드: 추천 액션 버튼 강조
    if (S.uiMode === 'guide' && humanAdvice) {
      const a = humanAdvice;
      const best = [['btnRaise', a.pRaise], ['btnCall', L.toCall > 0 ? a.pCall : a.pCall + a.pFold], ['btnFold', L.toCall > 0 ? a.pFold : 0]].sort((x, y) => y[1] - x[1])[0];
      $(best[0] === 'btnRaise' && a.raiseTo >= L.maxTo ? 'btnAllin' : best[0]).classList.add('suggest');
    }
  }

  function renderStatus() {
    const me = human();
    let s = '';
    if (!game || !game.handNo) s = '';
    else if (game.gameOver) s = '<b>게임 종료</b> — 설정에서 새 게임을 시작하세요';
    else if (game.handOver) s = me && me.needsRebuy ? '<b>칩을 모두 잃었습니다.</b> 리바이하거나 관전할 수 있습니다' : '핸드 종료 — 다음 핸드를 시작하세요';
    else if (paused) s = '<b>일시정지</b>';
    else if (game.runoutPending) s = '올인 — 보드 오픈 중…';
    else if (isMyTurn()) {
      const L = game.legal(me);
      s = `<b>내 차례</b> · ${L.toCall ? `콜 ${fmt(L.toCall)}` : '체크 가능'} · 팟 ${fmt(game.pot())} · 내 스택 ${fmt(me.stack)}${timerInt ? ` · ⏱ ${timerLeft}초` : ''}`;
    } else {
      const p = game.players[game.toAct];
      s = p ? `${esc(p.name)}(${p.posLabel}) 생각 중…` : '';
      if (me && me.inHand && me.folded) s += ' · 이번 핸드는 폴드했습니다';
    }
    $('statusText').innerHTML = W(s);
  }

  /* ───────── 가이드 패널 ───────── */
  const BASICS = `
    <h3>처음이라면</h3>
    <ul>
      <li><b>족보 순서</b> (강→약): 스트레이트 플러시 › 포카드 › 풀하우스 › 플러시 › 스트레이트 › 트리플 › 투페어 › 원페어 › 하이카드</li>
      <li><b>포지션</b>: 버튼(D)에 가까울수록 나중에 행동해서 유리 → 더 많은 핸드를 플레이</li>
      <li><b>에쿼티</b>: 지금 카드로 끝까지 갔을 때 이길 확률</li>
      <li><b>팟 오즈</b>: 콜 ÷ (팟 + 콜). 에쿼티가 이보다 높으면 콜이 장기적으로 이득</li>
      <li><b>레인지</b>: 상대가 그 액션으로 가지고 있을 법한 핸드 전체 묶음</li>
    </ul>`;

  function renderGuide() {
    const box = $('tab-guide');
    const me = human();
    const mine = isMyTurn();
    let html = '';
    if (mine && S.uiMode === 'practice' && !hintRevealed) {
      html += `<div class="guide-empty"><h3>내 차례</h3><p>스스로 판단해 보세요. 막히면 힌트를 열 수 있습니다.</p>
        <button class="reveal" id="btnReveal">힌트 보기 (H)</button>
        <p class="small">액션 후 로그 탭에 차트 일치 여부가 표시됩니다.</p></div>`;
    } else if (mine && guideInfo) {
      html += guideHTML(guideInfo);
    } else {
      if (S.uiMode === 'guide' && me && me.inHand && !me.folded && game && !game.handOver) {
        html += `<div class="guide-empty"><h3>상대 차례 — 읽기 연습</h3></div>`;
      } else {
        html += `<div class="guide-empty">${S.uiMode === 'guide' ? '<h3>가이드 모드</h3><p>내 차례가 되면 확률·레인지·추천 액션을 자동으로 보여줍니다.</p>' : '<h3>연습 모드</h3><p>내 차례에 <b>H</b>를 누르면 힌트를 볼 수 있습니다. 상단에서 가이드 모드로 바꾸면 항상 해설이 나옵니다.</p>'}</div>`;
      }
      if (recentReads.length) {
        html += `<div class="g-sec"><h4>상대 액션 해설</h4>${recentReads.map((r) => `<div class="g-item"><div class="row"><span class="lbl">${esc(r.who)}</span><span class="val">${esc(r.act)}</span></div><div class="tip">${esc(r.read)}</div></div>`).join('')}</div>`;
      }
      if (me && me.inHand && me.cards.length && game.handNo) {
        const hr = H.Guide.computeHandRank()[Rg.handClass(me.cards[0], me.cards[1])];
        let made = '';
        if (game.board.length >= 3) made = ` · 현재 ${Ev.describe(Ev.evaluate(me.cards.concat(game.board)))}`;
        html += `<div class="g-sec"><h4>내 핸드</h4><div class="g-item"><div class="row"><span class="lbl">${cardsText(me.cards)} (${me.posLabel})</span><span class="val">상위 ${hr.topPct.toFixed(0)}%${made}</span></div><div class="tip">${esc(H.Guide.posTip(me.posLabel))}</div></div></div>`;
      }
      html += `<div class="guide-empty">${BASICS}</div>`;
    }
    box.innerHTML = W(html);
    const rv = $('btnReveal');
    if (rv) rv.onclick = revealHint;
    box.querySelectorAll('[data-chart]').forEach((a) => (a.onclick = () => openRange(a.dataset.chart, a.dataset.hand)));
  }

  function guideHTML(g) {
    const recBar = g.rec.map((r) => `<div class="${r.key}" style="width:${r.p * 100}%" title="${esc(r.label)} ${Math.round(r.p * 100)}%">${r.p > 0.12 ? esc(r.label) + ' ' + Math.round(r.p * 100) + '%' : ''}</div>`).join('');
    let html = `<div class="guide-head">${esc(g.headline)}</div><div class="guide-rec">${recBar}</div>`;
    html += `<ul class="guide-why">${g.why.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>`;
    if (g.chartKey) html += `<div class="g-item"><a data-chart="${g.chartKey}" data-hand="${g.hand}">📊 이 상황의 차트 보기</a></div>`;
    for (const sec of g.sections) {
      html += `<div class="g-sec"><h4>${esc(sec.title)}</h4>`;
      for (const it of sec.items) {
        html += `<div class="g-item"><div class="row"><span class="lbl">${esc(it.label)}</span><span class="val ${it.tone || ''}">${esc(it.value)}</span></div>`;
        if (it.bar != null) html += `<div class="g-bar"><i style="width:${Math.min(100, it.bar * 100)}%"></i></div>`;
        if (it.tip) html += `<div class="tip">${esc(it.tip)}</div>`;
        if (it.chartKey) html += `<a data-chart="${it.chartKey}" data-hand="">레인지 보기</a>`;
        html += `</div>`;
      }
      html += `</div>`;
    }
    return html;
  }

  function revealHint() {
    if (!isMyTurn()) return;
    hintRevealed = true;
    guideInfo = H.Guide.analyze(game, human(), { iters: +S.eqIters || 600, advice: humanAdvice });
    showTab('guide');
    renderGuide();
  }

  /* ───────── 기록 / 통계 ───────── */
  function renderHistory() {
    const me = human();
    const hs = game.history.slice(-60).reverse();
    $('tab-history').innerHTML = hs.length ? hs.map((h) => {
      const mine = h.players.find((p) => me && p.id === me.id);
      const net = mine ? mine.net : 0;
      const lines = (handLogs[h.handNo] || []).map((l) => `<div class="log-line ${l.cls}">${esc(l.text)}</div>`).join('');
      return `<details class="hist"><summary>#${h.handNo} ${mine ? mine.cards.map(miniCard).join('') + ' ' + mine.pos : '(관전)'} <span class="muted">${h.board.map(miniCard).join('')}</span>
        <span class="net ${net > 0 ? 'pos-net' : net < 0 ? 'neg-net' : ''}">${net > 0 ? '+' : ''}${fmt(net)}</span></summary>
        <div class="hist-act"><button data-replay="${h.handNo}">▶ 리플레이·리뷰</button> <button data-copy="${h.handNo}">복사</button></div>${lines}</details>`;
    }).join('') : '<p class="muted">아직 기록이 없습니다.</p>';
    if (WS) $('tab-history').innerHTML = W($('tab-history').innerHTML);
    if (hs.length) $('tab-history').insertAdjacentHTML('afterbegin', `<div class="hist-tools"><button id="btnExport">전체 핸드 히스토리 내보내기 (.txt)</button> <span class="muted small">최근 ${game.history.length}핸드</span></div>`);
  }

  function renderStats() {
    const s = stats;
    const pc = (a, b) => (b ? ((a / b) * 100).toFixed(0) + '%' : '-');
    const me = human();
    const bb100 = s.hands ? ((s.netBB / s.hands) * 100).toFixed(1) : '-';
    const card = (k, v, d) => `<div class="stat"><div class="k">${k}</div><div class="v">${v}</div>${d ? `<div class="d">${d}</div>` : ''}</div>`;
    let html = '<div class="stat-grid">';
    html += card('플레이 핸드', s.hands);
    html += card('손익', `${s.net >= 0 ? '+' : ''}${Math.round(s.net).toLocaleString()}`, `${s.netBB >= 0 ? '+' : ''}${s.netBB.toFixed(1)}BB · ${bb100} BB/100`);
    html += card('VPIP', pc(s.vpip, s.hands), '자발적으로 팟에 참여한 비율 (6인 정석 ≈ 22~26%)');
    html += card('PFR', pc(s.pfr, s.hands), '프리플랍 레이즈 비율 (≈ 18~22%)');
    html += card('3벳', pc(s.tb, s.tbOpp), '오픈을 마주했을 때 3벳 비율 (≈ 7~10%)');
    html += card('WTSD / W$SD', `${pc(s.wtsd, s.sawFlop)} / ${pc(s.wsd, s.wtsd)}`, '쇼다운 간 비율 / 쇼다운 승률');
    html += card('프리플랍 차트 일치', pc(s.preMatch, s.pre), `${s.preMatch}/${s.pre} 결정`);
    html += card('포스트플랍 가이드 일치', pc(s.postMatch, s.post), `${s.postMatch}/${s.post} 결정`);
    if (me) html += card('현재 스택', fmt(me.stack), `리바이 ${me.rebuys}회`);
    html += '</div>';
    html += `<h4 style="margin:14px 0 4px">누적 손익 (BB)</h4>${graphHTML()}`;
    html += `<h4 style="margin:14px 0 4px">리크 파인더</h4>${leakHTML()}`;
    // 상대 HUD
    const bots = game.players.filter((p) => !p.isHuman);
    html += `<h4 style="margin:14px 0 2px">상대 통계 (HUD)</h4><div class="muted small">VPIP=참여율 · PFR=프리플랍 레이즈율 · AF=포스트플랍 벳·레이즈/콜 비율</div>
      <table class="opp-table"><tr><th>이름</th><th>핸드</th><th>VPIP</th><th>PFR</th><th>AF</th></tr>${bots.map((p) => {
        const o = oppStats[p.id] || { hands: 0, vpip: 0, pfr: 0, aggr: 0, pass: 0 };
        const pr = St.PROFILES[p.profile] || St.PROFILES.gto;
        return `<tr><td>${esc(p.name)} <span class="prof prof-${pr.id}">${pr.short}</span></td><td>${o.hands}</td><td>${pc(o.vpip, o.hands)}</td><td>${pc(o.pfr, o.hands)}</td><td>${o.pass ? (o.aggr / o.pass).toFixed(1) : o.aggr ? '∞' : '-'}</td></tr>`;
      }).join('')}</table>
      <div class="muted small">참고 기준(시뮬레이션 6인): GTO 20/15 · 보수 12/8 · 공격 31/25 · 콜링 36/11 · 랜덤 31/22</div>`;
    if (s.mistakes.length) {
      html += `<h4 style="margin:14px 0 6px">최근 다르게 플레이한 지점</h4>`;
      html += s.mistakes.map((m) => `<div class="g-sec small"><b>#${m.handNo} ${m.street}</b> ${esc(m.hand)} @ ${esc(m.pos)}<br><span class="muted">${esc(m.situation)}</span><br>내 선택: <span class="log-bad">${esc(m.did)}</span> · 권장: <span class="log-good">${esc(m.rec)}</span>${m.evLoss ? ` · EV 손실 ≈ ${m.evLoss.toFixed(1)}BB` : ''} <a data-replay="${m.handNo}">리플레이</a></div>`).join('');
    }
    $('tab-stats').innerHTML = W(html);
    bindGraph();
  }

  function showTab(name) {
    document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
    for (const t of ['guide', 'log', 'history', 'stats']) $('tab-' + t).classList.toggle('hidden', t !== name);
    if (name === 'log') $('tab-log').scrollTop = $('tab-log').scrollHeight;
  }

  /* ───────── 레인지 차트 ───────── */
  function buildRangeSelect() {
    const sel = $('rangeSelect');
    const groups = {};
    for (const [key, def] of Object.entries(Rg.CHART_DEFS)) (groups[def.group] = groups[def.group] || []).push([key, def]);
    sel.innerHTML = Object.entries(groups).map(([g, items]) =>
      `<optgroup label="${g}">${items.map(([k, d]) => `<option value="${k}">${esc(d.title)}</option>`).join('')}</optgroup>`).join('');
    sel.onchange = () => drawRange(sel.value, $('rangeDlg').dataset.hand || '');
  }
  function openRange(key, hand) {
    const me = human();
    if (!hand && me && me.cards && me.cards.length === 2) hand = Rg.handClass(me.cards[0], me.cards[1]);
    $('rangeDlg').dataset.hand = hand || '';
    $('rangeSelect').value = key || 'RFI:3';
    drawRange($('rangeSelect').value, hand);
    if (!$('rangeDlg').open) $('rangeDlg').showModal();
  }
  function drawRange(key, hand) {
    const ch = Rg.getChart(key);
    let html = '';
    for (const row of Rg.GRID) for (const lab of row) {
      const r = ch.raise.get(lab) || 0;
      const c = (1 - r) * (ch.call.get(lab) || 0);
      const a = r * 100, b = (r + c) * 100;
      html += `<div class="rc ${lab === hand ? 'mine' : ''}" title="${lab}: 레이즈 ${Math.round(r * 100)}% · 콜 ${Math.round(c * 100)}%"
        style="background:linear-gradient(to right, var(--raise) 0 ${a}%, var(--call) ${a}% ${b}%, #2b333c ${b}% 100%)">${lab}</div>`;
    }
    $('rangeGrid').innerHTML = html;
    const rp = Rg.rangePct(ch.raise);
    const callMap = new Map();
    for (const [lab, c] of ch.call) callMap.set(lab, c * (1 - (ch.raise.get(lab) || 0)));
    const cp = Rg.rangePct(callMap);
    let info = `<h3 style="margin-top:0">${esc(ch.title)}</h3><p>레이즈 <b>${rp.toFixed(1)}%</b>${cp > 0 ? ` · 콜 <b>${cp.toFixed(1)}%</b>` : ''} · 폴드 ${(100 - rp - cp).toFixed(1)}%</p>`;
    if (hand) {
      const r = ch.raise.get(hand) || 0, c = (1 - r) * (ch.call.get(hand) || 0);
      info += `<p>내 핸드 <b>${hand}</b>: ${r ? `레이즈 ${Math.round(r * 100)}% ` : ''}${c ? `콜 ${Math.round(c * 100)}% ` : ''}${!r && !c ? '폴드' : ''}</p>`;
    }
    $('rangeInfo').innerHTML = info;
  }

  /* ───────── 세션 저장 · 이어하기 ───────── */
  function saveSession() {
    if (!game) return;
    try {
      const keep = new Set(game.history.slice(-100).map((h) => h.handNo));
      const logs = {};
      for (const k in handLogs) if (keep.has(+k)) logs[k] = handLogs[k];
      localStorage.setItem(SESSION, JSON.stringify({
        v: 1, savedAt: Date.now(), game: game.serialize({ historyLimit: 100 }),
        stats, oppStats, oppCountedHand, decisions: decisions.slice(-1500), graph, handLogs: logs, scenario,
      }));
    } catch (e) { console.warn('세션 저장 실패', e); }
  }
  function clearSession() { try { localStorage.removeItem(SESSION); } catch (e) { /* 무시 */ } }
  function restoreSession() {
    let d;
    try { d = JSON.parse(localStorage.getItem(SESSION) || 'null'); } catch (e) { d = null; }
    if (!d || d.v !== 1 || !d.game) return false;
    try {
      game = H.Game.restore(d.game);
      if (!game.handOver) return false; // 핸드 종료 시점에만 저장되므로 정상이라면 항상 종료 상태
    } catch (e) { console.warn(e); return false; }
    game.on(onEvent);
    gen++;
    stats = d.stats; oppStats = d.oppStats || {}; oppCountedHand = d.oppCountedHand || 0;
    decisions = d.decisions || []; graph = d.graph || [{ h: 0, bb: 0 }]; handLogs = d.handLogs || {};
    scenario = d.scenario || null;
    recentReads = []; curHandFlags = null;
    $('log').innerHTML = '';
    const lastHands = Object.keys(handLogs).map(Number).sort((a, b) => a - b).slice(-5);
    for (const hn of lastHands) for (const l of handLogs[hn]) appendLogEl(l.cls, l.text);
    logLine(game.handNo, 'log-win', `↻ 이전 세션 이어하기 — 핸드 #${game.handNo}까지 진행됨 (${new Date(d.savedAt).toLocaleString()} 저장). 새로 시작하려면 설정 → 적용`);
    render(); renderHistory(); renderStats();
    return true;
  }

  /* ───────── 상황 재현 ───────── */
  function scenarioOpts() {
    const me = human();
    if (!scenario || !me || me.out || me.stack <= 0) return {};
    const opts = {};
    const board = scenario.board ? Rv.parseCards(scenario.board) : [];
    if (board.length) opts.board = board;
    const hand = Rv.pickHand(scenario.hand, new Set(board));
    if (hand) opts.holes = { [me.id]: hand };
    if (scenario.pos) { const b = game.buttonFor(me.id, scenario.pos); if (b != null) opts.button = b; }
    if (scenario.stackBB > 0 && game.cfg.mode === 'cash') {
      const target = Math.round(scenario.stackBB * game.bb);
      for (const p of game.players) if (!p.out && p.stack > 0) { p.invested += target - p.stack; p.stack = target; }
    }
    if (!scenario.repeat) scenario = null;
    return opts;
  }
  function openScenario() {
    const f = $('scForm');
    const n = game ? game.seated().length : S.numPlayers;
    f.pos.innerHTML = '<option value="">랜덤 (순서대로)</option>' + H.Game.positionLabels(n).map((l) => `<option value="${l.posKey === 'HU_BTN' ? 'BTN' : l.posLabel}">${l.posLabel}</option>`).join('');
    const sc = scenario || {};
    f.hand.value = sc.hand || ''; f.board.value = sc.board || ''; f.pos.value = sc.pos || ''; f.stackBB.value = sc.stackBB || 0; f.repeat.checked = sc.repeat !== false;
    $('scErr').textContent = '';
    $('scenarioDlg').showModal();
  }
  function applyScenario() {
    const f = $('scForm');
    const sc = { hand: f.hand.value.trim(), pos: f.pos.value, board: f.board.value.trim(), stackBB: +f.stackBB.value || 0, repeat: f.repeat.checked };
    try {
      const b = sc.board ? Rv.parseCards(sc.board) : [];
      if (b.length > 5) throw new Error('보드는 최대 5장');
      Rv.pickHand(sc.hand, new Set(b));
    } catch (e) { $('scErr').textContent = e.message; return; }
    scenario = sc.hand || sc.pos || sc.board || sc.stackBB ? sc : null;
    $('scenarioDlg').close();
    if (game.handOver) startNext();
    else { logLine(game.handNo, 'log-note', '🎯 상황 연습은 다음 핸드부터 적용됩니다'); render(); }
  }

  /* ───────── 리플레이 · 리뷰 ───────── */
  let rp = null;
  function openReplay(handNo) {
    const h = game.history.find((x) => x.handNo === handNo);
    if (!h) return;
    try { rp = Object.assign(Rv.replay(h), { h, i: 0, cache: {} }); }
    catch (e) { alert('리플레이 실패: ' + e.message); return; }
    const heroId = (h.players.find((p) => p.isHuman) || {}).id;
    rp.heroId = heroId;
    $('rpTitle').textContent = `핸드 #${h.handNo} 리플레이`;
    $('replayDlg').showModal();
    // 내 첫 결정 직전으로 이동
    const first = rp.steps.findIndex((s, k) => k > 0 && s.actor === heroId);
    rp.i = first > 0 ? first - 1 : 0;
    drawReplay();
  }
  function drawReplay() {
    const st = rp.steps[rp.i];
    const g = H.Game.restore(st.snap);
    const all = $('rpAll').checked;
    const nxt = rp.steps[rp.i + 1];
    let t = `<div class="rp-board">${[0, 1, 2, 3, 4].map((k) => cardHTML(g.board[k] == null ? null : g.board[k])).join('')}</div>
      <div class="rp-pot">팟 ${fmt(g.pot())} · ${g.handOver ? '종료' : Rv.STREET_KO[g.street] || ''}</div><div class="rp-seats">`;
    for (const p of g.players) {
      if (!p.inHand) continue;
      const vis = all || p.id === rp.heroId || (g.handOver && p.shown);
      const la = p.lastAction ? ({ fold: '폴드', check: '체크', call: '콜', bet: '벳', raise: '레이즈', allin: '올인' }[p.lastAction.type] || '') + (p.lastAction.to && p.lastAction.type !== 'call' ? ' ' + fmt(p.lastAction.to) : '') : '';
      t += `<div class="rp-seat ${p.folded ? 'folded' : ''} ${nxt && nxt.actor === p.id ? 'active' : ''} ${p.id === rp.heroId ? 'me' : ''}">
        <div class="rp-cards">${p.cards.map((c) => cardHTML(vis ? c : 'back')).join('')}</div>
        <div><b>${esc(p.name)}</b> <span class="pos">${p.posLabel}</span>${p.id === g.button ? ' <span class="dealer-mini">D</span>' : ''}<br>
        <span class="muted">${fmt(p.stack)}</span>${p.bet ? ` · 베팅 ${fmt(p.bet)}` : ''}${la ? ` · <i>${la}</i>` : ''}${g.handOver && p.net ? ` <span class="${p.net > 0 ? 'pos-net' : 'neg-net'}">${p.net > 0 ? '+' : ''}${fmt(p.net)}</span>` : ''}</div></div>`;
    }
    t += '</div>';
    $('rpTable').innerHTML = t;
    $('rpPos').textContent = `${rp.i + 1} / ${rp.steps.length}`;
    $('rpSteps').innerHTML = rp.steps.map((s, k) => `<li data-k="${k}" class="${k === rp.i ? 'cur' : ''} ${s.actor === rp.heroId ? 'mine' : ''} ${s.actor == null ? 'street' : ''}">${esc(s.label)}</li>`).join('');
    const cur = $('rpSteps').querySelector('.cur');
    if (cur) cur.scrollIntoView({ block: 'nearest' });
    // 다음 액션이 내 결정이면 리뷰
    let rv = '';
    if (nxt && nxt.actor != null) {
      const who = g.players[nxt.actor];
      rv = `<div class="muted small">다음 액션: <b>${esc(nxt.label)}</b></div>`;
      if (nxt.actor === rp.heroId) {
        let r = rp.cache[rp.i + 1];
        if (!r) { try { r = rp.cache[rp.i + 1] = Rv.reviewStep(nxt, +S.eqIters || 600); } catch (e) { console.error(e); } }
        if (r) {
          const L = r.adv.L, ev = r.ev;
          const pc = (x) => Math.round(x * 100) + '%';
          rv += `<div class="g-sec"><h4>내 결정 리뷰 — ${esc(r.adv.situation || '')}</h4>
            <div class="g-item"><div class="row"><span class="lbl">권장</span><span class="val">${esc(recText(r.adv, L))}</span></div></div>
            <div class="g-item"><div class="row"><span class="lbl">내 선택</span><span class="val ${ev.ok ? 'good' : 'bad'}">${{ raise: L.isBet ? '벳' : '레이즈', call: L.toCall ? '콜' : '체크', fold: '폴드' }[ev.kind]} (권장 빈도 ${pc(ev.fq)}) ${ev.ok ? '✓' : '✗ ' + esc(ev.mistake || '')}</span></div></div>
            ${ev.eq != null ? `<div class="g-item"><div class="row"><span class="lbl">에쿼티 (추정 레인지 상대)</span><span class="val">${pc(ev.eq)}${ev.potOdds ? ` · 필요 ${pc(ev.potOdds)}` : ''}</span></div></div>` : ''}
            ${ev.evLoss != null ? `<div class="g-item"><div class="row"><span class="lbl">EV 손실 (근사)</span><span class="val ${ev.evLoss > 0 ? 'bad' : 'good'}">${ev.evLoss.toFixed(2)} BB</span></div><div class="tip">EV(콜) = 에쿼티×(팟+콜) − 콜. 이후 베팅은 고려하지 않은 근사치입니다.</div></div>` : ''}
            ${(r.adv.notes || []).length ? `<div class="tip">${r.adv.notes.map(esc).join('<br>')}</div>` : ''}</div>`;
        }
      } else rv += `<div class="tip">${esc(who.name)}의 결정 — 내 결정 지점에서 리뷰가 표시됩니다.</div>`;
    } else if (g.handOver) rv = '<div class="muted small">핸드 종료</div>';
    $('rpReview').innerHTML = rv;
  }
  function rpGo(i) { if (!rp) return; rp.i = Math.max(0, Math.min(rp.steps.length - 1, i)); drawReplay(); }
  function rpNextMine() {
    if (!rp) return;
    const k = rp.steps.findIndex((s, j) => j > rp.i + 1 && s.actor === rp.heroId);
    rpGo(k > 0 ? k - 1 : rp.steps.length - 1);
  }

  /* ───────── 내보내기 ───────── */
  function download(name, text) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
    a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }
  function exportHistory() {
    if (!game.history.length) return;
    const txt = game.history.map((h) => Rv.handText(h)).join('\n\n');
    download(`holdem-hands-${new Date().toISOString().slice(0, 10)}.txt`, txt);
  }
  function copyHand(handNo, btn) {
    const h = game.history.find((x) => x.handNo === handNo);
    if (!h) return;
    const txt = Rv.handText(h);
    const done = () => { btn.textContent = '복사됨'; setTimeout(() => (btn.textContent = '복사'), 1200); };
    if (navigator.clipboard) navigator.clipboard.writeText(txt).then(done, () => download(`hand-${handNo}.txt`, txt));
    else download(`hand-${handNo}.txt`, txt);
  }

  /* ───────── 누적 손익 그래프 (SVG, 단일 시리즈) ───────── */
  function graphHTML() {
    if (graph.length < 2) return '<div class="muted small">핸드를 플레이하면 누적 손익 그래프가 그려집니다.</div>';
    const W = 320, Hh = 150, pl = 34, pr = 8, pt = 10, pb = 20;
    const xs = graph.map((p) => p.h), ys = graph.map((p) => p.bb);
    const x0 = xs[0], x1 = Math.max(xs[xs.length - 1], x0 + 1);
    let y0 = Math.min(0, ...ys), y1 = Math.max(0, ...ys);
    if (y1 - y0 < 10) { y1 += 5; y0 -= 5; }
    const X = (v) => pl + ((v - x0) / (x1 - x0)) * (W - pl - pr);
    const Y = (v) => pt + ((y1 - v) / (y1 - y0)) * (Hh - pt - pb);
    const nice = (v) => Math.round(v);
    const d = graph.map((p, i) => (i ? 'L' : 'M') + X(p.h).toFixed(1) + ' ' + Y(p.bb).toFixed(1)).join(' ');
    const last = graph[graph.length - 1];
    let svg = `<svg class="pnl" viewBox="0 0 ${W} ${Hh}" role="img" aria-label="누적 손익 그래프 (BB)">
      <line x1="${pl}" x2="${W - pr}" y1="${Y(y1)}" y2="${Y(y1)}" class="grid"/>
      <line x1="${pl}" x2="${W - pr}" y1="${Y(y0)}" y2="${Y(y0)}" class="grid"/>
      <line x1="${pl}" x2="${W - pr}" y1="${Y(0)}" y2="${Y(0)}" class="zero"/>
      <text x="${pl - 4}" y="${Y(y1) + 4}" class="ax" text-anchor="end">${nice(y1)}</text>
      <text x="${pl - 4}" y="${Y(0) + 4}" class="ax" text-anchor="end">0</text>
      <text x="${pl - 4}" y="${Y(y0) + 4}" class="ax" text-anchor="end">${nice(y0)}</text>
      <text x="${pl}" y="${Hh - 4}" class="ax">#${x0}</text>
      <text x="${W - pr}" y="${Hh - 4}" class="ax" text-anchor="end">#${xs[xs.length - 1]}</text>
      <path d="${d}" class="line"/>
      <circle cx="${X(last.h)}" cy="${Y(last.bb)}" r="4" class="end"/>
      <g class="hover hidden"><line class="cross" y1="${pt}" y2="${Hh - pb}"/><circle r="4" class="dot"/></g>
      <rect class="hit" x="${pl}" y="0" width="${W - pl - pr}" height="${Hh}" fill="transparent"/>
    </svg>`;
    return `<div class="pnl-wrap" data-x0="${x0}" data-x1="${x1}" data-y0="${y0}" data-y1="${y1}">${svg}<div class="pnl-tip hidden"></div></div>`;
  }
  function bindGraph() {
    const wrap = document.querySelector('#tab-stats .pnl-wrap');
    if (!wrap) return;
    const svg = wrap.querySelector('svg'), hov = svg.querySelector('.hover'), tip = wrap.querySelector('.pnl-tip');
    const W = 320, Hh = 150, pl = 34, pr = 8, pt = 10, pb = 20;
    const x0 = +wrap.dataset.x0, x1 = +wrap.dataset.x1, y0 = +wrap.dataset.y0, y1 = +wrap.dataset.y1;
    const X = (v) => pl + ((v - x0) / (x1 - x0)) * (W - pl - pr);
    const Y = (v) => pt + ((y1 - v) / (y1 - y0)) * (Hh - pt - pb);
    const move = (clientX) => {
      const r = svg.getBoundingClientRect();
      const vx = ((clientX - r.left) / r.width) * W;
      const hv = x0 + ((vx - pl) / (W - pl - pr)) * (x1 - x0);
      let best = graph[0];
      for (const p of graph) if (Math.abs(p.h - hv) < Math.abs(best.h - hv)) best = p;
      hov.classList.remove('hidden');
      hov.querySelector('.cross').setAttribute('x1', X(best.h)); hov.querySelector('.cross').setAttribute('x2', X(best.h));
      hov.querySelector('.dot').setAttribute('cx', X(best.h)); hov.querySelector('.dot').setAttribute('cy', Y(best.bb));
      tip.classList.remove('hidden');
      tip.innerHTML = `핸드 #${best.h} · <b>${best.bb >= 0 ? '+' : ''}${best.bb.toFixed(1)} BB</b>`;
      tip.style.left = Math.min(r.width - 120, Math.max(0, (X(best.h) / W) * r.width - 50)) + 'px';
    };
    svg.addEventListener('mousemove', (e) => move(e.clientX));
    svg.addEventListener('touchmove', (e) => { move(e.touches[0].clientX); }, { passive: true });
    svg.addEventListener('mouseleave', () => { hov.classList.add('hidden'); tip.classList.add('hidden'); });
  }

  /* ───────── 리크 파인더 ───────── */
  function leakHTML() {
    if (!decisions.length) return '<div class="muted small">내 결정이 쌓이면 상황별 약점을 찾아줍니다.</div>';
    const lk = Rv.leaks(decisions, 5);
    const pc = (x) => Math.round(x * 100) + '%';
    let h = `<div class="small">결정 <b>${lk.total}</b>개 · 권장과 다름 <b>${lk.miss}</b> (${pc(lk.miss / lk.total)}) · 추정 EV 손실 합 <b>${lk.evTotal.toFixed(1)}BB</b> <span class="muted">(콜/폴드 결정만 계산)</span></div>`;
    if (lk.top.length) {
      h += `<div class="g-sec"><h4>주요 리크</h4>${lk.top.map((g) => `<div class="g-item"><div class="row"><span class="lbl">${esc(g.key)}</span><span class="val bad">${g.miss}/${g.n} (${pc(g.rate)})</span></div>${g.top ? `<div class="tip">주된 실수: ${esc(g.top[0])} ${g.top[1]}회${g.ev ? ` · EV 손실 ${g.ev.toFixed(1)}BB` : ''}</div>` : ''}</div>`).join('')}</div>`;
    } else h += '<div class="muted small" style="margin:6px 0">뚜렷한 리크 없음 (상황별 5회 이상 · 불일치 25% 이상일 때 표시)</div>';
    h += `<table class="opp-table"><tr><th>상황</th><th>결정</th><th>다름</th><th>EV손실</th></tr>${lk.bySpot.map((g) => `<tr><td>${esc(g.key)}</td><td>${g.n}</td><td>${pc(g.rate)}</td><td>${g.ev ? g.ev.toFixed(1) : '-'}</td></tr>`).join('')}</table>`;
    if (lk.byPos.length) h += `<table class="opp-table"><tr><th>프리플랍 포지션</th><th>결정</th><th>다름</th></tr>${lk.byPos.map((g) => `<tr><td>${esc(g.key)}</td><td>${g.n}</td><td>${pc(g.rate)}</td></tr>`).join('')}</table>`;
    if (lk.byType.length) h += `<div class="small" style="margin-top:6px">실수 유형: ${lk.byType.map((g) => `${esc(g.key)} <b>${g.n}</b>`).join(' · ')}</div>`;
    return h;
  }

  /* ───────── 설정 다이얼로그 ───────── */
  let draft = null;
  function openSettings() {
    draft = JSON.parse(JSON.stringify(S));
    $('tPreset').value = '';
    const f = $('settingsForm');
    f.numPlayers.innerHTML = Array.from({ length: 9 }, (_, i) => `<option value="${i + 2}">${i + 2}인${i + 2 === 2 ? ' (헤즈업)' : i + 2 === 6 ? ' (6-max)' : i + 2 === 9 ? ' (풀링)' : ''}</option>`).join('');
    for (const k of ['numPlayers', 'mode', 'levelHands', 'sb', 'bb', 'ante', 'uiMode', 'botDelay', 'actionTimer', 'nextDelay', 'eqIters']) f[k].value = draft[k];
    for (const k of ['bbAnte', 'autoRebuy', 'autoNext', 'showBotCards', 'unitBB', 'fourColor']) f[k].checked = !!draft[k];
    $('bulkStack').value = draft.players[0].stack;
    $('bulkProfile').innerHTML = Object.values(St.PROFILES).map((pr) => `<option value="${pr.id}">${pr.name}</option>`).join('');
    $('profileHelp').innerHTML = Object.values(St.PROFILES).map((pr) => `<b>${pr.short}</b> ${esc(pr.desc)}`).join(' · ');
    drawSeatRows();
    $('settingsDlg').showModal();
  }
  function drawSeatRows() {
    const f = $('settingsForm');
    const n = +f.numPlayers.value;
    if (draft.humanSeat >= n) draft.humanSeat = 0;
    f.buttonSeat.innerHTML = `<option value="-1">랜덤</option>` + Array.from({ length: n }, (_, i) => `<option value="${i}">${i + 1}번 (${esc(draft.players[i].name)})</option>`).join('');
    f.buttonSeat.value = draft.buttonSeat < n ? draft.buttonSeat : -1;
    let html = '';
    for (let i = 0; i < n; i++) {
      const p = draft.players[i];
      html += `<tr data-i="${i}">
        <td>${i + 1}</td>
        <td><input type="radio" name="hs" value="${i}" ${draft.humanSeat === i ? 'checked' : ''}></td>
        <td><input type="text" data-k="name" value="${esc(p.name)}" maxlength="12"></td>
        <td>${draft.humanSeat === i ? '<span class="muted">— (나)</span>' : `<select data-k="profile">${Object.values(St.PROFILES).map((pr) => `<option value="${pr.id}" title="${esc(pr.desc)}">${pr.name}</option>`).join('')}</select>`}</td>
        <td><input type="number" data-k="stack" min="1" value="${p.stack}"></td>
        <td><button type="button" data-mv="-1">▲</button> <button type="button" data-mv="1">▼</button></td></tr>`;
    }
    $('seatRows').innerHTML = html;
    $('seatRows').querySelectorAll('tr').forEach((tr) => {
      const i = +tr.dataset.i;
      const ps = tr.querySelector('[data-k=profile]');
      if (ps) ps.value = St.PROFILES[draft.players[i].profile] ? draft.players[i].profile : 'gto';
      tr.querySelectorAll('[data-k]').forEach((inp) => inp.addEventListener('input', () => {
        draft.players[i][inp.dataset.k] = inp.dataset.k === 'stack' ? +inp.value : inp.value;
      }));
      tr.querySelector('[name=hs]').addEventListener('change', () => {
        // 내 자리를 옮기면 이름도 같이 옮김
        const old = draft.humanSeat;
        [draft.players[old].name, draft.players[i].name] = [draft.players[i].name, draft.players[old].name];
        draft.humanSeat = i;
        drawSeatRows();
      });
      tr.querySelectorAll('[data-mv]').forEach((b) => b.addEventListener('click', () => {
        const j = i + +b.dataset.mv;
        if (j < 0 || j >= n) return;
        [draft.players[i], draft.players[j]] = [draft.players[j], draft.players[i]];
        if (draft.humanSeat === i) draft.humanSeat = j; else if (draft.humanSeat === j) draft.humanSeat = i;
        drawSeatRows();
      }));
    });
  }
  function applySettings() {
    const f = $('settingsForm');
    const num = (k) => +f[k].value;
    const next = Object.assign({}, draft);
    for (const k of ['numPlayers', 'levelHands', 'sb', 'bb', 'ante', 'botDelay', 'actionTimer', 'nextDelay', 'eqIters', 'buttonSeat']) next[k] = num(k);
    next.mode = f.mode.value; next.uiMode = f.uiMode.value;
    for (const k of ['bbAnte', 'autoRebuy', 'autoNext', 'showBotCards', 'unitBB', 'fourColor']) next[k] = f[k].checked;
    if (!(next.sb > 0 && next.bb > next.sb)) { alert('빅 블라인드는 스몰 블라인드보다 커야 합니다.'); return false; }
    if (next.ante < 0) { alert('앤티는 0 이상이어야 합니다.'); return false; }
    for (let i = 0; i < next.numPlayers; i++) {
      if (!(next.players[i].stack >= next.bb)) { alert(`${i + 1}번 좌석 칩은 빅 블라인드 이상이어야 합니다.`); return false; }
      if (!String(next.players[i].name).trim()) next.players[i].name = BOT_NAMES[i];
    }
    next.eqIters = Math.max(100, Math.min(5000, next.eqIters || 600));
    S = next;
    saveSettings();
    return true;
  }

  /* ───────── 이벤트 바인딩 ───────── */
  function bind() {
    $('btnFold').onclick = () => humanAction('fold');
    $('btnCall').onclick = () => { const L = game.legal(human()); humanAction(L.toCall > 0 ? 'call' : 'check'); };
    $('btnRaise').onclick = () => humanAction('raise', raiseVal);
    $('btnAllin').onclick = () => humanAction('allin');
    $('btnHint').onclick = revealHint;
    $('btnNext').onclick = startNext;
    $('btnRebuy').onclick = () => { game.rebuy(human().id); startNext(); };
    $('btnSpectate').onclick = () => { game.sitOut(human().id); startNext(); };
    $('raiseSlider').oninput = (e) => { raiseVal = +e.target.value; renderActionBar(); };
    $('raiseInput').onchange = (e) => { raiseVal = +e.target.value; renderActionBar(); };
    $('raiseInput').onkeydown = (e) => { if (e.key === 'Enter') { raiseVal = +e.target.value; humanAction('raise', raiseVal); } };
    $('presets').onclick = (e) => { const v = e.target.dataset && e.target.dataset.v; if (v) { raiseVal = +v; renderActionBar(); } };
    $('tabs').onclick = (e) => { if (e.target.dataset.tab) showTab(e.target.dataset.tab); };
    $('btnPause').onclick = () => {
      if (paused) { panicPaused = false; resume(); return; }
      paused = true;
      clearTimer();
      $('btnPause').textContent = '계속';
      render();
    };
    $('lnkWork').onclick = (e) => { if (window.WorkSkin) { e.preventDefault(); window.WorkSkin.toggle(!WS); } };
    for (const b of [$('modePractice'), $('modeGuide')]) b.onclick = () => {
      S.uiMode = b.dataset.mode; saveSettings();
      if (isMyTurn()) {
        hintRevealed = S.uiMode === 'guide';
        if (hintRevealed && !guideInfo) guideInfo = H.Guide.analyze(game, human(), { iters: +S.eqIters || 600, advice: humanAdvice });
        if (hintRevealed) showTab('guide');
      }
      render();
    };
    $('btnSettings').onclick = openSettings;
    $('settingsForm').numPlayers.onchange = drawSeatRows;
    $('bulkApply').onclick = () => {
      const v = +$('bulkStack').value;
      if (v > 0) { draft.players.forEach((p) => (p.stack = v)); drawSeatRows(); }
    };
    $('bulkProfileApply').onclick = () => {
      const v = $('bulkProfile').value;
      draft.players.forEach((p, i) => { if (i !== draft.humanSeat) p.profile = v; });
      drawSeatRows();
    };
    $('bulkProfileRandom').onclick = () => {
      const ids = Object.keys(St.PROFILES);
      draft.players.forEach((p, i) => { if (i !== draft.humanSeat) p.profile = ids[Math.floor(Math.random() * ids.length)]; });
      drawSeatRows();
    };
    $('btnResetDefaults').onclick = () => {
      draft = defaultSettings();
      const f = $('settingsForm');
      for (const k of ['numPlayers', 'mode', 'levelHands', 'sb', 'bb', 'ante', 'uiMode', 'botDelay', 'actionTimer', 'nextDelay', 'eqIters']) f[k].value = draft[k];
      for (const k of ['bbAnte', 'autoRebuy', 'autoNext', 'showBotCards', 'unitBB', 'fourColor']) f[k].checked = !!draft[k];
      drawSeatRows();
    };
    $('btnApply').onclick = () => { if (applySettings()) { $('settingsDlg').close(); newGame(); } };
    $('btnRanges').onclick = () => {
      const me = human();
      openRange(me && me.posKey != null && me.posKey !== 'BB' ? Rg.rfiKey(me.posKey) : 'RFI:3');
    };
    $('rangeClose').onclick = () => $('rangeDlg').close();
    // 기록 탭 · 통계 탭: 리플레이/복사/내보내기
    const sideClick = (e) => {
      const t = e.target;
      if (t.dataset.replay) { e.preventDefault(); openReplay(+t.dataset.replay); }
      else if (t.dataset.copy) { e.preventDefault(); copyHand(+t.dataset.copy, t); }
      else if (t.id === 'btnExport') exportHistory();
    };
    $('tab-history').addEventListener('click', sideClick);
    $('tab-stats').addEventListener('click', sideClick);
    $('rpClose').onclick = () => $('replayDlg').close();
    $('rpFirst').onclick = () => rpGo(0);
    $('rpPrev').onclick = () => rpGo(rp.i - 1);
    $('rpNext').onclick = () => rpGo(rp.i + 1);
    $('rpLast').onclick = () => rpGo(rp.steps.length - 1);
    $('rpNextMine').onclick = rpNextMine;
    $('rpAll').onchange = drawReplay;
    $('rpSteps').onclick = (e) => { const li = e.target.closest('li'); if (li) rpGo(+li.dataset.k); };
    $('replayDlg').addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight') { e.preventDefault(); rpGo(rp.i + 1); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); rpGo(rp.i - 1); }
    });
    $('btnScenario').onclick = openScenario;
    $('scApply').onclick = applyScenario;
    $('scClear').onclick = () => { scenario = null; $('scenarioDlg').close(); render(); saveSession(); };
    $('tPreset').onchange = () => {
      const pr = { turbo: [25, 6], normal: [50, 10], deep: [100, 15], push: [12, 8] }[$('tPreset').value];
      if (!pr) return;
      const f = $('settingsForm');
      f.mode.value = 'tournament'; f.levelHands.value = pr[1];
      const st = pr[0] * (+f.bb.value || 100);
      draft.players.forEach((p) => (p.stack = st));
      $('bulkStack').value = st;
      drawSeatRows();
    };

    document.addEventListener('keydown', (e) => {
      if (document.querySelector('dialog[open]')) return;
      if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
      const k = e.key.toLowerCase();
      if ((k === ' ' || k === 'n') && game && game.handOver && !$('btnNext').classList.contains('hidden')) { e.preventDefault(); startNext(); return; }
      if (!isMyTurn()) return;
      const L = game.legal(human());
      if (k === 'f' && L.toCall > 0) humanAction('fold');
      else if (k === 'c' || k === 'x') humanAction(L.toCall > 0 ? 'call' : 'check');
      else if (k === 'r' && L.canRaise) humanAction('raise', raiseVal);
      else if (k === 'a') humanAction('allin');
      else if (k === 'h') revealHint();
    });
  }

  /* ───────── 시작 ───────── */
  buildRangeSelect();
  bind();
  // 업무 모드: ` / Esc 로 가짜 실적표 — 그동안 게임 일시정지
  if (WS) WS.mount({
    onPanic(on) {
      if (on) { if (!paused) { paused = true; panicPaused = true; clearTimer(); render(); } }
      else if (panicPaused) { panicPaused = false; resume(); }
    },
  });
  document.body.classList.toggle('four', !!S.fourColor);
  if (!restoreSession()) newGame();
  window.addEventListener('pagehide', () => { if (game && game.handOver) saveSession(); });
  // 핸드 순위표는 첫 가이드 표시 전에 미리 계산
  setTimeout(() => H.Guide.computeHandRank(), 50);
})();
