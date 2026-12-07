// node tests/run-tests.js
const path = require('path');
const files = ['cards', 'evaluator', 'ranges', 'equity', 'engine', 'strategy', 'guide', 'review'];
for (const f of files) require(path.join(__dirname, '..', 'js', f + '.js'));
const H = globalThis.Holdem;
const { parseCard } = H.Cards;
const Ev = H.Evaluator;

let pass = 0, fail = 0;
function ok(cond, msg) { if (cond) pass++; else { fail++; console.log('  ✗ ' + msg); } }
const hand = (s) => s.split(' ').map(parseCard);
const ev = (s) => Ev.evaluate(hand(s));

console.log('▶ 핸드 평가기');
ok(Ev.category(ev('As Ks Qs Js Ts 2c 3d')) === 8, '로열 플러시');
ok(Ev.describe(ev('As Ks Qs Js Ts 2c 3d')) === '로열 플러시', '로열 이름');
ok(Ev.category(ev('Ah 2c 3d 4s 5h Kd Kc')) === 4, '휠 스트레이트');
ok(ev('6h 2c 3d 4s 5h Kd Kc') > ev('Ah 2c 3d 4s 5h Kd Kc'), '6하이 > 휠');
ok(Ev.category(ev('Kh Kd Kc 2s 2h 2d 9c')) === 6, '트리플 2개 → 풀하우스');
ok(Ev.describe(ev('Kh Kd Kc 2s 2h 2d 9c')) === '풀하우스 K / 2', '풀하우스 이름');
ok(Ev.category(ev('Ah Kh 9h 4h 2h 2s 2d')) === 5, '플러시 > 트리플');
ok(Ev.category(ev('Ah Kh 9h 4h 2h 2s 9d')) === 5, '플러시 > 투페어');
ok(Ev.category(ev('Ah Kh 9h 4h 2h 3s 7d')) === 5, '플러시');
ok(ev('Ah Ad Kc Qs 9h 3d 2c') > ev('Ah Ad Kc Js 9h 3d 2c'), '킥커 비교');
ok(ev('Ah Ad Kc Ks 9h 3d 2c') === ev('Ac As Kh Kd 9s 3c 2d'), '동일 핸드 타이');
ok(Ev.category(ev('9h 9d 9c 9s Ah 3d 2c')) === 7, '포카드');
ok(ev('Ah Ad Ac Kd Ks Qh Qd') > ev('Ah Ad Ac Qs Qc Kh Jd'), 'AAA-KK > AAA-QQ');

console.log('▶ 레인지 파서');
const R = H.Ranges;
ok(R.combosOf('AA').length === 6 && R.combosOf('AKs').length === 4 && R.combosOf('AKo').length === 12, '콤보 수');
ok(Math.abs(R.rangePct(R.ALL_RANGE) - 100) < 1e-9, '전체 = 100%');
ok(R.parseRange('QQ+').size === 3, 'QQ+');
ok(R.parseRange('A2s+').size === 12, 'A2s+');
ok(R.parseRange('K9o+').size === 4, 'K9o+');
ok(R.parseRange('22-55').size === 4, '22-55');
ok(R.parseRange('A5s-A2s').size === 4, 'A5s-A2s');
ok(R.parseRange('AK').size === 2, 'AK = s+o');
for (const key of Object.keys(R.CHART_DEFS)) {
  try { R.getChart(key); ok(true); } catch (e) { ok(false, key + ': ' + e.message); }
}
const rfi = ['RFI:7', 'RFI:6', 'RFI:5', 'RFI:4', 'RFI:3', 'RFI:2', 'RFI:1', 'RFI:BTN', 'RFI:SB', 'RFI:HU_BTN'];
console.log('   RFI %: ' + rfi.map((k) => k.slice(4) + '=' + R.rangePct(R.getChart(k).raise).toFixed(1)).join('  '));

console.log('▶ 에쿼티');
const eqAA = H.Equity.equity(hand('Ah Ad'), [], [null], 4000);
ok(eqAA > 0.82 && eqAA < 0.88, 'AA vs 랜덤 ≈ 85% (' + eqAA.toFixed(3) + ')');
const d = H.Equity.buildDist(R.parseRange('KK'), new Uint8Array(52));
const eqAK = H.Equity.equity(hand('Ah Kd'), [], [d], 4000);
ok(eqAK > 0.26 && eqAK < 0.36, 'AKo vs KK ≈ 30% (' + eqAK.toFixed(3) + ')');

console.log('▶ 사이드팟');
{
  const pl = [
    { id: 0, inHand: true, folded: false, total: 100 },
    { id: 1, inHand: true, folded: false, total: 300 },
    { id: 2, inHand: true, folded: false, total: 300 },
    { id: 3, inHand: true, folded: true, total: 50 },
  ];
  const pots = H.Game.computePots(pl);
  ok(pots.length === 2 && pots[0].amount === 350 && pots[1].amount === 400, '메인 350 / 사이드 400');
  ok(pots[0].eligible.length === 3 && pots[1].eligible.length === 2, '자격자');
}

console.log('▶ 봇끼리 대량 시뮬레이션 (칩 보존·규칙 검증)');
function simulate(nPlayers, hands, cfgExtra) {
  const players = [];
  for (let i = 0; i < nPlayers; i++) players.push({ name: 'B' + i, stack: 2000 + Math.floor(Math.random() * 18000), profile: 'gto' });
  const g = new H.Game(Object.assign({ players, sb: 50, bb: 100, ante: 0, autoRebuy: true }, cfgExtra));
  const total0 = () => g.players.reduce((s, p) => s + p.stack + p.total, 0) - g.players.reduce((s, p) => s + p.invested, 0);
  let errors = 0, played = 0;
  for (let h = 0; h < hands; h++) {
    if (!g.startHand()) break;
    played++;
    let guard = 0;
    while (!g.handOver) {
      if (++guard > 500) { errors++; console.log('  무한루프'); break; }
      if (g.runoutPending) { g.dealNextStreet(); continue; }
      const p = g.players[g.toAct];
      const L = g.legal(p);
      if (L.toCall > p.stack) errors++;
      const dcs = H.Strategy.decide(g, p, { iters: 60 });
      g.act(p.id, dcs.type, dcs.amount);
    }
    const inv = g.players.reduce((s, p) => s + p.invested, 0);
    const stacks = g.players.reduce((s, p) => s + p.stack, 0);
    if (stacks !== inv) { errors++; console.log(`  칩 불일치 핸드#${g.handNo}: ${stacks} vs ${inv}`); break; }
    if (g.players.some((p) => p.stack < 0)) { errors++; console.log('  음수 스택'); break; }
    if (g.board.length !== 5 && g.result.type === 'showdown') { errors++; console.log('  쇼다운인데 보드 미완성'); }
  }
  return { errors, played, g };
}
const t0 = Date.now();
for (const [n, hands, extra] of [[2, 300, {}], [3, 300, {}], [6, 600, {}], [9, 400, { ante: 10 }], [10, 200, { ante: 100, bbAnte: true }], [6, 2000, { mode: 'tournament', levelHands: 5 }]]) {
  const r = simulate(n, hands, extra);
  ok(r.errors === 0, `${n}인 ${JSON.stringify(extra)} 에러 ${r.errors}`);
  console.log(`   ${n}인 ${JSON.stringify(extra)}: ${r.played}핸드 OK` + (extra.mode ? ` (남은 인원 ${r.g.players.filter((p) => !p.out).length}, 레벨 ${r.g.level})` : ''));
}
console.log(`   소요 ${Date.now() - t0}ms`);

console.log('▶ 규칙 시나리오');
{
  // 헤즈업: 버튼이 SB, 프리플랍 먼저 / 포스트플랍 나중
  const g = new H.Game({ players: [{ name: 'A', stack: 1000 }, { name: 'B', stack: 1000 }], sb: 5, bb: 10, buttonSeat: 0 });
  g.startHand();
  ok(g.players[0].bet === 5 && g.players[1].bet === 10, 'HU 블라인드: 버튼=SB');
  ok(g.toAct === 0, 'HU 프리플랍 버튼 먼저');
  g.act(0, 'call'); g.act(1, 'check');
  ok(g.street === 'flop' && g.toAct === 1, 'HU 플랍 BB 먼저');
  // 최소 레이즈
  g.act(1, 'raise', 20);
  ok(g.legal(g.players[0]).minTo === 40, '최소 레이즈 = 직전 레이즈 크기');
}
{
  // 불완전 올인 레이즈는 리오픈 안 됨
  const g = new H.Game({ players: [{ name: 'A', stack: 1000 }, { name: 'B', stack: 1000 }, { name: 'C', stack: 130 }], sb: 5, bb: 10, buttonSeat: 0 });
  g.startHand(); // BTN=A, SB=B, BB=C → A 먼저
  g.act(0, 'raise', 100);   // A 100
  g.act(1, 'call');         // B 100
  g.act(2, 'allin');        // C 130 (증가분 30 < 90) → 불완전
  ok(g.toAct === 0 && !g.legal(g.players[0]).canRaise, '불완전 올인 후 A는 리레이즈 불가');
  g.act(0, 'call');
  ok(g.toAct === 1 && !g.legal(g.players[1]).canRaise, 'B도 리레이즈 불가');
}
{
  // 언콜드 벳 반환
  const g = new H.Game({ players: [{ name: 'A', stack: 1000 }, { name: 'B', stack: 300 }], sb: 5, bb: 10, buttonSeat: 0, autoRebuy: false });
  g.startHand();
  g.act(0, 'raise', 1000); // A 올인 1000
  g.act(1, 'call');        // B 300 올인
  while (g.runoutPending) g.dealNextStreet();
  ok(g.handOver && g.players[0].stack + g.players[1].stack === 1300, `언콜드 반환 후 칩 보존 (${g.players[0].stack}+${g.players[1].stack}, over=${g.handOver}, street=${g.street})`);
  ok(g.players[0].stack >= 700, 'A는 최소 700 돌려받음');
}

console.log('▶ 카드 지정 · 직렬화 · 플레이어별 뷰');
{
  const mk = () => new H.Game({ players: ['A', 'B', 'C', 'D'].map((n) => ({ name: n, stack: 1000 })), sb: 5, bb: 10, autoRebuy: false });
  const g = mk();
  g.startHand({ button: 2, holes: { 0: hand('As Ah'), 3: hand('Kd Kc') }, board: hand('2c 7d 9s Jh') });
  ok(g.button === 2, '버튼 지정');
  ok(g.players[0].cards.join() === hand('As Ah').join() && g.players[3].cards.join() === hand('Kd Kc').join(), '홀카드 지정');
  const all = g.players.flatMap((p) => p.cards);
  ok(new Set(all).size === all.length, '지정 카드 중복 없음');
  // 직렬화 → 복원 후 같은 진행
  const snap = g.serialize();
  const g2 = H.Game.restore(snap);
  ok(g2.toAct === g.toAct && g2.pot() === g.pot() && g2.players[1].cards.join() === g.players[1].cards.join(), '복원 상태 동일');
  for (const gg of [g, g2]) {
    let guard = 0;
    while (!gg.handOver && guard++ < 50) {
      if (gg.runoutPending) { gg.dealNextStreet(); continue; }
      const L = gg.legal(gg.players[gg.toAct]);
      gg.act(gg.toAct, L.canCheck ? 'check' : 'call');
    }
  }
  ok(g.board.join() === g2.board.join() && g.board.slice(0, 4).join() === hand('2c 7d 9s Jh').join(), '보드 지정 + 복원 후 동일 런아웃');
  ok(g.players.map((p) => p.stack).join() === g2.players.map((p) => p.stack).join(), '복원 후 결과 동일');
  ok(new Set(g.board.concat(g.players.flatMap((p) => p.cards))).size === 5 + 8, '보드·홀카드 중복 없음');
  const g3 = mk();
  g3.startHand();
  const v = g3.viewFor(1);
  ok(v.players[1].cards.every((c) => c != null) && v.players[0].cards.every((c) => c === null), '뷰: 내 카드만 보임');
  ok(!('deck' in v) && JSON.stringify(v).indexOf('reserved') < 0, '뷰: 덱 정보 없음');
  ok(g3.buttonFor(0, 'BB') != null && (() => { const b = g3.buttonFor(0, 'BB'); const t = mk(); t.startHand({ button: b }); return t.players[0].posLabel === 'BB'; })(), '원하는 포지션으로 버튼 계산');
}

console.log('▶ 리플레이 · 결정 평가 · 내보내기');
{
  const Rv = H.Review;
  const g = new H.Game({ players: ['나', 'B', 'C', 'D', 'E', 'F'].map((n, i) => ({ name: n, stack: 10000, isHuman: i === 0 })), sb: 50, bb: 100, ante: 10 });
  let mism = 0;
  const decs = [];
  for (let k = 0; k < 60; k++) {
    g.startHand();
    let guard = 0;
    while (!g.handOver && guard++ < 200) {
      if (g.runoutPending) { g.dealNextStreet(); continue; }
      const p = g.players[g.toAct];
      const d = H.Strategy.decide(g, p, { iters: 50 });
      if (p.isHuman) {
        const adv = H.Strategy.advise(g, p, { iters: 100 });
        const t = Math.random() < 0.3 ? 'fold' : d.type;
        decs.push(Rv.decisionRecord(g, p, adv, Rv.evalDecision(g, p, adv, t, { iters: 100 })));
        g.act(p.id, t, d.amount);
      } else g.act(p.id, d.type, d.amount);
    }
    const h = g.history[g.history.length - 1];
    const r = Rv.replay(h);
    for (const p of h.players) if (r.game.players[p.id].stack - p.start !== p.net) mism++;
    if (r.game.board.slice(0, h.board.length).join() !== h.board.join()) mism++;
  }
  ok(mism === 0, `리플레이 결과 = 기록 (불일치 ${mism})`);
  ok(decs.length > 0 && decs.every((d) => typeof d.ok === 'boolean' && d.spot), '결정 기록 구조');
  ok(decs.every((d) => d.evLoss == null || d.evLoss >= 0), 'EV 손실은 0 이상');
  const lk = Rv.leaks(decs, 3);
  ok(lk.total === decs.length && lk.bySpot.reduce((s, x) => s + x.n, 0) === decs.length, '리크 집계 합계');
  const txt = Rv.handText(g.history[g.history.length - 1]);
  ok(/\*\*\* 프리플랍 \*\*\*/.test(txt) && /\*\*\* 결과 \*\*\*/.test(txt), '핸드 히스토리 텍스트');
  const st = r0 => r0.steps.find((s) => s.actor === 0);
  let rs = null;
  for (let i = g.history.length - 1; i >= 0 && !rs; i--) rs = st(Rv.replay(g.history[i]));
  const rv = rs && Rv.reviewStep(rs, 100);
  ok(rv && rv.adv && rv.ev && ['raise', 'call', 'fold'].includes(rv.ev.kind), '리플레이 단계 리뷰');
  const ak = Rv.pickHand('AKs');
  ok(ak && (ak[0] >> 2) !== (ak[1] >> 2) && (ak[0] & 3) === (ak[1] & 3), 'AKs 수딧 지정');
  ok(Rv.pickHand('Ah Kd').join() === hand('Ah Kd').join() && Rv.pickHand('') === null, '정확한 카드 · 랜덤');
  let threw = false; try { Rv.pickHand('Ah Kd', new Set(hand('Ah'))); } catch (e) { threw = true; }
  ok(threw, '보드와 겹치면 오류');
}

console.log('▶ 성향');
{
  const { measure } = require('./profile-sim.js');
  const { st, errors } = measure(1500, 40);
  const v = (k) => st[k].vpip / st[k].hands, pf = (k) => st[k].pfr / st[k].hands;
  ok(errors === 0, '성향 시뮬레이션 에러 없음');
  ok(v('nit') < v('gto') && v('gto') < v('lag') && v('gto') < v('station'), `VPIP 순서 nit<gto<lag,station (${['nit', 'gto', 'lag', 'station'].map((k) => (v(k) * 100).toFixed(0)).join('/')})`);
  ok(pf('station') < pf('gto') && pf('gto') < pf('lag'), `PFR 순서 station<gto<lag (${['station', 'gto', 'lag'].map((k) => (pf(k) * 100).toFixed(0)).join('/')})`);
  const S = H.Strategy, gto = S.PROFILES.gto;
  ok(JSON.stringify(S.profileFreq(gto, 'AKs', 0.5, 0.3, 20, true)) === JSON.stringify({ r: 0.5, c: 0.3 }), 'GTO 는 차트 그대로');
}

console.log('▶ 가이드');
{
  const g = new H.Game({ players: [{ name: '나', stack: 10000, isHuman: true }, { name: 'B', stack: 10000 }, { name: 'C', stack: 10000 }, { name: 'D', stack: 10000 }, { name: 'E', stack: 10000 }, { name: 'F', stack: 10000 }], sb: 50, bb: 100 });
  g.startHand();
  let guard = 0;
  while (!g.handOver && guard++ < 100) {
    if (g.runoutPending) { g.dealNextStreet(); continue; }
    const p = g.players[g.toAct];
    const info = H.Guide.analyze(g, p, { iters: 200 });
    ok(info && info.headline && Array.isArray(info.sections), '가이드 결과 구조');
    const dcs = H.Strategy.decide(g, p, { iters: 60 });
    g.act(p.id, dcs.type, dcs.amount);
  }
}

console.log(`\n결과: ${pass} 통과, ${fail} 실패`);
process.exit(fail ? 1 : 0);
