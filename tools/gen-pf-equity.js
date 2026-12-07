// 169×169 프리플랍 핸드 클래스 대 클래스 에쿼티 표 생성 → js/data/pf-equity.js
// node tools/gen-pf-equity.js [iters=2000]
const path = require('path');
for (const f of ['cards', 'evaluator', 'ranges']) require(path.join(__dirname, '..', 'js', f + '.js'));
const H = globalThis.Holdem, Rg = H.Ranges, Ev = H.Evaluator;
const iters = +process.argv[2] || 2000;
const L = Rg.ALL_LABELS, n = L.length;
const combos = L.map((l) => Rg.combosOf(l));
const eq = new Float64Array(n * n);
const rnd = (k) => Math.floor(Math.random() * k);
const t0 = Date.now();
const deck = new Int32Array(52), used = new Uint8Array(52), h7a = new Array(7), h7b = new Array(7);
for (let i = 0; i < n; i++) {
  for (let j = i; j < n; j++) {
    let win = 0, cnt = 0;
    for (let t = 0; t < iters; t++) {
      const a = combos[i][rnd(combos[i].length)], b = combos[j][rnd(combos[j].length)];
      if (a[0] === b[0] || a[0] === b[1] || a[1] === b[0] || a[1] === b[1]) continue;
      used.fill(0); used[a[0]] = used[a[1]] = used[b[0]] = used[b[1]] = 1;
      let m = 0;
      for (let c = 0; c < 52; c++) if (!used[c]) deck[m++] = c;
      for (let k = 0; k < 5; k++) { const r = k + rnd(m - k); const x = deck[k]; deck[k] = deck[r]; deck[r] = x; }
      h7a[0] = a[0]; h7a[1] = a[1]; h7b[0] = b[0]; h7b[1] = b[1];
      for (let k = 0; k < 5; k++) h7a[k + 2] = h7b[k + 2] = deck[k];
      const sa = Ev.evaluate(h7a), sb = Ev.evaluate(h7b);
      win += sa > sb ? 1 : sa === sb ? 0.5 : 0; cnt++;
    }
    const e = cnt ? win / cnt : 0.5;
    eq[i * n + j] = e; eq[j * n + i] = 1 - e;
  }
  if (i % 20 === 0) process.stderr.write(`${i}/${n} ${((Date.now() - t0) / 1000).toFixed(0)}s\n`);
}
for (let i = 0; i < n; i++) eq[i * n + i] = 0.5;
const q = Array.from(eq, (x) => Math.round(x * 1000));
const out = `/* 자동 생성: node tools/gen-pf-equity.js ${iters} — 169 핸드 클래스 대 클래스 프리플랍 에쿼티 (‰, 몬테카를로 ${iters}회) */
(function (root) {
  const H = root.Holdem = root.Holdem || {};
  H.PFEQ = { labels: ${JSON.stringify(L)}, permille: ${JSON.stringify(q)} };
})(typeof window !== 'undefined' ? window : globalThis);
`;
require('fs').writeFileSync(path.join(__dirname, '..', 'js', 'data', 'pf-equity.js'), out);
console.log('done', ((Date.now() - t0) / 1000).toFixed(0) + 's');
