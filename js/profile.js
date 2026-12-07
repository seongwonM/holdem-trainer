/* 내 기록 페이지: 통계 · 누적 그래프 · 포지션 · 랭킹 · 핸드 목록 · 리플레이 · 계정 관리 */
(function () {
  'use strict';
  const H = window.Holdem, Net = window.HoldemNet, R = H.Review;
  const { RANKS, SUITS, SUIT_SYMBOL } = H.Cards;
  const $ = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (x) => Math.round(x).toLocaleString('en-US');
  const sgn = (x, d) => (x > 0 ? '+' : '') + (d ? x.toFixed(d) : fmt(x));
  const cls = (x) => (x > 0 ? 'pos' : x < 0 ? 'neg' : '');
  const pct = (a, b) => (b ? Math.round((a / b) * 100) + '%' : '-');
  let me = null, lastId = null;

  function cardHTML(c) {
    if (c === undefined) return '<div class="card slot"></div>';
    if (c === null) return '<div class="card back"></div>';
    const r = RANKS[c >> 2], s = SUITS[c & 3];
    return `<div class="card ${s}"><span>${r === 'T' ? '10' : r}</span><span class="s">${SUIT_SYMBOL[s]}</span></div>`;
  }
  const mini = (cs) => (cs || []).map((c) => `<span class="${SUITS[c & 3]}">${R.cardPretty(c)}</span>`).join(' ');

  /* ───────── 로그인 ───────── */
  async function boot() {
    if (!Net.serverBase()) { $('needLogin').classList.remove('hidden'); $('loginErr').textContent = '서버 주소가 설정되지 않았어요. 친구와 플레이 화면에서 서버를 먼저 지정하세요.'; return; }
    me = await Net.me();
    if (!me) { $('needLogin').classList.remove('hidden'); $('content').classList.add('hidden'); $('who').textContent = ''; return; }
    $('needLogin').classList.add('hidden');
    $('content').classList.remove('hidden');
    $('who').textContent = '👤 ' + me.username;
    loadAll();
  }
  async function doAuth(signup) {
    const u = $('inUser').value.trim(), p = $('inPw').value;
    if (!u || !p) { $('loginErr').textContent = '아이디와 비밀번호를 입력하세요'; return; }
    try { await (signup ? Net.signup(u, p) : Net.login(u, p)); $('inPw').value = ''; $('loginErr').textContent = ''; boot(); }
    catch (e) { $('loginErr').textContent = e.message; }
  }
  $('btnLogin').onclick = () => doAuth(false);
  $('btnSignup').onclick = () => doAuth(true);
  $('inPw').onkeydown = (e) => { if (e.key === 'Enter') doAuth(false); };

  async function loadAll() {
    lastId = null;
    $('hands').innerHTML = '';
    const [st, lb] = await Promise.all([Net.api('GET', '/api/stats').catch(() => null), Net.api('GET', '/api/leaderboard').catch(() => ({ rows: [] }))]);
    if (st) renderStats(st);
    renderLeaderboard(lb.rows || []);
    loadHands();
  }

  /* ───────── 통계 ───────── */
  function renderStats(s) {
    const tiles = [
      ['핸드', fmt(s.hands)],
      ['누적 손익', `<span class="${cls(s.net)}">${sgn(s.net)}</span>`],
      ['누적 BB', `<span class="${cls(s.netBB)}">${sgn(s.netBB, 1)}</span>`],
      ['BB/100', s.hands ? `<span class="${cls(s.netBB)}">${sgn((s.netBB / s.hands) * 100, 1)}</span>` : '-'],
      ['VPIP', Math.round(s.vpip * 100) + '%'],
      ['PFR', Math.round(s.pfr * 100) + '%'],
      ['플랍 본 비율', pct(s.sawFlop, s.hands)],
      ['쇼다운 승률', pct(s.sdWon, s.showdown)],
      ['팟 획득', pct(s.won, s.hands)],
      ['참여한 방', fmt(s.rooms)],
    ];
    $('tiles').innerHTML = tiles.map(([k, v]) => `<div class="tile"><div class="v">${v}</div><div class="k">${k}</div></div>`).join('');
    $('posTbl').innerHTML = '<tr><th>포지션</th><th>핸드</th><th>BB</th><th>BB/100</th><th>VPIP</th></tr>' +
      (s.byPos.length ? s.byPos.map((p) => `<tr><td>${esc(p.pos)}</td><td>${p.n}</td><td class="${cls(p.bb)}">${sgn(p.bb, 1)}</td><td class="${cls(p.bb)}">${sgn((p.bb / p.n) * 100, 1)}</td><td>${Math.round(p.vpip * 100)}%</td></tr>`).join('')
        : '<tr><td colspan="5" class="empty">아직 기록이 없어요</td></tr>');
    renderGraph(s.graph || []);
  }

  function renderGraph(pts) {
    const el = $('graph');
    if (pts.length < 2) { el.innerHTML = '<div class="empty">핸드를 2개 이상 플레이하면 그래프가 나와요</div>'; return; }
    const W = 800, Ht = 220, P = { l: 44, r: 10, t: 10, b: 22 };
    const xs = pts.map((p) => p.h), ys = pts.map((p) => p.bb);
    const x0 = Math.min(...xs), x1 = Math.max(...xs);
    let y0 = Math.min(0, ...ys), y1 = Math.max(0, ...ys);
    if (y0 === y1) { y0 -= 1; y1 += 1; }
    const X = (v) => P.l + ((v - x0) / (x1 - x0 || 1)) * (W - P.l - P.r);
    const Y = (v) => P.t + (1 - (v - y0) / (y1 - y0)) * (Ht - P.t - P.b);
    const d = pts.map((p, i) => (i ? 'L' : 'M') + X(p.h).toFixed(1) + ' ' + Y(p.bb).toFixed(1)).join('');
    const ticks = [y0, 0, y1].filter((v, i, a) => a.indexOf(v) === i);
    el.innerHTML = `<svg viewBox="0 0 ${W} ${Ht}" preserveAspectRatio="none" role="img" aria-label="누적 손익 그래프">
      ${ticks.map((t) => `<line x1="${P.l}" x2="${W - P.r}" y1="${Y(t)}" y2="${Y(t)}" stroke="${t === 0 ? '#4a5561' : '#2a343f'}" stroke-width="1"/>
        <text x="${P.l - 6}" y="${Y(t) + 4}" fill="#8a96a3" font-size="11" text-anchor="end">${t.toFixed(0)}</text>`).join('')}
      <text x="${W - P.r}" y="${Ht - 6}" fill="#8a96a3" font-size="11" text-anchor="end">${x1}핸드</text>
      <path d="${d}" fill="none" stroke="#338ced" stroke-width="2" stroke-linejoin="round" vector-effect="non-scaling-stroke"/>
      <line id="gx" y1="${P.t}" y2="${Ht - P.b}" stroke="#8a96a3" stroke-width="1" visibility="hidden" vector-effect="non-scaling-stroke"/>
    </svg><div class="tip hidden" id="gtip"></div>`;
    const svg = el.querySelector('svg'), tip = $('gtip'), gx = $('gx');
    svg.onpointermove = (e) => {
      const r = svg.getBoundingClientRect();
      const vx = ((e.clientX - r.left) / r.width) * W;
      let best = pts[0];
      for (const p of pts) if (Math.abs(X(p.h) - vx) < Math.abs(X(best.h) - vx)) best = p;
      gx.setAttribute('x1', X(best.h)); gx.setAttribute('x2', X(best.h)); gx.setAttribute('visibility', 'visible');
      tip.classList.remove('hidden');
      tip.style.left = (X(best.h) / W) * r.width + 'px';
      tip.style.top = (Y(best.bb) / Ht) * r.height + 'px';
      tip.textContent = `${best.h}핸드 · ${sgn(best.bb, 1)} BB`;
    };
    svg.onpointerleave = () => { tip.classList.add('hidden'); gx.setAttribute('visibility', 'hidden'); };
  }

  function renderLeaderboard(rows) {
    $('lbTbl').innerHTML = '<tr><th>#</th><th>아이디</th><th>핸드</th><th>BB</th><th>BB/100</th></tr>' +
      (rows.length ? rows.map((r, i) => `<tr class="${me && r.username === me.username ? 'me' : ''}"><td>${i + 1}</td><td>${esc(r.username)}</td><td>${r.hands}</td><td class="${cls(r.bb)}">${sgn(r.bb, 1)}</td><td class="${cls(r.bb100)}">${sgn(r.bb100, 1)}</td></tr>`).join('')
        : '<tr><td colspan="5" class="empty">아직 20핸드 이상 플레이한 사람이 없어요</td></tr>');
  }

  /* ───────── 핸드 목록 ───────── */
  async function loadHands() {
    $('btnMore').disabled = true;
    try {
      const d = await Net.api('GET', '/api/hands?limit=30' + (lastId ? '&before=' + lastId : ''));
      const box = $('hands');
      if (!d.hands.length && !lastId) box.innerHTML = '<div class="empty">아직 기록된 핸드가 없어요. 친구와 플레이에서 로그인한 채로 게임하면 쌓여요.</div>';
      for (const h of d.hands) {
        const b = document.createElement('button');
        b.className = 'hrow';
        const when = new Date(h.at);
        b.innerHTML = `<span class="muted small">${when.toLocaleDateString()} ${when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
          <span>${esc(h.pos)}</span>
          <span class="mini">${mini(h.cards)}${h.board.length ? ' <span class="muted">|</span> ' + mini(h.board) : ''}</span>
          <span class="${cls(h.net)}">${sgn(h.netBB, 1)} BB</span>`;
        b.onclick = () => openReplay(h.id);
        box.appendChild(b);
        lastId = h.id;
      }
      $('btnMore').classList.toggle('hidden', d.hands.length < 30);
    } catch (e) { $('hands').insertAdjacentHTML('beforeend', `<div class="err">${esc(e.message)}</div>`); }
    $('btnMore').disabled = false;
  }
  $('btnMore').onclick = loadHands;

  /* ───────── 리플레이 ───────── */
  let rp = null;
  async function openReplay(id) {
    let d;
    try { d = await Net.api('GET', '/api/hands/' + id); } catch (e) { alert(e.message); return; }
    const h = d.hand;
    // 가려진 카드는 겹치지 않는 아무 카드로 채워 엔진을 돌리고, 화면에선 뒷면으로 표시
    const used = new Set(h.board);
    for (const p of h.players) if (p.cards) p.cards.forEach((c) => used.add(c));
    const free = [];
    for (let c = 0; c < 52; c++) if (!used.has(c)) free.push(c);
    const hidden = new Set();
    const full = Object.assign({}, h, {
      players: h.players.map((p) => {
        if (p.cards) return p;
        hidden.add(p.id);
        return Object.assign({}, p, { cards: [free.pop(), free.pop()] });
      }),
    });
    let r;
    try { r = R.replay(full); } catch (e) { alert('리플레이를 만들 수 없어요: ' + e.message); return; }
    rp = { h, steps: r.steps, i: 0, hidden, seat: d.seat };
    $('rpTitle').textContent = `핸드 #${h.handNo} · 방 ${d.room} · NL ${fmt(h.sb)}/${fmt(h.bb)}`;
    rpShow(r.steps.length - 1);
    rpShow(0);
    $('rpDlg').showModal();
  }
  function rpShow(i) {
    rp.i = Math.max(0, Math.min(rp.steps.length - 1, i));
    const st = rp.steps[rp.i], s = st.snap;
    const last = rp.i === rp.steps.length - 1;
    const board = s.board.slice();
    $('rpBoard').innerHTML = [0, 1, 2, 3, 4].map((k) => cardHTML(board[k])).join('');
    $('rpPot').textContent = '팟 ' + fmt(s.players.reduce((a, p) => a + (p.total || 0), 0));
    const hp = {};
    for (const p of rp.h.players) hp[p.id] = p;
    $('rpSeats').innerHTML = s.players.map((p, id) => {
      const rec = hp[id];
      if (!rec) return '';
      const show = !rp.hidden.has(id);
      const net = last ? `<span class="${cls(rec.net)}">${sgn(rec.net)}</span>` : (p.bet ? `베팅 ${fmt(p.bet)}` : '');
      return `<div class="rp-seat ${p.folded ? 'fold' : ''} ${st.actor === id ? 'actor' : ''} ${id === rp.seat ? 'me' : ''}">
        <div><b class="nm">${esc(rec.name)}</b> <span class="muted">${esc(rec.pos)}</span></div>
        <div class="cs">${(p.cards || []).map((c) => cardHTML(show ? c : null)).join('')}</div>
        <div class="muted">${fmt(p.stack)} ${net}</div>
      </div>`;
    }).join('');
    $('rpLabel').textContent = last && rp.h.result ? rp.h.result.pots.map((pt) => `${pt.winners.map((w) => (hp[w] || {}).name).join(' · ')} +${fmt(pt.amount)}${pt.handName ? ' (' + pt.handName + ')' : ''}`).join(' / ') : st.label;
    $('rpPos').textContent = `${rp.i + 1} / ${rp.steps.length}`;
  }
  $('rpFirst').onclick = () => rpShow(0);
  $('rpPrev').onclick = () => rpShow(rp.i - 1);
  $('rpNext').onclick = () => rpShow(rp.i + 1);
  $('rpLast').onclick = () => rpShow(rp.steps.length - 1);
  $('rpClose').onclick = () => $('rpDlg').close();
  $('rpDlg').addEventListener('keydown', (e) => { if (e.key === 'ArrowRight') rpShow(rp.i + 1); if (e.key === 'ArrowLeft') rpShow(rp.i - 1); });
  $('rpCopy').onclick = async () => {
    const h = Object.assign({}, rp.h, { players: rp.h.players.map((p) => Object.assign({}, p, { cards: p.cards || [] })) });
    try { await navigator.clipboard.writeText(R.handText(h)); $('rpCopy').textContent = '복사됨'; setTimeout(() => ($('rpCopy').textContent = '텍스트 복사'), 1200); } catch (e) { /* 무시 */ }
  };

  /* ───────── 계정 ───────── */
  const msg = (t, ok) => { $('acctMsg').textContent = t; $('acctMsg').classList.toggle('ok', !!ok); };
  $('btnPw').onclick = async () => {
    try {
      const d = await Net.api('POST', '/api/password', { oldPassword: $('pwOld').value, newPassword: $('pwNew').value });
      Net.setAuth(d);
      $('pwOld').value = $('pwNew').value = '';
      msg('비밀번호를 바꿨어요. 다른 기기는 다시 로그인해야 해요.', true);
    } catch (e) { msg(e.message); }
  };
  $('btnDel').onclick = async () => {
    if (!confirm('정말 탈퇴할까요? 모든 핸드 기록이 삭제되고 되돌릴 수 없어요.')) return;
    try { await Net.api('POST', '/api/delete-account', { password: $('delPw').value }); Net.setAuth(null); location.href = 'online.html'; }
    catch (e) { msg(e.message); }
  };
  $('btnLogout').onclick = async () => { await Net.logout(); boot(); };

  boot();
})();
