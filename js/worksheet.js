/* 업무 모드 스킨 — 어떤 화면이든 스프레드시트처럼 보이게 (index.html · online.html 공용)
 * 켜기: ?work=1 (같은 탭에서는 sessionStorage 로 유지) · 끄기: ?work=0 또는 "기본 보기"
 * ` 또는 Esc → 가짜 실적표로 즉시 전환 (onPanic 콜백으로 게임 일시정지), 다시 누르면 복귀
 * <head> 의 인라인 스크립트가 먼저 html.work 클래스를 붙여 깜빡임 없이 시작함 */
(function () {
  'use strict';
  const KEY = 'holdemWork';
  const on = document.documentElement.classList.contains('work');
  const H = window.Holdem;
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const DOC = 'Q4_실적취합_v3';

  // 카드 → 품목 코드처럼 (As, Td)
  const code = (c) => (c == null ? '****' : H.Cards.RANKS[c >> 2] + 'shdc'[c & 3]);

  // 포커 용어 → 결재 용어 (긴 단어부터)
  const DICT = [
    [/프리플랍/g, '1차 검토'], [/플랍/g, '2차 검토'], [/리버/g, '최종 검토'], [/(^|[^패])턴(?![트])/g, '$13차 검토'], [/쇼다운/g, '마감'],
    [/레이즈/g, '증액'], [/(\d?)벳/g, '$1증액'], [/올인/g, '전액'], [/폴드/g, '반려'], [/체크/g, '보류'], [/콜링/g, '수동형'], [/콜/g, '승인'],
    [/사이드팟/g, '추가 합계'], [/메인팟/g, '기본 합계'], [/팟/g, '합계'], [/핸드/g, '건'], [/블라인드/g, '기본단위'], [/앤티/g, '수수료'],
    [/스택/g, '잔액'], [/리바이/g, '재배정'], [/버튼/g, '기준'], [/생각 중…/g, '처리 중…'], [/내 차례/g, '결재 대기'], [/획득/g, '정산'],
    [/게임 종료/g, '마감'], [/우승/g, '최종'], [/탈락/g, '종료'], [/칩/g, '예산'], [/봇/g, '담당'],
    [/[🏆🏁🎯⬆↻]\s?/gu, ''],
    [/(10|[2-9AKQJ])([♠♥♦♣])/g, (m, r, s) => (r === '10' ? 'T' : r) + { '♠': 's', '♥': 'h', '♦': 'd', '♣': 'c' }[s]],
  ];
  function wt(s) {
    if (!on || s == null) return s;
    let t = String(s);
    for (const [re, to] of DICT) t = t.replace(re, to);
    return t;
  }

  const STAGE = { preflop: '1차 검토', flop: '2차 검토', turn: '3차 검토', river: '최종 검토', showdown: '마감' };
  const ACT = { fold: '반려', check: '보류', call: '승인', bet: '증액', raise: '증액', allin: '전액' };

  /* ───── 시트 표 (열머리 A,B,C… + 행번호) ───── */
  function sheetHTML(rows, opts) {
    opts = opts || {};
    const cols = Math.max(opts.cols || 9, rows.reduce((m, r) => Math.max(m, r.length), 0));
    const widths = opts.widths || [130, 110, 100, 90, 110, 110, 170, 90, 90, 90];
    let h = '<table class="ws-sheet"><thead><tr><th class="rn"></th>';
    for (let c = 0; c < cols; c++) h += `<th style="width:${widths[c] || 90}px">${String.fromCharCode(65 + c)}</th>`;
    h += '</tr></thead><tbody>';
    const total = Math.max(opts.minRows || 24, rows.length + 3);
    for (let r = 0; r < total; r++) {
      const row = rows[r] || [];
      h += `<tr class="${row.cls || ''}"><th class="rn">${r + 1}</th>`;
      // row[k] 는 k번째 셀 (병합 셀은 span 만큼 열을 차지)
      for (let c = 0, k = 0; c < cols; k++) {
        const cell = row[k] || {};
        const span = Math.min(cell.span || 1, cols - c);
        h += `<td class="${cell.cls || ''}"${span > 1 ? ` colspan="${span}"` : ''}>${cell.v != null ? esc(cell.v) : ''}</td>`;
        c += span;
      }
      h += '</tr>';
    }
    return h + '</tbody></table>';
  }

  /* ───── 게임 상태 → 시트
   * g: 엔진 Game 또는 viewFor 결과 (같은 필드명)
   * o: { me, fmt, faceUp(p), note(p), net(p), tag(p), skip(p), toCall, formula, extraRows } */
  function gameSheet(g, o) {
    const fmt = o.fmt || ((x) => Math.round(x).toLocaleString());
    const nm = (p) => (o.name ? o.name(p) : p.name);
    const potOf = () => (typeof g.pot === 'function' ? g.pot() : g.pot);
    const winners = new Set();
    if (g.handOver && g.result) for (const pt of g.result.pots) pt.winners.forEach((id) => winners.add(id));
    const rows = [];
    rows.push([{ v: g.handNo ? `건번호 #${g.handNo}` : '대기', cls: 'title' }, { v: g.handNo ? (g.handOver ? '마감' : STAGE[g.street] || '') : '' }]);
    const hdr = ['담당자', '구분', '잔액', '집행액', '처리', '코드', '비고'].map((v) => ({ v }));
    hdr.cls = 'hdr';
    rows.push(hdr);
    let meRow = -1;
    for (const p of g.players) {
      if (o.skip && o.skip(p)) continue;
      const mine = p.id === o.me;
      const up = mine || p.shown || (o.faceUp && o.faceUp(p));
      const cards = !p.inHand || !p.cards || !p.cards.length ? '' : p.folded && !mine && !up ? '-' : up ? p.cards.map(code).join(' ') : '****';
      let note = '';
      if (p.out) note = p.place ? p.place + '위 종료' : '종료';
      else if (!g.handOver && g.toAct === p.id && !g.runoutPending) note = mine ? '◀ 결재 대기' : '처리 중…';
      const net = o.net ? o.net(p) : 0;
      if (g.handOver && p.inHand && net) note = (net > 0 ? '+' : '') + fmt(net);
      if (p.id === g.button && g.handNo) note = (note ? note + ' · ' : '') + '기준';
      if (g.handOver && p.shown && p.handName) note += ` (${p.handName})`;
      if (o.note) { const x = o.note(p); if (x) note = (note ? note + ' · ' : '') + x; }
      const la = p.lastAction;
      const row = [
        { v: nm(p) }, { v: (p.inHand ? p.posLabel : '') + (o.tag ? o.tag(p) : '') }, { v: p.out ? '' : fmt(p.stack), cls: 'num' },
        { v: p.bet ? fmt(p.bet) : '', cls: 'num' },
        { v: la && p.inHand ? (la.type === 'allin' || (la.allIn && la.type !== 'call') ? '전액' : ACT[la.type] || '') + ((la.type === 'bet' || la.type === 'raise') && la.to ? ' ' + fmt(la.to) : '') : '' },
        { v: cards, cls: 'code' + (mine ? ' hl sel' : '') },
        { v: note, cls: g.handOver && net > 0 ? 'pos' : g.handOver && net < 0 ? 'neg' : '' },
      ];
      row.cls = mine ? 'me' : winners.has(p.id) ? 'win' : !g.handOver && g.toAct === p.id ? 'cur' : (p.inHand && p.folded) || p.out ? 'fold' : '';
      if (mine) meRow = rows.length;
      rows.push(row);
    }
    rows.push([]);
    rows.push([{ v: '공통 코드' }, { v: g.board.length ? g.board.map(code).join(' ') : '—', cls: 'code hl', span: 2 }]);
    const pot = g.handOver && g.result ? g.result.pots.reduce((s, p) => s + p.amount, 0) : potOf();
    rows.push([{ v: '합계' }, { v: fmt(pot), cls: 'num' }]);
    if (o.toCall != null) rows.push([{ v: '결재 금액' }, { v: o.toCall ? fmt(o.toCall) : '0 (보류 가능)', cls: 'num' }]);
    if (g.handOver && g.result) {
      rows.push([]);
      const r = [{ v: '정산 내역' }];
      r.cls = 'hdr';
      rows.push(r);
      for (const pt of g.result.pots) {
        rows.push([{ v: g.result.pots.length > 1 ? (pt.index ? `추가 ${pt.index}` : '기본') : '정산' },
          { v: pt.winners.map((id) => nm(g.players[id])).join(', '), span: 2 }, { v: fmt(pt.amount), cls: 'num pos' }, { v: pt.handName || '', span: 2 }]);
      }
    }
    if (o.extraRows) rows.push([], ...o.extraRows);
    const ref = meRow >= 0 ? 'F' + (meRow + 1) : 'A1';
    return `<div class="ws-formula"><span class="namebox">${ref}</span><span class="fx">fx</span><span class="ftext">${esc(o.formula || '')}</span></div>
      <div class="ws-scroll">${sheetHTML(rows, { minRows: 30 })}</div>`;
  }

  /* ───── 화면 틀: 제목줄 · 메뉴 · 상태줄 ───── */
  function relabel() {
    document.querySelectorAll('[data-w]').forEach((el) => { el.innerHTML = el.getAttribute('data-w'); });
    document.querySelectorAll('[data-w-title]').forEach((el) => { el.title = el.getAttribute('data-w-title'); });
  }
  function toggle(want) {
    if (want) sessionStorage.setItem(KEY, '1'); else sessionStorage.removeItem(KEY);
    const u = new URL(location.href);
    u.searchParams.delete('work');
    location.replace(u.toString());
  }
  function chrome() {
    const t = document.createElement('div');
    t.className = 'ws-titlebar';
    t.innerHTML = `<span class="doc-icon"></span><span class="doc-name">${DOC}</span><span class="saved">· 저장됨</span><span class="spacer"></span>
      <button class="ws-basic" title="기본 보기로 전환">기본 보기</button><span class="menu-hint">공유</span>`;
    const m = document.createElement('div');
    m.className = 'ws-menubar';
    m.innerHTML = '<span>파일</span><span class="on">홈</span><span>삽입</span><span>페이지 레이아웃</span><span>수식</span><span>데이터</span><span>검토</span><span>보기</span><span class="spacer"></span><span class="muted">` 키: 화면 전환</span>';
    document.body.prepend(t, m);
    t.querySelector('.ws-basic').onclick = () => toggle(false);
    const s = document.createElement('div');
    s.className = 'ws-statusbar';
    s.innerHTML = '<span id="wsReady">준비</span><span class="spacer"></span><span id="wsAgg"></span><span>100%</span>';
    document.body.append(s);
  }
  function status(text, agg) {
    if (!on) return;
    const a = document.getElementById('wsReady'), b = document.getElementById('wsAgg');
    if (a && text != null) a.textContent = text;
    if (b && agg != null) b.textContent = agg;
  }

  /* ───── 보스키: 가짜 실적표 ───── */
  let panic = false, onPanic = null;
  function buildDecoy() {
    const teams = ['서울1팀', '서울2팀', '경기팀', '부산팀', '대구팀', '광주팀', '대전팀', '온라인', '해외영업', '기타'];
    const rnd = (a, b) => Math.round(a + Math.random() * (b - a));
    const f = (x) => Math.round(x).toLocaleString();
    const rows = [[{ v: '2026년 4분기 지역별 실적 취합', cls: 'title', span: 3 }]];
    const hd = ['구분', '10월', '11월', '12월', '분기 합계', '목표', '달성률', '전년 동기', '증감'].map((v) => ({ v }));
    hd.cls = 'hdr';
    rows.push(hd);
    const tot = [0, 0, 0, 0, 0, 0];
    for (const t of teams) {
      const m = [rnd(800, 4200), rnd(800, 4200), rnd(800, 4200)].map((x) => x * 10000);
      const sum = m[0] + m[1] + m[2];
      const goal = Math.round((sum * (0.85 + Math.random() * 0.3)) / 1e6) * 1e6;
      const prev = Math.round(sum * (0.8 + Math.random() * 0.35));
      [m[0], m[1], m[2], sum, goal, prev].forEach((x, i) => (tot[i] += x));
      rows.push([{ v: t }, ...m.map((x) => ({ v: f(x), cls: 'num' })), { v: f(sum), cls: 'num' }, { v: f(goal), cls: 'num' },
        { v: ((sum / goal) * 100).toFixed(1) + '%', cls: 'num ' + (sum >= goal ? 'pos' : 'neg') }, { v: f(prev), cls: 'num' },
        { v: (((sum - prev) / prev) * 100).toFixed(1) + '%', cls: 'num ' + (sum >= prev ? 'pos' : 'neg') }]);
    }
    const tr = [{ v: '합계', cls: 'hl' }, ...tot.slice(0, 5).map((x) => ({ v: f(x), cls: 'num hl' })), { v: ((tot[3] / tot[4]) * 100).toFixed(1) + '%', cls: 'num hl' },
      { v: f(tot[5]), cls: 'num hl' }, { v: (((tot[3] - tot[5]) / tot[5]) * 100).toFixed(1) + '%', cls: 'num hl' }];
    rows.push(tr);
    rows.push([]);
    rows.push([{ v: '※ 12월 실적은 가마감 기준 (12/20 확정 예정)', cls: 'muted', span: 4 }]);
    rows.push([{ v: '※ 온라인 채널 반품분 차감 전 금액', cls: 'muted', span: 4 }]);
    const d = document.createElement('div');
    d.id = 'wsDecoy';
    d.className = 'ws-decoy hidden';
    d.innerHTML = `<div class="ws-titlebar"><span class="doc-icon"></span><span class="doc-name">${DOC}</span><span class="saved">· 저장됨</span><span class="spacer"></span><span class="menu-hint">공유</span></div>
      <div class="ws-menubar"><span>파일</span><span class="on">홈</span><span>삽입</span><span>페이지 레이아웃</span><span>수식</span><span>데이터</span><span>검토</span><span>보기</span></div>
      <div class="ws-ribbon"><div class="grp"><div class="btns"><button>붙여넣기</button><button>잘라내기</button><button>복사</button></div><div class="grp-label">클립보드</div></div>
      <div class="grp"><div class="btns"><button><b>가</b></button><button><i>가</i></button><button><u>가</u></button><button>테두리</button></div><div class="grp-label">글꼴</div></div>
      <div class="grp"><div class="btns"><button>%</button><button>,</button><button>.0</button></div><div class="grp-label">표시 형식</div></div>
      <div class="grp"><div class="btns"><button>Σ 자동 합계</button><button>정렬</button><button>필터</button></div><div class="grp-label">편집</div></div></div>
      <div class="ws-formula"><span class="namebox">E13</span><span class="fx">fx</span><span class="ftext">=SUM(E3:E12)</span></div>
      <div class="ws-scroll">${sheetHTML(rows, { minRows: 40, widths: [120, 110, 110, 110, 120, 120, 80, 120, 80] })}</div>
      <div class="ws-tabs"><button class="on">4분기 실적</button><button>3분기</button><button>요약</button><button>+</button></div>
      <div class="ws-statusbar"><span>준비</span><span class="spacer"></span><span>평균: ${f(tot[3] / 10)}  개수: 10  합계: ${f(tot[3])}</span><span>100%</span></div>`;
    document.body.append(d);
  }
  function setPanic(v) {
    panic = v;
    document.getElementById('wsDecoy').classList.toggle('hidden', !panic);
    if (panic) document.querySelectorAll('dialog[open]').forEach((dl) => dl.close());
    if (onPanic) onPanic(panic);
  }

  function mount(opts) {
    if (!on) return;
    opts = opts || {};
    onPanic = opts.onPanic || null;
    relabel();
    chrome();
    buildDecoy();
    // 캡처 단계: 전환 키는 다른 단축키보다 먼저 처리, 가짜 화면에선 모든 키를 막음
    document.addEventListener('keydown', (e) => {
      const typing = (e.target.tagName === 'INPUT' && e.target.type !== 'range' && e.target.type !== 'checkbox') || e.target.tagName === 'TEXTAREA';
      const isToggle = (e.key === '`' && (!typing || panic)) || (e.key === 'Escape' && (panic || !document.querySelector('dialog[open]')));
      if (isToggle) { e.preventDefault(); e.stopImmediatePropagation(); setPanic(!panic); return; }
      if (panic) { e.preventDefault(); e.stopImmediatePropagation(); }
    }, true);
  }

  window.WorkSkin = { on, wt, code, sheetHTML, gameSheet, mount, status, toggle, isPanic: () => panic, STAGE, ACT };
})();
