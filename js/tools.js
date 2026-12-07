/* 연습 도구: 프리플랍 드릴 · C벳 퀴즈 · 승률 계산기 · 푸시/폴드 내시 · ICM */
(function () {
  'use strict';
  const H = window.Holdem;
  const { RANKS, SUITS, SUIT_SYMBOL } = H.Cards;
  const Rg = H.Ranges, St = H.Strategy, Rv = H.Review, Ev = H.Evaluator;
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const pc = (x, d) => (x * 100).toFixed(d || 0) + '%';
  const rnd = () => H.Cards.random();
  const pickOne = (a) => a[Math.floor(rnd() * a.length)];
  const NAMES = ['나', '민준', '서연', '도윤', '지우', '하준', '서윤', '시우', '하은'];
  const STORE = 'holdemTrainer.drill.v1';

  function cardHTML(c) {
    if (c == null) return '<div class="card slot"></div>';
    const r = RANKS[c >> 2], s = SUITS[c & 3];
    return `<div class="card ${s}"><span>${r === 'T' ? '10' : r}</span><span class="s">${SUIT_SYMBOL[s]}</span></div>`;
  }

  // 차트 그리드 (레이즈/콜/폴드 비율 색칠)
  function gridHTML(raise, call, mark, opts) {
    opts = opts || {};
    let html = '';
    for (const row of Rg.GRID) for (const lab of row) {
      const r = raise.get(lab) || 0;
      const c = (1 - r) * ((call && call.get(lab)) || 0);
      const a = r * 100, b = (r + c) * 100;
      const txt = opts.text ? opts.text(lab) : lab;
      html += `<div class="rc ${lab === mark ? 'mine' : ''}" title="${lab}: ${opts.title ? opts.title(lab) : `레이즈 ${Math.round(r * 100)}% · 콜 ${Math.round(c * 100)}%`}"
        style="background:linear-gradient(to right, var(--raise) 0 ${a}%, var(--call) ${a}% ${b}%, #2b333c ${b}% 100%)">${txt}</div>`;
    }
    return html;
  }

  /* ───────── 탭 ───────── */
  $('toolTabs').onclick = (e) => {
    const t = e.target.dataset.t;
    if (!t) return;
    document.querySelectorAll('#toolTabs button').forEach((b) => b.classList.toggle('on', b.dataset.t === t));
    document.querySelectorAll('.tool').forEach((s) => s.classList.toggle('hidden', s.id !== 't-' + t));
    if (t === 'post' && !post.cur) post.next();
    if (t === 'pf' && !$('pfPush').innerHTML) runPF();
    if (t === 'icm' && !$('icmOut').innerHTML) runICM();
    try { history.replaceState(null, '', '#' + t); } catch (err) { /* file:// */ }
  };

  /* ───────── 저장 ───────── */
  const db = (() => {
    let d;
    try { d = JSON.parse(localStorage.getItem(STORE) || 'null'); } catch (e) { d = null; }
    return d || { pre: { n: 0, ok: 0, by: {} }, post: { n: 0, ok: 0 }, queue: [], counter: 0 };
  })();
  const save = () => { try { localStorage.setItem(STORE, JSON.stringify(db)); } catch (e) { /* 무시 */ } };

  /* ═════════ 프리플랍 드릴 ═════════ */
  const TYPE_KO = { rfi: '오픈', vs: '오픈에 대응', tb: '3벳 대응' };

  // 상황 만들기: 엔진에 실제 액션을 스크립트로 넣어서 Strategy.advise 가 판단하게 함
  function buildPre(sp) {
    const players = Array.from({ length: sp.n }, (_, i) => ({ name: NAMES[i], stack: 10000, isHuman: i === 0 }));
    const g = new H.Game({ players, sb: 50, bb: 100, autoRebuy: false });
    const button = g.buttonFor(0, sp.label);
    if (button == null) return null;
    g.startHand({ button, holes: sp.hand ? { 0: sp.hand } : {} });
    // 프리플랍 액션 순서
    const seq = [g.toAct];
    while (seq.length < sp.n) seq.push(g.nextSeat(seq[seq.length - 1], (p) => p.inHand).id);
    const h = seq.indexOf(0);
    const plan = {};
    if (sp.type === 'vs') {
      if (h < 1) return null;
      const opener = seq[Math.floor(sp.r * h)];
      plan[opener] = g.players[opener].posKey === 'SB' ? 300 : 250;
    } else if (sp.type === 'tb') {
      if (h >= sp.n - 1) return null;
      const tb = seq[h + 1 + Math.floor(sp.r * (sp.n - 1 - h))];
      plan[tb] = g.players[tb].posKey === 'SB' || g.players[tb].posKey === 'BB' ? 1100 : 800;
      plan[0] = g.players[0].posKey === 'SB' ? 300 : 250;
    } else if (h >= sp.n - 1 && sp.n > 2) return null; // BB 는 오픈할 수 없음
    let guard = 0, heroOpened = false;
    while (!g.handOver && guard++ < 40) {
      const pid = g.toAct;
      if (pid === 0) {
        if (sp.type === 'tb' && !heroOpened) { g.act(0, 'raise', plan[0]); heroOpened = true; continue; }
        break;
      }
      if (plan[pid] && !(sp.type === 'tb' && !heroOpened)) { g.act(pid, 'raise', plan[pid]); delete plan[pid]; }
      else g.act(pid, 'fold');
    }
    if (g.handOver || g.toAct !== 0) return null;
    return g;
  }

  function validLabels(n, type) {
    const labels = H.Game.positionLabels(n).map((l) => (l.posKey === 'HU_BTN' ? 'BTN' : l.posLabel));
    // 액션 순서: UTG... BTN, SB, BB (헤즈업: BTN, BB)
    const order = n === 2 ? ['BTN', 'BB'] : labels.slice(3).concat(['BTN', 'SB', 'BB']);
    if (type === 'rfi') return order.slice(0, -1);
    if (type === 'vs') return order.slice(1);
    return order.slice(0, -1);
  }

  const FQ = (ch, lab) => { const r = ch.raise.get(lab) || 0; return r + (1 - r) * (ch.call.get(lab) || 0); };
  function boundaryHand(chartKey) {
    const ch = Rg.getChart(chartKey);
    const HR = St.handRank();
    let W = 0;
    for (const lab of Rg.ALL_LABELS) W += FQ(ch, lab) * Rg.combosOf(lab).length;
    W = (W / 1326) * 100;
    const edge = Rg.ALL_LABELS.filter((lab) => {
      const f = FQ(ch, lab), t = HR[lab].topPct;
      return (f > 0 && f < 1) || (f === 0 && t >= W && t <= W + 12) || (f === 1 && t >= W - 10 && t <= W);
    });
    let lab;
    if (edge.length && rnd() < 0.65) lab = pickOne(edge);
    else { // 콤보 수 가중 랜덤
      let x = rnd() * 1326;
      for (const l of Rg.ALL_LABELS) { x -= Rg.combosOf(l).length; if (x <= 0) { lab = l; break; } }
      lab = lab || 'AA';
    }
    const cs = pickOne(Rg.combosOf(lab));
    return rnd() < 0.5 ? [cs[0], cs[1]] : [cs[1], cs[0]];
  }

  const pre = { cur: null, answered: false };
  function preTypes() {
    const t = [];
    if ($('preRFI').checked) t.push('rfi');
    if ($('preVS').checked) t.push('vs');
    if ($('pre3B').checked) t.push('tb');
    return t.length ? t : ['rfi'];
  }
  pre.next = function () {
    db.counter++;
    const types = preTypes();
    const n = +$('preN').value;
    let sp = null, g = null, fromQueue = null;
    const due = db.queue.filter((q) => q.due <= db.counter && q.sp.n === n && types.includes(q.sp.type));
    if (due.length && !db.lastReview) {
      fromQueue = due[0];
      sp = Object.assign({}, fromQueue.sp);
      g = buildPre(sp);
    }
    for (let tries = 0; !g && tries < 60; tries++) {
      const type = pickOne(types);
      sp = { n, type, label: pickOne(validLabels(n, type)), r: rnd(), hand: null };
      const g0 = buildPre(sp);
      if (!g0) continue;
      const adv0 = St.advise(g0, g0.players[0], { iters: 150 });
      sp.hand = adv0.chartKey ? boundaryHand(adv0.chartKey) : null;
      g = sp.hand ? buildPre(sp) : null;
    }
    if (!g) { $('preSit').textContent = '상황을 만들지 못했습니다. 옵션을 바꿔 보세요.'; return; }
    const hero = g.players[0];
    const adv = St.advise(g, hero, { iters: 400 });
    pre.cur = { sp, g, adv, fromQueue };
    db.lastReview = !!fromQueue;
    pre.answered = false;
    // 상황 설명
    const acts = g.actions.filter((a) => a.type !== 'post' && a.type !== 'fold');
    const desc = acts.length ? acts.map((a) => `${a.pid === 0 ? '나' : g.players[a.pid].posLabel} ${a.type === 'raise' ? (a.raisesBefore === 0 ? '오픈' : a.raisesBefore === 1 ? '3벳' : '레이즈') + ' ' + a.to / 100 + 'BB' : a.type === 'call' ? '콜' : a.type}`).join(' → ') + ' · 나머지 폴드' : '앞에서 모두 폴드';
    $('preSit').innerHTML = `<span class="tag-type">${TYPE_KO[sp.type]}${fromQueue ? ' · 복습' : ''}</span> ${n}인 100BB · 내 포지션 <b>${hero.posLabel}</b><br><span class="muted">${esc(desc)}</span>`;
    $('preHand').innerHTML = hero.cards.slice().sort((x, y) => y - x).map(cardHTML).join('') + `<span class="hand-lab">${Rg.handClass(hero.cards[0], hero.cards[1])}</span>`;
    const L = adv.L;
    const raiseLab = sp.type === 'rfi' ? '레이즈 (오픈)' : sp.type === 'vs' ? '3벳' : '4벳';
    $('preBtns').innerHTML = `<button class="act fold" data-a="fold">폴드 <kbd>F</kbd></button>
      <button class="act call" data-a="call">${sp.type === 'rfi' ? '림프' : '콜'} ${(L.toCall / 100).toFixed(L.toCall % 100 ? 1 : 0)}BB <kbd>C</kbd></button>
      <button class="act raise" data-a="raise">${raiseLab} <kbd>R</kbd></button>`;
    $('preFb').innerHTML = '';
    $('preGrid').innerHTML = '';
    $('preInfo').innerHTML = '';
    renderPreScore();
  };
  function answerPre(a) {
    if (!pre.cur || pre.answered) { if (pre.answered) pre.next(); return; }
    pre.answered = true;
    const { adv, sp, fromQueue, g } = pre.cur;
    const fr = { fold: adv.pFold, call: adv.pCall, raise: adv.pRaise };
    const best = Object.keys(fr).sort((x, y) => fr[y] - fr[x])[0];
    const ok = fr[a] >= 0.25 || a === best;
    db.pre.n++; if (ok) db.pre.ok++;
    const by = (db.pre.by[sp.type] = db.pre.by[sp.type] || { n: 0, ok: 0 });
    by.n++; if (ok) by.ok++;
    db.pre.streak = ok ? (db.pre.streak || 0) + 1 : 0;
    // 간격 반복 큐
    if (fromQueue) {
      if (ok) { fromQueue.streak = (fromQueue.streak || 0) + 1; fromQueue.due = db.counter + 8; if (fromQueue.streak >= 2) db.queue.splice(db.queue.indexOf(fromQueue), 1); }
      else { fromQueue.streak = 0; fromQueue.due = db.counter + 3; }
    } else if (!ok) {
      db.queue.push({ sp: Object.assign({}, sp), due: db.counter + 3, streak: 0 });
      if (db.queue.length > 40) db.queue.shift();
    }
    save();
    const KO = { fold: '폴드', call: sp.type === 'rfi' ? '림프' : '콜', raise: '레이즈' };
    document.querySelectorAll('#preBtns button').forEach((b) => {
      b.disabled = true;
      b.classList.toggle('suggest', b.dataset.a === best);
      b.classList.toggle('picked', b.dataset.a === a);
    });
    $('preFb').innerHTML = `<div class="${ok ? 'fb-ok' : 'fb-bad'}">${ok ? '✓ 정답' : '✗ 오답'} — 권장: ${['raise', 'call', 'fold'].filter((k) => fr[k] > 0.005).map((k) => `${KO[k]} ${pc(fr[k])}`).join(' / ')}</div>
      <div class="small muted">${esc(adv.situation || '')}${(adv.notes || []).length ? '<br>' + adv.notes.map(esc).join('<br>') : ''}</div>
      <button class="primary" id="preNext">다음 문제 <kbd>Space</kbd></button>`;
    $('preNext').onclick = pre.next;
    if (adv.chartKey) {
      const ch = Rg.getChart(adv.chartKey);
      const hand = Rg.handClass(g.players[0].cards[0], g.players[0].cards[1]);
      $('preGrid').innerHTML = gridHTML(ch.raise, ch.call, hand);
      $('preInfo').innerHTML = `<b>${esc(ch.title)}</b> · 레이즈 ${Rg.rangePct(ch.raise).toFixed(1)}%`;
    }
    renderPreScore();
  }
  function renderPreScore() {
    const p = db.pre;
    const by = Object.entries(p.by).map(([k, v]) => `${TYPE_KO[k]} ${v.n ? pc(v.ok / v.n) : '-'}`).join(' · ');
    $('preScore').innerHTML = `정답률 <b>${p.n ? pc(p.ok / p.n) : '-'}</b> (${p.ok}/${p.n}) · 연속 ${p.streak || 0} · 복습 대기 ${db.queue.length}<br><span class="muted small">${by}</span>`;
  }
  $('preBtns').onclick = (e) => { const b = e.target.closest('button'); if (b && b.dataset.a) answerPre(b.dataset.a); };
  for (const id of ['preN', 'preRFI', 'preVS', 'pre3B']) $(id).onchange = pre.next;
  $('preReset').onclick = () => {
    if (!confirm('드릴 기록과 복습 대기열을 초기화할까요?')) return;
    db.pre = { n: 0, ok: 0, by: {} }; db.post = { n: 0, ok: 0 }; db.queue = []; save(); renderPreScore(); renderPostScore();
  };

  /* ═════════ C벳 퀴즈 ═════════ */
  const post = { cur: null, answered: false };
  function sampleFromChart(map, dead) {
    const list = [];
    let tot = 0;
    for (const [lab, f] of map) if (f > 0) for (const [a, b] of Rg.combosOf(lab)) if (!dead.has(a) && !dead.has(b)) { list.push([a, b, f]); tot += f; }
    let x = rnd() * tot;
    for (const c of list) { x -= c[2]; if (x <= 0) return [c[0], c[1]]; }
    return [list[0][0], list[0][1]];
  }
  post.next = function () {
    let mode = document.querySelector('[name=postMode]:checked').value;
    if (mode === 'any') mode = rnd() < 0.5 ? 'btn' : 'bb';
    const players = Array.from({ length: 6 }, (_, i) => ({ name: NAMES[i], stack: 10000, isHuman: i === 0 }));
    const g = new H.Game({ players, sb: 50, bb: 100, autoRebuy: false });
    let hand;
    if (mode === 'btn') hand = sampleFromChart(Rg.getChart('RFI:BTN').raise, new Set());
    else {
      const ch = Rg.getChart(Rg.vsOpenKey('BTN', 'BB'));
      const m = new Map();
      for (const [lab, c] of ch.call) m.set(lab, c * (1 - (ch.raise.get(lab) || 0)));
      hand = sampleFromChart(m, new Set());
    }
    const deck = [];
    for (let c = 0; c < 52; c++) if (c !== hand[0] && c !== hand[1]) deck.push(c);
    const board = [];
    while (board.length < 3) { const k = Math.floor(rnd() * deck.length); board.push(deck.splice(k, 1)[0]); }
    g.startHand({ button: g.buttonFor(0, mode === 'btn' ? 'BTN' : 'BB'), holes: { 0: hand }, board });
    const btn = g.players.find((p) => p.posLabel === 'BTN').id, bb = g.players.find((p) => p.posLabel === 'BB').id;
    let guard = 0;
    while (g.street === 'preflop' && !g.handOver && guard++ < 20) {
      const pid = g.toAct;
      if (pid === btn && g.raiseCount === 0) g.act(pid, 'raise', 250);
      else if (pid === bb) g.act(pid, 'call');
      else g.act(pid, 'fold');
    }
    let size = null;
    g.act(bb, 'check');
    if (mode === 'bb') {
      size = rnd() < 0.5 ? 0.33 : 0.66;
      g.act(btn, 'raise', Math.round(g.pot() * size));
    }
    const hero = g.players[0];
    const adv = St.advise(g, hero, { iters: 1200 });
    const info = H.Guide.analyze(g, hero, { iters: 1200, advice: adv });
    post.cur = { g, adv, info, mode, size };
    post.answered = false;
    $('postSit').innerHTML = mode === 'btn'
      ? `<span class="tag-type">C벳 결정</span> 나 <b>BTN</b> 2.5BB 오픈 → BB 콜 → 플랍에서 BB <b>체크</b>. 팟 ${(g.pot() / 100).toFixed(1)}BB`
      : `<span class="tag-type">C벳 대응</span> 나 <b>BB</b>: BTN 2.5BB 오픈에 콜 → 나 체크 → BTN <b>${Math.round(size * 100)}% 팟 벳</b> (${(adv.L.toCall / 100).toFixed(1)}BB). 팟 ${(g.pot() / 100).toFixed(1)}BB`;
    $('postBoard').innerHTML = g.board.map(cardHTML).join('');
    $('postHand').innerHTML = hero.cards.slice().sort((x, y) => y - x).map(cardHTML).join('') + `<span class="hand-lab">${Ev.describe(Ev.evaluate(hero.cards.concat(g.board)))}</span>`;
    $('postBtns').innerHTML = mode === 'btn'
      ? `<button class="act call" data-a="call">체크 <kbd>C</kbd></button><button class="act raise" data-a="raise">벳 <kbd>R</kbd></button>`
      : `<button class="act fold" data-a="fold">폴드 <kbd>F</kbd></button><button class="act call" data-a="call">콜 <kbd>C</kbd></button><button class="act raise" data-a="raise">레이즈 <kbd>R</kbd></button>`;
    $('postFb').innerHTML = '';
    renderPostScore();
  };
  function answerPost(a) {
    if (!post.cur || post.answered) { if (post.answered) post.next(); return; }
    post.answered = true;
    const { adv, info, mode } = post.cur;
    const L = adv.L;
    const fr = L.toCall > 0 ? { fold: adv.pFold, call: adv.pCall, raise: adv.pRaise } : { call: adv.pCall + adv.pFold, raise: adv.pRaise };
    const best = Object.keys(fr).sort((x, y) => fr[y] - fr[x])[0];
    const ok = (fr[a] || 0) >= 0.3 || a === best;
    db.post.n++; if (ok) db.post.ok++;
    db.post.streak = ok ? (db.post.streak || 0) + 1 : 0;
    save();
    const KO = mode === 'btn' ? { call: '체크', raise: `벳 ${(adv.raiseTo / 100).toFixed(1)}BB` } : { fold: '폴드', call: '콜', raise: `레이즈 ${(adv.raiseTo / 100).toFixed(1)}BB` };
    document.querySelectorAll('#postBtns button').forEach((b) => {
      b.disabled = true;
      b.classList.toggle('suggest', b.dataset.a === best);
      b.classList.toggle('picked', b.dataset.a === a);
    });
    $('postFb').innerHTML = `<div class="${ok ? 'fb-ok' : 'fb-bad'}">${ok ? '✓ 가이드와 일치' : '✗ 가이드와 다름'} — 권장: ${Object.keys(fr).filter((k) => fr[k] > 0.005).map((k) => `${KO[k]} ${pc(fr[k])}`).join(' / ')}</div>
      <div class="post-why"><b>${esc(info.headline)}</b><ul>${info.why.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>
      ${info.sections.slice(0, 2).map((s) => `<div class="small"><b>${esc(s.title)}</b>: ${s.items.slice(0, 4).map((it) => `${esc(it.label)} ${esc(it.value)}`).join(' · ')}</div>`).join('')}</div>
      <button class="primary" id="postNext">다음 문제 <kbd>Space</kbd></button>`;
    $('postNext').onclick = post.next;
    renderPostScore();
  }
  function renderPostScore() {
    const p = db.post;
    $('postScore').innerHTML = `일치율 <b>${p.n ? pc(p.ok / p.n) : '-'}</b> (${p.ok}/${p.n}) · 연속 ${p.streak || 0}`;
  }
  $('postBtns').onclick = (e) => { const b = e.target.closest('button'); if (b && b.dataset.a) answerPost(b.dataset.a); };
  document.querySelectorAll('[name=postMode]').forEach((r) => (r.onchange = post.next));

  // 단축키 (드릴 탭)
  document.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
    const k = e.key.toLowerCase();
    const on = document.querySelector('#toolTabs .on').dataset.t;
    const map = { f: 'fold', c: 'call', x: 'call', r: 'raise' };
    if (on === 'pre') {
      if (k === ' ') { e.preventDefault(); if (pre.answered) pre.next(); }
      else if (map[k] && !pre.answered) answerPre(map[k]);
    } else if (on === 'post') {
      if (k === ' ') { e.preventDefault(); if (post.answered) post.next(); }
      else if (map[k] && !post.answered && document.querySelector(`#postBtns [data-a=${map[k]}]`)) answerPost(map[k]);
    }
  });

  /* ═════════ 승률 계산기 ═════════ */
  let eqN = 0;
  function addEqRow(v) {
    if (eqN >= 9) return;
    eqN++;
    const div = document.createElement('div');
    div.className = 'eq-row';
    div.innerHTML = `<span class="eq-name">P${eqN}</span><input class="eq-in" placeholder="AhKd · QQ+ · 비우면 랜덤" value="${esc(v || '')}" autocomplete="off" />
      <span class="eq-res"></span><button class="small-btn eq-del" title="삭제">✕</button>`;
    div.querySelector('.eq-del').onclick = () => { if (document.querySelectorAll('.eq-row').length > 2) { div.remove(); renumber(); } };
    $('eqRows').appendChild(div);
  }
  function renumber() { eqN = 0; document.querySelectorAll('.eq-row .eq-name').forEach((s) => (s.textContent = 'P' + ++eqN)); }
  $('eqAdd').onclick = () => addEqRow('');
  addEqRow('AhKh'); addEqRow('QQ'); addEqRow('');

  let eqJob = 0;
  function runEq() {
    const job = ++eqJob;
    const rows = [...document.querySelectorAll('.eq-row')];
    let board;
    try { board = Rv.parseCards($('eqBoard').value); if (board.length > 5) throw new Error('보드는 최대 5장'); }
    catch (e) { $('eqProg').textContent = e.message; return; }
    const dead = new Set(board);
    const specs = [];
    try {
      for (const r of rows) {
        const v = r.querySelector('.eq-in').value.trim();
        if (!v) { specs.push(null); continue; }
        if (/^([2-9TJQKA][shdc]\s*){2}$/i.test(v.replace(/10/g, 'T'))) {
          const cs = Rv.parseCards(v);
          if (cs.some((c) => dead.has(c))) throw new Error(`${v}: 이미 쓰인 카드`);
          cs.forEach((c) => dead.add(c));
          specs.push([[cs[0], cs[1], 1]]);
        } else {
          const map = Rg.parseRange(v.toUpperCase().replace(/S\b/g, 's').replace(/O\b/g, 'o'));
          const list = [];
          for (const [lab, f] of map) for (const [a, b] of Rg.combosOf(lab)) list.push([a, b, f]);
          if (!list.length) throw new Error(`${v}: 해석할 수 없는 레인지`);
          specs.push(list);
        }
      }
    } catch (e) { $('eqProg').textContent = e.message; return; }
    const n = specs.length;
    const win = new Float64Array(n), tieC = new Float64Array(n), share = new Float64Array(n);
    let done = 0;
    const MAX = 60000;
    const used = new Uint8Array(52), hands = new Array(n), scores = new Array(n), h7 = new Array(7);
    const pickW = (list) => {
      // 가중 랜덤 (대부분 가중치 1)
      for (let t = 0; t < 30; t++) {
        const c = list[Math.floor(rnd() * list.length)];
        if (c[2] < 1 && rnd() > c[2]) continue;
        return c;
      }
      return list[Math.floor(rnd() * list.length)];
    };
    const step = () => {
      if (job !== eqJob) return;
      const t0 = performance.now();
      while (performance.now() - t0 < 40 && done < MAX) {
        used.fill(0);
        for (const c of board) used[c] = 1;
        let okAll = true;
        // 지정 카드 먼저, 레인지, 랜덤 순
        for (let i = 0; i < n && okAll; i++) {
          const sp = specs[i];
          if (sp && sp.length === 1) { hands[i] = sp[0]; used[sp[0][0]] = used[sp[0][1]] = 1; }
        }
        for (let i = 0; i < n && okAll; i++) {
          const sp = specs[i];
          if (sp && sp.length === 1) continue;
          let got = null;
          for (let t = 0; t < 40 && !got; t++) {
            let a, b;
            if (sp) { const c = pickW(sp); a = c[0]; b = c[1]; }
            else { a = Math.floor(rnd() * 52); b = Math.floor(rnd() * 52); if (a === b) continue; }
            if (!used[a] && !used[b]) got = [a, b];
          }
          if (!got) { okAll = false; break; }
          hands[i] = got; used[got[0]] = used[got[1]] = 1;
        }
        if (!okAll) { done++; continue; }
        const bd = board.slice();
        while (bd.length < 5) { const c = Math.floor(rnd() * 52); if (!used[c]) { used[c] = 1; bd.push(c); } }
        let best = -1, cnt = 0;
        for (let i = 0; i < n; i++) {
          h7[0] = hands[i][0]; h7[1] = hands[i][1];
          for (let k = 0; k < 5; k++) h7[k + 2] = bd[k];
          scores[i] = Ev.evaluate(h7);
          if (scores[i] > best) { best = scores[i]; cnt = 1; } else if (scores[i] === best) cnt++;
        }
        for (let i = 0; i < n; i++) if (scores[i] === best) { if (cnt === 1) win[i]++; else tieC[i]++; share[i] += 1 / cnt; }
        done++;
      }
      const tot = Math.max(1, done);
      rows.forEach((r, i) => {
        r.querySelector('.eq-res').innerHTML = `<b>${pc(share[i] / tot, 1)}</b> <span class="muted small">승 ${pc(win[i] / tot, 1)} · 무 ${pc(tieC[i] / tot, 1)}</span><i class="eq-bar" style="width:${(share[i] / tot) * 100}%"></i>`;
      });
      $('eqProg').textContent = done < MAX ? `계산 중… ${done.toLocaleString()}회` : `${done.toLocaleString()}회 시뮬레이션 (오차 ±${(100 / Math.sqrt(done)).toFixed(1)}%p)`;
      if (done < MAX) setTimeout(step, 0);
    };
    step();
  }
  $('eqRun').onclick = runEq;
  $('eqBoard').onkeydown = (e) => { if (e.key === 'Enter') runEq(); };
  $('eqRows').addEventListener('keydown', (e) => { if (e.key === 'Enter') runEq(); });

  /* ═════════ 푸시/폴드 (헤즈업 내시 근사) ═════════ */
  const PF = (() => {
    const P = H.PFEQ;
    const n = P.labels.length;
    const eq = new Float64Array(n * n);
    for (let i = 0; i < n * n; i++) eq[i] = P.permille[i] / 1000;
    const w = P.labels.map((l) => Rg.combosOf(l).length);
    return { n, eq, w, labels: P.labels };
  })();
  // S = 유효 스택(BB). SB 0.5 / BB 1 포스트. 반환: push[i], call[j] (0..1 빈도)
  function nash(S, iters) {
    const { n, eq, w } = PF;
    iters = iters || 250;
    const push = new Float64Array(n).fill(1), call = new Float64Array(n).fill(0.5);
    const br = new Float64Array(n);
    for (let k = 1; k <= iters; k++) {
      // BB 최선 응답
      let tw = 0;
      for (let i = 0; i < n; i++) tw += w[i] * push[i];
      for (let j = 0; j < n; j++) {
        let e = 0;
        for (let i = 0; i < n; i++) e += w[i] * push[i] * eq[j * n + i];
        e = tw ? e / tw : 0.5;
        br[j] = e * 2 * S - S > -1 ? 1 : 0; // 콜 EV vs 폴드(−1BB)
      }
      for (let j = 0; j < n; j++) call[j] += (br[j] - call[j]) / (k + 1);
      // SB 최선 응답
      let cw = 0;
      for (let j = 0; j < n; j++) cw += w[j] * call[j];
      const pc_ = cw / 1326;
      for (let i = 0; i < n; i++) {
        let e = 0;
        for (let j = 0; j < n; j++) e += w[j] * call[j] * eq[i * n + j];
        e = cw ? e / cw : 0.5;
        const evPush = (1 - pc_) * 1 + pc_ * (e * 2 * S - S);
        br[i] = evPush > -0.5 ? 1 : 0;
      }
      for (let i = 0; i < n; i++) push[i] += (br[i] - push[i]) / (k + 1);
    }
    return { push, call };
  }
  const toMap = (arr) => { const m = new Map(); PF.labels.forEach((l, i) => m.set(l, arr[i] >= 0.5 ? 1 : arr[i] > 0.1 ? arr[i] : 0)); return m; };
  const pct169 = (arr) => { let s = 0; PF.labels.forEach((l, i) => (s += (arr[i] >= 0.5 ? 1 : 0) * PF.w[i])); return (s / 1326) * 100; };
  function runPF() {
    const S = Math.max(1, Math.min(30, +$('pfStack').value || 10));
    $('pfProg').textContent = '계산 중…';
    setTimeout(() => {
      const r = nash(S, 300);
      const idx = new Map(PF.labels.map((l, i) => [l, i]));
      $('pfPush').innerHTML = gridHTML(toMap(r.push), null, '', { title: (l) => `푸시 ${pc(r.push[idx.get(l)])}` });
      $('pfCall').innerHTML = gridHTML(toMap(r.call), null, '', { title: (l) => `콜 ${pc(r.call[idx.get(l)])}` });
      $('pfPushPct').textContent = `${pct169(r.push).toFixed(1)}% 핸드`;
      $('pfCallPct').textContent = `${pct169(r.call).toFixed(1)}% 핸드`;
      $('pfProg').textContent = `${S}BB 기준`;
    }, 20);
  }
  function runPFTable() {
    const maxP = new Float64Array(PF.n), maxC = new Float64Array(PF.n);
    let S = 1;
    const stepS = () => {
      const r = nash(S, 200);
      for (let i = 0; i < PF.n; i++) { if (r.push[i] >= 0.5) maxP[i] = S; if (r.call[i] >= 0.5) maxC[i] = S; }
      $('pfProg').textContent = `스택별 계산 중… ${S}/25BB`;
      if (S < 25) { S++; setTimeout(stepS, 0); return; }
      const idx = new Map(PF.labels.map((l, i) => [l, i]));
      const fmtS = (v) => (v >= 25 ? '25+' : v ? String(v) : '');
      const shade = (arr) => { const m = new Map(); PF.labels.forEach((l, i) => m.set(l, arr[i] / 25)); return m; };
      $('pfPush').innerHTML = gridHTML(shade(maxP), null, '', { text: (l) => `<small>${l}</small><br>${fmtS(maxP[idx.get(l)])}`, title: (l) => `최대 ${fmtS(maxP[idx.get(l)]) || '-'}BB까지 푸시` });
      $('pfCall').innerHTML = gridHTML(shade(maxC), null, '', { text: (l) => `<small>${l}</small><br>${fmtS(maxC[idx.get(l)])}`, title: (l) => `최대 ${fmtS(maxC[idx.get(l)]) || '-'}BB까지 콜` });
      $('pfPushPct').textContent = '(숫자 = 최대 푸시 스택 BB)';
      $('pfCallPct').textContent = '(숫자 = 최대 콜 스택 BB)';
      $('pfProg').textContent = '스택별 표 완료 — 색이 진할수록 깊은 스택에서도 플레이';
    };
    setTimeout(stepS, 20);
  }
  $('pfRun').onclick = runPF;
  $('pfTable').onclick = runPFTable;
  $('pfStack').onkeydown = (e) => { if (e.key === 'Enter') runPF(); };

  /* ═════════ ICM (Malmuth-Harville) ═════════ */
  function icm(stacks, pays) {
    const n = stacks.length;
    const total = stacks.reduce((a, b) => a + b, 0);
    const eqv = new Array(n).fill(0);
    const memo = new Map();
    // 남은 플레이어 집합 mask, 순위 place 부터 상금 배분 시 각자의 기대 상금
    function rec(mask, place, rem) {
      if (place >= pays.length || !mask) return null;
      const key = mask * 16 + place;
      if (memo.has(key)) return memo.get(key);
      const out = new Array(n).fill(0);
      for (let i = 0; i < n; i++) {
        if (!(mask & (1 << i)) || !stacks[i]) continue;
        const p = stacks[i] / rem;
        out[i] += p * pays[place];
        const sub = rec(mask & ~(1 << i), place + 1, rem - stacks[i]);
        if (sub) for (let j = 0; j < n; j++) out[j] += p * sub[j];
      }
      memo.set(key, out);
      return out;
    }
    const r = rec((1 << n) - 1, 0, total) || eqv;
    return r;
  }
  function runICM() {
    const nums = (s) => s.split(/[,\s]+/).map(Number).filter((x) => isFinite(x) && x >= 0);
    const stacks = nums($('icmStacks').value).slice(0, 12), pays = nums($('icmPay').value);
    if (stacks.length < 2 || !pays.length) { $('icmOut').textContent = '스택 2개 이상, 상금 1개 이상 입력하세요.'; return; }
    const total = stacks.reduce((a, b) => a + b, 0), prize = pays.reduce((a, b) => a + b, 0);
    const r = icm(stacks, pays);
    $('icmOut').innerHTML = `<table class="opp-table icm-table"><tr><th>플레이어</th><th>스택</th><th>칩 비율</th><th>ICM 상금</th><th>ICM %</th><th>칩당 가치</th></tr>
      ${stacks.map((s, i) => `<tr><td>P${i + 1}</td><td>${s.toLocaleString()}</td><td>${pc(s / total, 1)}</td><td><b>${r[i].toFixed(2)}</b></td><td>${pc(r[i] / prize, 1)}</td><td>${s ? (((r[i] / prize) / (s / total)) * 100).toFixed(0) + '%' : '-'}</td></tr>`).join('')}</table>
      <p class="small muted">칩당 가치 100% 미만 = 칩 비율보다 상금 기대값이 적음(칩 리더), 100% 초과 = 숏스택이 칩 대비 더 많은 가치.</p>`;
  }
  $('icmRun').onclick = runICM;

  /* ───────── 시작 ───────── */
  setTimeout(() => {
    St.handRank();
    pre.next();
    renderPostScore();
    const hash = location.hash.slice(1);
    const tb = document.querySelector(`#toolTabs [data-t="${hash}"]`);
    if (tb) tb.click();
  }, 30);
})();
