/* 복기 도구: 결정 평가(EV 손실 근사) · 핸드 리플레이 · 리크 집계 · 핸드 히스토리 텍스트 · 카드/레인지 지정 파서
 * 브라우저와 node 양쪽에서 동작 (UI 없음) */
(function (root) {
  'use strict';
  const H = root.Holdem;
  const { RANKS, SUITS, SUIT_SYMBOL } = H.Cards;
  const Rg = H.Ranges;

  const KIND_KO = { raise: '레이즈', call: '콜', fold: '폴드', check: '체크', bet: '벳' };
  const STREET_KO = { preflop: '프리플랍', flop: '플랍', turn: '턴', river: '리버' };

  /* ───────── 카드 · 레인지 지정 ───────── */
  // "Ah Kd", "AhKd", "ah,kd" → [c, c]
  function parseCards(str) {
    const s = String(str || '').replace(/10/g, 'T').replace(/[^2-9TJQKAtjqkashdcSHDC]/g, '');
    if (s.length % 2) throw new Error('카드 표기를 확인하세요 (예: Ah Kd)');
    const out = [];
    for (let i = 0; i < s.length; i += 2) out.push(H.Cards.parseCard(s.slice(i, i + 2)));
    if (new Set(out).size !== out.length) throw new Error('같은 카드가 두 번 있습니다');
    return out;
  }

  /* 내 핸드 지정: '' = 랜덤(null) · "AhKd" = 정확한 카드 · "AKs" / "QQ+, AKo" = 그 레인지에서 무작위 */
  function pickHand(spec, dead) {
    spec = String(spec || '').trim();
    if (!spec) return null;
    dead = dead || new Set();
    if (/^([2-9TJQKA][shdc]\s*){2}$/i.test(spec.replace(/10/g, 'T'))) {
      const cs = parseCards(spec);
      if (cs.length !== 2) throw new Error('홀카드는 2장입니다');
      if (cs.some((c) => dead.has(c))) throw new Error('보드와 겹치는 카드입니다');
      return cs;
    }
    const map = Rg.parseRange(spec.toUpperCase().replace(/S\b/g, 's').replace(/O\b/g, 'o'));
    const combos = [];
    for (const [lab, f] of map) for (const [a, b] of Rg.combosOf(lab)) if (!dead.has(a) && !dead.has(b)) combos.push([a, b, f]);
    if (!combos.length) throw new Error('지정한 레인지에서 고를 수 있는 핸드가 없습니다');
    let tot = 0;
    for (const c of combos) tot += c[2];
    let r = H.Cards.random() * tot;
    for (const c of combos) { r -= c[2]; if (r <= 0) return [c[0], c[1]]; }
    const l = combos[combos.length - 1];
    return [l[0], l[1]];
  }

  const cardTxt = (c) => RANKS[c >> 2] + SUITS[c & 3];
  const cardPretty = (c) => (RANKS[c >> 2] === 'T' ? '10' : RANKS[c >> 2]) + SUIT_SYMBOL[SUITS[c & 3]];

  /* ───────── 결정 평가 ─────────
   * adv: Strategy.advise 결과, type: 실제 액션(fold/check/call/raise/bet/allin)
   * 반환: { kind, best, fq, ok, mistake, evLoss(BB, 근사·null 가능), eq, potOdds }
   * EV 근사: 지금 콜하고 끝까지 간다고 볼 때 EV(콜) = 에쿼티×(팟+콜) − 콜 (이후 베팅은 무시) */
  function evalDecision(game, p, adv, type, opts) {
    opts = opts || {};
    const L = adv.L;
    let kind;
    if (type === 'fold') kind = L.toCall === 0 ? 'call' : 'fold';
    else if (type === 'check' || type === 'call') kind = 'call';
    else if (type === 'allin') kind = L.maxTo > game.currentBet && L.canRaise ? 'raise' : 'call';
    else kind = 'raise';
    const fr = { raise: adv.pRaise, call: L.toCall === 0 ? adv.pCall + adv.pFold : adv.pCall, fold: L.toCall === 0 ? 0 : adv.pFold };
    const fq = fr[kind];
    const best = Object.keys(fr).sort((a, b) => fr[b] - fr[a])[0];
    const ok = fq >= 0.1;
    const facing = L.toCall > 0;
    let mistake = null;
    if (!ok) {
      const T = facing
        ? { 'fold>call': '과도한 폴드', 'fold>raise': '과도한 폴드', 'call>fold': '루즈 콜', 'call>raise': '소극적 (레이즈 놓침)', 'raise>fold': '과도한 공격', 'raise>call': '과도한 레이즈' }
        : { 'call>raise': game.street === 'preflop' ? '오픈/아이솔 놓침' : '벳 기회 놓침', 'raise>call': game.street === 'preflop' ? '과도한 오픈' : '불필요한 벳' };
      mistake = T[kind + '>' + best] || '기타';
      if (game.street === 'preflop' && facing && kind === 'call' && game.currentBet <= game.bb) mistake = '림프 (오픈 대신 콜)';
    }
    let eq = adv.eq, evLoss = null;
    const pot = game.pot();
    // 프리플랍 블라인드만 있는 팟(림프 판단)은 콜 EV 근사가 의미 없어 제외
    const facingBet = facing && (game.street !== 'preflop' || game.currentBet > game.bb);
    if (facingBet && (kind === 'fold' || kind === 'call') && !ok) {
      if (eq == null) {
        const od = H.Strategy.opponentDists(game, p);
        eq = H.Equity.equity(p.cards, game.board, od.map((o) => o.dist), opts.iters || 500);
      }
      const evCall = eq * (pot + L.toCall) - L.toCall;
      if (kind === 'fold' && evCall > 0) evLoss = evCall / game.bb;
      else if (kind === 'call' && evCall < 0) evLoss = -evCall / game.bb;
      else evLoss = 0;
    }
    return { kind, best, fq, fr, ok, mistake, evLoss, eq, potOdds: facing ? L.toCall / (pot + L.toCall) : null, toCall: L.toCall, pot };
  }

  // 결정이 어떤 종류의 상황인지 (리크 그룹)
  function spotOf(street, chartKey, facing) {
    if (street === 'preflop') {
      const k = String(chartKey || '').split(':')[0];
      return ({ RFI: '오픈 (앞에서 모두 폴드)', VS_OPEN: '오픈에 대응', COLD_3BET: '3벳 팟 콜드', VS_3BET: '내 오픈이 3벳 당함', VS_4BET: '4벳 이상', COLD_4BET: '4벳 이상', VS_5BET: '4벳 이상', ISO_BB: '림프 팟', LIMP_BEHIND: '림프 팟', LIMP_EST: '림프 팟' })[k] || '프리플랍 기타';
    }
    return `${STREET_KO[street]} · ${facing ? '벳에 대응' : '먼저/체크 받음'}`;
  }

  // 의사결정 1건 → 저장용 레코드
  function decisionRecord(game, p, adv, ev) {
    return {
      handNo: game.handNo, street: game.street, pos: p.posLabel, hand: Rg.handClass(p.cards[0], p.cards[1]),
      spot: spotOf(game.street, adv.chartKey, ev.toCall > 0), situation: adv.situation || '',
      kind: ev.kind, best: ev.best, fq: Math.round(ev.fq * 100) / 100, ok: ev.ok, mistake: ev.mistake,
      evLoss: ev.evLoss == null ? null : Math.round(ev.evLoss * 100) / 100,
      eq: ev.eq == null ? null : Math.round(ev.eq * 1000) / 1000,
    };
  }

  /* ───────── 리크 파인더 ───────── */
  function leaks(decisions, minN) {
    minN = minN || 5;
    const group = (keyFn) => {
      const m = new Map();
      for (const d of decisions) {
        const k = keyFn(d);
        if (k == null) continue;
        const g = m.get(k) || { key: k, n: 0, miss: 0, ev: 0, types: {} };
        g.n++;
        if (!d.ok) { g.miss++; g.types[d.mistake] = (g.types[d.mistake] || 0) + 1; }
        if (d.evLoss) g.ev += d.evLoss;
        m.set(k, g);
      }
      return [...m.values()].map((g) => Object.assign(g, { rate: g.miss / g.n, top: Object.entries(g.types).sort((a, b) => b[1] - a[1])[0] }))
        .sort((a, b) => b.miss - a.miss || b.rate - a.rate);
    };
    const bySpot = group((d) => d.spot);
    const byPos = group((d) => (d.street === 'preflop' ? d.pos : null));
    const byType = group((d) => (d.ok ? null : d.mistake));
    const total = decisions.length, miss = decisions.filter((d) => !d.ok).length;
    const evTotal = decisions.reduce((s, d) => s + (d.evLoss || 0), 0);
    // 표본이 충분하고 불일치율이 높은 순 → 대표 리크
    const top = bySpot.concat(byPos.map((g) => Object.assign({}, g, { key: g.key + ' 포지션 (프리플랍)' })))
      .filter((g) => g.n >= minN && g.rate >= 0.25)
      .sort((a, b) => b.rate * Math.sqrt(b.n) - a.rate * Math.sqrt(a.n))
      .slice(0, 5);
    return { total, miss, evTotal, bySpot, byPos, byType, top };
  }

  /* ───────── 리플레이 ─────────
   * 기록(history 항목)으로 엔진을 같은 카드·같은 액션으로 다시 돌림.
   * 반환 steps[i] = { label, snap(직렬화 상태), actor(pid|null), rec } — snap 은 rec 적용 "직전" 상태 */
  function replay(h) {
    const seats = h.seats || Math.max(...h.players.map((p) => p.id)) + 1;
    const byId = {};
    for (const p of h.players) byId[p.id] = p;
    const players = [];
    for (let i = 0; i < seats; i++) {
      const hp = byId[i];
      players.push(hp ? { name: hp.name, stack: hp.start, isHuman: hp.isHuman, profile: hp.profile } : { name: '-', stack: 0 });
    }
    const g = new H.Game({ players, sb: h.sb, bb: h.bb, ante: h.ante || 0, bbAnte: !!h.bbAnte, mode: 'cash', autoRebuy: false });
    g.handNo = h.handNo - 1;
    const holes = {};
    for (const p of h.players) holes[p.id] = p.cards;
    g.startHand({ button: h.button, holes, board: h.board });
    const steps = [];
    const acts = h.actions.filter((a) => a.type !== 'post');
    const flush = () => { while (g.runoutPending) { g.dealNextStreet(); steps.push({ label: STREET_KO[g.street] || '', snap: g.serialize({ history: false }), actor: null }); } };
    steps.push({ label: '시작', snap: g.serialize({ history: false }), actor: null });
    for (const a of acts) {
      flush();
      if (g.handOver) break;
      const snap = g.serialize({ history: false });
      const street = g.street;
      steps[steps.length - 1].next = { pid: a.pid, rec: a, street };
      g.act(a.pid, a.type === 'bet' ? 'raise' : a.type, a.to);
      steps.push({ label: `${g.players[a.pid].name} ${KIND_KO[a.type] || a.type}${a.to && (a.type === 'raise' || a.type === 'bet') ? ' ' + a.to : ''}`, snap: g.serialize({ history: false }), actor: a.pid, rec: a, before: snap, street });
    }
    flush();
    return { steps, game: g, seats };
  }

  // 리플레이 중 특정 단계의 결정을 다시 분석 (rec 적용 직전 상태에서 advise)
  function reviewStep(step, iters) {
    if (!step || !step.before || step.actor == null) return null;
    const g = H.Game.restore(step.before);
    const p = g.players[step.actor];
    const adv = H.Strategy.advise(g, p, { iters: iters || 600 });
    const type = step.rec.allIn && step.rec.type !== 'call' ? 'allin' : step.rec.type;
    const ev = evalDecision(g, p, adv, type === 'bet' ? 'raise' : type, { iters });
    return { adv, ev, game: g, player: p };
  }

  /* ───────── 핸드 히스토리 텍스트 ───────── */
  function handText(h, opts) {
    opts = opts || {};
    const heroId = (h.players.find((p) => p.isHuman) || {}).id;
    const name = (id) => (h.players.find((p) => p.id === id) || { name: '#' + id }).name;
    const n = (x) => Math.round(x).toLocaleString('en-US');
    const L = [];
    L.push(`홀덤 트레이너 핸드 #${h.handNo} — NL ${n(h.sb)}/${n(h.bb)}${h.ante ? ` 앤티 ${n(h.ante)}${h.bbAnte ? '(BB)' : ''}` : ''} · ${h.players.length}명 참여`);
    L.push(`버튼: ${name(h.button)}`);
    for (const p of h.players) L.push(`  ${p.pos.padEnd(6)} ${p.name} (${n(p.start || 0)})`);
    L.push('*** 홀카드 ***');
    for (const p of h.players) {
      if (p.id === heroId || p.shown || opts.allCards) L.push(`  ${p.name}: ${p.cards.map(cardTxt).join(' ')}`);
    }
    let street = 'preflop';
    L.push('*** 프리플랍 ***');
    const boardAt = { flop: 3, turn: 4, river: 5 };
    for (const a of h.actions) {
      if (a.street !== street) {
        street = a.street;
        L.push(`*** ${STREET_KO[street]} *** [${h.board.slice(0, boardAt[street]).map(cardTxt).join(' ')}]`);
      }
      let t;
      if (a.type === 'post') t = a.blind === 'ANTE' ? `앤티 ${n(a.amount)}` : `${a.blind} ${n(a.amount)}`;
      else if (a.type === 'raise' || a.type === 'bet') t = `${KIND_KO[a.type]} ${n(a.to)}`;
      else if (a.type === 'call') t = `콜 ${n(a.amount)}`;
      else t = KIND_KO[a.type];
      L.push(`  ${name(a.pid)}: ${t}${a.allIn ? ' (올인)' : ''}`);
    }
    // 액션 없이 런아웃된 스트리트
    const ORDER = ['preflop', 'flop', 'turn', 'river'];
    for (const s of ['flop', 'turn', 'river']) {
      if (h.board.length >= boardAt[s] && ORDER.indexOf(s) > ORDER.indexOf(street)) L.push(`*** ${STREET_KO[s]} *** [${h.board.slice(0, boardAt[s]).map(cardTxt).join(' ')}]`);
    }
    L.push('*** 결과 ***');
    if (h.board.length) L.push(`  보드 [${h.board.map(cardTxt).join(' ')}]`);
    for (const p of h.players) if (p.shown) L.push(`  ${p.name}: ${p.cards.map(cardTxt).join(' ')} — ${p.handName}`);
    for (const pot of (h.result && h.result.pots) || []) {
      L.push(`  ${pot.winners.map(name).join(', ')} ${n(pot.amount)} 획득${pot.handName ? ` (${pot.handName})` : ''}${h.result.pots.length > 1 ? (pot.index ? ` [사이드${pot.index}]` : ' [메인]') : ''}`);
    }
    for (const p of h.players) if (p.net) L.push(`  ${p.name} ${p.net > 0 ? '+' : ''}${n(p.net)}`);
    return L.join('\n');
  }

  H.Review = { parseCards, pickHand, cardTxt, cardPretty, evalDecision, decisionRecord, spotOf, leaks, replay, reviewStep, handText, KIND_KO, STREET_KO };
})(typeof window !== 'undefined' ? window : globalThis);
