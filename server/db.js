/* DB 계층 — 방 상태 · 계정 · 세션 · 핸드 기록
 *
 * - DATABASE_URL 이 있으면 그 Postgres(Neon 등)에 연결
 * - 없으면 PGlite(Node 안에서 도는 진짜 Postgres) — 로컬 개발용, server/data/pglite 에 저장
 *   DB_DIR=':memory:' 면 메모리 전용(테스트)
 * 숫자 주의: pg 는 bigint/numeric 을 문자열로 돌려주므로 항상 Number() 처리
 */
'use strict';
const path = require('path');
const crypto = require('crypto');

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS holdem_rooms (
    code TEXT PRIMARY KEY, data JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS holdem_users (
    id BIGSERIAL PRIMARY KEY,
    username TEXT NOT NULL,
    username_key TEXT NOT NULL UNIQUE,
    pass_hash TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_login TIMESTAMPTZ)`,
  `CREATE TABLE IF NOT EXISTS holdem_sessions (
    token_hash TEXT PRIMARY KEY,
    user_id BIGINT NOT NULL REFERENCES holdem_users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS holdem_hands (
    id BIGSERIAL PRIMARY KEY,
    room_code TEXT NOT NULL,
    hand_no INT NOT NULL,
    played_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    bb INT NOT NULL,
    data JSONB NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS holdem_hand_players (
    hand_id BIGINT NOT NULL REFERENCES holdem_hands(id) ON DELETE CASCADE,
    user_id BIGINT NOT NULL REFERENCES holdem_users(id) ON DELETE CASCADE,
    seat INT NOT NULL,
    pos TEXT NOT NULL,
    net BIGINT NOT NULL,
    net_bb DOUBLE PRECISION NOT NULL,
    vpip BOOLEAN NOT NULL,
    pfr BOOLEAN NOT NULL,
    saw_flop BOOLEAN NOT NULL,
    showdown BOOLEAN NOT NULL,
    won BOOLEAN NOT NULL,
    PRIMARY KEY (hand_id, user_id))`,
  `CREATE INDEX IF NOT EXISTS holdem_hp_user ON holdem_hand_players (user_id, hand_id DESC)`,
  `CREATE INDEX IF NOT EXISTS holdem_sessions_user ON holdem_sessions (user_id)`,
  // 보유 금액 (계정 지갑) — 캐시 테이블 바이인 때 빠지고, 일어날 때 남은 칩이 돌아옴
  `ALTER TABLE holdem_users ADD COLUMN IF NOT EXISTS bankroll BIGINT NOT NULL DEFAULT 100000`,
  `ALTER TABLE holdem_users ADD COLUMN IF NOT EXISTS bonus_day DATE`,
  `CREATE TABLE IF NOT EXISTS holdem_bank_tx (
    id BIGSERIAL PRIMARY KEY,
    user_id BIGINT NOT NULL REFERENCES holdem_users(id) ON DELETE CASCADE,
    amount BIGINT NOT NULL,
    balance BIGINT NOT NULL,
    reason TEXT NOT NULL,
    room_code TEXT,
    at TIMESTAMPTZ NOT NULL DEFAULT now())`,
  `CREATE INDEX IF NOT EXISTS holdem_tx_user ON holdem_bank_tx (user_id, id DESC)`,
  // 핸드 공유 링크 (토큰을 아는 사람은 로그인 없이 그 사람 시점의 리플레이를 봄)
  `CREATE TABLE IF NOT EXISTS holdem_shares (
    token TEXT PRIMARY KEY,
    hand_id BIGINT NOT NULL REFERENCES holdem_hands(id) ON DELETE CASCADE,
    user_id BIGINT NOT NULL REFERENCES holdem_users(id) ON DELETE CASCADE,
    seat INT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (hand_id, user_id))`,
];
const START_BANKROLL = 100000, DAILY_BONUS = 20000;

async function connect(env) {
  env = env || process.env;
  let q, close, kind;
  if (env.DATABASE_URL) {
    const { Pool } = require('pg');
    const pool = new Pool({ connectionString: env.DATABASE_URL, max: 4, idleTimeoutMillis: 30000, connectionTimeoutMillis: 20000 });
    pool.on('error', (e) => console.error('pg pool error', e.message));
    q = async (text, params) => { const r = await pool.query(text, params); return { rows: r.rows, count: r.rowCount || 0 }; };
    close = () => pool.end();
    kind = 'postgres';
  } else {
    const { PGlite } = await import('@electric-sql/pglite');
    const dir = env.DB_DIR === ':memory:' ? undefined : (env.DB_DIR || path.join(__dirname, 'data', 'pglite'));
    if (dir) require('fs').mkdirSync(dir, { recursive: true });
    const db = dir ? new PGlite(dir) : new PGlite();
    await db.waitReady;
    q = async (text, params) => { const r = await db.query(text, params); return { rows: r.rows, count: r.affectedRows || 0 }; };
    close = () => db.close();
    kind = dir ? 'pglite(' + dir + ')' : 'pglite(메모리)';
  }
  for (const s of SCHEMA) await q(s);
  return makeRepo(q, close, kind);
}

const json = (d) => (typeof d === 'string' ? JSON.parse(d) : d);
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

/* ── 비밀번호: scrypt (salt 16B, N=16384) ── */
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const h = crypto.scryptSync(pw, salt, 32, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('hex')}$${h.toString('hex')}`;
}
function checkPassword(pw, stored) {
  const [alg, salt, hex] = String(stored).split('$');
  if (alg !== 'scrypt' || !salt || !hex) return false;
  const h = crypto.scryptSync(pw, Buffer.from(salt, 'hex'), 32, { N: 16384, r: 8, p: 1 });
  const want = Buffer.from(hex, 'hex');
  return want.length === h.length && crypto.timingSafeEqual(want, h);
}
// 계정 없는 사용자 로그인 시도에도 같은 시간 소모 (사용자 존재 여부 노출 방지)
const DUMMY_HASH = hashPassword(crypto.randomBytes(8).toString('hex'));

function makeRepo(q, close, kind) {
  const SESSION_DAYS = 30;
  return {
    kind, close, query: q,

    /* ── 방 ── */
    async loadRoom(code) {
      const r = await q('SELECT data FROM holdem_rooms WHERE code = $1', [code]);
      return r.rows.length ? json(r.rows[0].data) : null;
    },
    async saveRoom(code, data) {
      await q(`INSERT INTO holdem_rooms (code, data, updated_at) VALUES ($1, $2::jsonb, now())
               ON CONFLICT (code) DO UPDATE SET data = EXCLUDED.data, updated_at = now()`, [code, JSON.stringify(data)]);
    },
    async removeRoom(code) { await q('DELETE FROM holdem_rooms WHERE code = $1', [code]); },
    async roomExists(code) { return (await q('SELECT 1 FROM holdem_rooms WHERE code = $1', [code])).rows.length > 0; },
    async cleanup(days) {
      const a = await q(`DELETE FROM holdem_rooms WHERE updated_at < now() - ($1::int * interval '1 day')`, [days]);
      const b = await q('DELETE FROM holdem_sessions WHERE expires_at < now()');
      return a.count + b.count;
    },

    /* ── 계정 ── */
    async createUser(username, password) {
      const key = username.toLowerCase();
      const exists = await q('SELECT 1 FROM holdem_users WHERE username_key = $1', [key]);
      if (exists.rows.length) return { error: '이미 있는 아이디입니다' };
      try {
        const r = await q('INSERT INTO holdem_users (username, username_key, pass_hash) VALUES ($1, $2, $3) RETURNING id, username, created_at',
          [username, key, hashPassword(password)]);
        return { user: { id: Number(r.rows[0].id), username: r.rows[0].username } };
      } catch (e) {
        if (/unique|duplicate/i.test(e.message)) return { error: '이미 있는 아이디입니다' };
        throw e;
      }
    },
    async verifyUser(username, password) {
      const r = await q('SELECT id, username, pass_hash FROM holdem_users WHERE username_key = $1', [String(username).toLowerCase()]);
      if (!r.rows.length) { checkPassword(password, DUMMY_HASH); return null; }
      const u = r.rows[0];
      if (!checkPassword(password, u.pass_hash)) return null;
      await q('UPDATE holdem_users SET last_login = now() WHERE id = $1', [u.id]);
      return { id: Number(u.id), username: u.username };
    },
    async changePassword(userId, oldPw, newPw) {
      const r = await q('SELECT pass_hash FROM holdem_users WHERE id = $1', [userId]);
      if (!r.rows.length || !checkPassword(oldPw, r.rows[0].pass_hash)) return false;
      await q('UPDATE holdem_users SET pass_hash = $1 WHERE id = $2', [hashPassword(newPw), userId]);
      await q('DELETE FROM holdem_sessions WHERE user_id = $1', [userId]); // 다른 기기 로그아웃
      return true;
    },
    async deleteUser(userId) { await q('DELETE FROM holdem_users WHERE id = $1', [userId]); },

    /* ── 세션 (토큰 원문은 저장하지 않고 sha256만) ── */
    async createSession(userId) {
      const token = crypto.randomBytes(32).toString('hex');
      await q(`INSERT INTO holdem_sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + ($3::int * interval '1 day'))`, [sha(token), userId, SESSION_DAYS]);
      return token;
    },
    async userBySession(token) {
      if (!token || typeof token !== 'string' || token.length > 100) return null;
      const r = await q(`SELECT u.id, u.username FROM holdem_sessions s JOIN holdem_users u ON u.id = s.user_id
                         WHERE s.token_hash = $1 AND s.expires_at > now()`, [sha(token)]);
      return r.rows.length ? { id: Number(r.rows[0].id), username: r.rows[0].username } : null;
    },
    async deleteSession(token) { await q('DELETE FROM holdem_sessions WHERE token_hash = $1', [sha(String(token || ''))]); },

    /* ── 핸드 기록 ──
     * hist: 엔진 history 항목(모든 홀카드 포함 — 서버에만 저장, API 에서 가려서 보냄)
     * players: [{ userId, pid }] 로그인한 참가자 */
    async recordHand(roomCode, hist, players) {
      if (!players.length) return null;
      const r = await q('INSERT INTO holdem_hands (room_code, hand_no, bb, data) VALUES ($1, $2, $3, $4::jsonb) RETURNING id',
        [roomCode, hist.handNo, hist.bb, JSON.stringify(hist)]);
      const id = Number(r.rows[0].id);
      for (const { userId, pid } of players) {
        const hp = hist.players.find((p) => p.id === pid);
        if (!hp) continue;
        const acts = hist.actions.filter((a) => a.pid === pid && a.type !== 'post');
        const pre = acts.filter((a) => a.street === 'preflop');
        const foldedPre = pre.some((a) => a.type === 'fold');
        const won = (hist.result && hist.result.pots || []).some((pt) => pt.winners.includes(pid));
        // 그사이 탈퇴한 회원은 건너뜀 (외래키 오류로 다른 사람 기록까지 실패하지 않게)
        await q(`INSERT INTO holdem_hand_players (hand_id, user_id, seat, pos, net, net_bb, vpip, pfr, saw_flop, showdown, won)
                 SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11 WHERE EXISTS (SELECT 1 FROM holdem_users WHERE id = $2) ON CONFLICT DO NOTHING`,
        [id, userId, pid, hp.pos, hp.net, hp.net / hist.bb,
          pre.some((a) => a.type === 'call' || a.isRaise), pre.some((a) => a.isRaise),
          hist.board.length >= 3 && !foldedPre, !!hp.shown && hist.result && hist.result.type === 'showdown', won]);
      }
      return id;
    },
    async history(userId, limit, before) {
      const r = await q(`SELECT h.id, h.room_code, h.hand_no, h.played_at, h.bb, hp.seat, hp.pos, hp.net, hp.net_bb, hp.won, h.data
                         FROM holdem_hand_players hp JOIN holdem_hands h ON h.id = hp.hand_id
                         WHERE hp.user_id = $1 AND ($3::bigint IS NULL OR h.id < $3::bigint)
                         ORDER BY h.id DESC LIMIT $2`, [userId, limit, before || null]);
      return r.rows.map((x) => {
        const d = json(x.data);
        const me = d.players.find((p) => p.id === Number(x.seat));
        return {
          id: Number(x.id), room: x.room_code, handNo: Number(x.hand_no), at: x.played_at, bb: Number(x.bb), pos: x.pos,
          net: Number(x.net), netBB: Number(x.net_bb), won: !!x.won, cards: me ? me.cards : [], board: d.board, players: d.players.length,
        };
      });
    },
    async hand(userId, handId) {
      const r = await q(`SELECT h.id, h.room_code, h.played_at, hp.seat, h.data FROM holdem_hand_players hp JOIN holdem_hands h ON h.id = hp.hand_id
                         WHERE hp.user_id = $1 AND h.id = $2`, [userId, handId]);
      if (!r.rows.length) return null;
      return { id: Number(r.rows[0].id), room: r.rows[0].room_code, at: r.rows[0].played_at, seat: Number(r.rows[0].seat), data: json(r.rows[0].data) };
    },
    async stats(userId) {
      const r = await q(`SELECT count(*) AS hands, coalesce(sum(net),0) AS net, coalesce(sum(net_bb),0) AS net_bb,
                           coalesce(avg(vpip::int),0) AS vpip, coalesce(avg(pfr::int),0) AS pfr,
                           coalesce(sum(saw_flop::int),0) AS saw_flop, coalesce(sum(showdown::int),0) AS showdown,
                           coalesce(sum((showdown AND won)::int),0) AS sd_won, coalesce(sum(won::int),0) AS won,
                           count(DISTINCT h.room_code) AS rooms, min(h.played_at) AS first_at
                         FROM holdem_hand_players hp JOIN holdem_hands h ON h.id = hp.hand_id WHERE hp.user_id = $1`, [userId]);
      const s = r.rows[0];
      const pos = await q(`SELECT pos, count(*) AS n, sum(net_bb) AS bb, avg(vpip::int) AS vpip FROM holdem_hand_players
                           WHERE user_id = $1 GROUP BY pos ORDER BY n DESC`, [userId]);
      const graph = await q(`SELECT hand_id, net_bb FROM holdem_hand_players WHERE user_id = $1 ORDER BY hand_id ASC`, [userId]);
      let cum = 0;
      const pts = graph.rows.map((g, i) => ({ h: i + 1, bb: Math.round((cum += Number(g.net_bb)) * 10) / 10 }));
      return {
        hands: Number(s.hands), net: Number(s.net), netBB: Number(s.net_bb), vpip: Number(s.vpip), pfr: Number(s.pfr),
        sawFlop: Number(s.saw_flop), showdown: Number(s.showdown), sdWon: Number(s.sd_won), won: Number(s.won), rooms: Number(s.rooms), firstAt: s.first_at,
        byPos: pos.rows.map((p) => ({ pos: p.pos, n: Number(p.n), bb: Number(p.bb), vpip: Number(p.vpip) })),
        graph: thin(pts, 400),
      };
    },
    /* ── 보유 금액 ── */
    async bank(userId) {
      const r = await q('SELECT bankroll, (bonus_day IS NULL OR bonus_day < CURRENT_DATE) AS bonus FROM holdem_users WHERE id = $1', [userId]);
      return r.rows.length ? { bankroll: Number(r.rows[0].bankroll), bonus: !!r.rows[0].bonus, bonusAmount: DAILY_BONUS } : null;
    },
    // 바이인: want 만큼 (모자라면 가진 만큼, 단 min 미만이면 0) 빼고 실제로 뺀 금액을 돌려줌
    async buyIn(userId, want, min, reason, roomCode) {
      const r = await q(`WITH u AS (SELECT id, bankroll FROM holdem_users WHERE id = $1 FOR UPDATE)
                         UPDATE holdem_users h SET bankroll = h.bankroll - LEAST(u.bankroll, $2::bigint)
                         FROM u WHERE h.id = u.id AND LEAST(u.bankroll, $2::bigint) >= $3::bigint
                         RETURNING h.bankroll AS bal, LEAST(u.bankroll, $2::bigint) AS taken`, [userId, want, Math.max(1, min)]);
      if (!r.rows.length) return { taken: 0, balance: null };
      const taken = Number(r.rows[0].taken), bal = Number(r.rows[0].bal);
      await q('INSERT INTO holdem_bank_tx (user_id, amount, balance, reason, room_code) VALUES ($1, $2, $3, $4, $5)', [userId, -taken, bal, reason, roomCode || null]);
      return { taken, balance: bal };
    },
    async credit(userId, amount, reason, roomCode) {
      amount = Math.max(0, Math.round(amount));
      const r = await q('UPDATE holdem_users SET bankroll = bankroll + $2 WHERE id = $1 RETURNING bankroll', [userId, amount]);
      if (!r.rows.length) return null; // 탈퇴한 계정
      const bal = Number(r.rows[0].bankroll);
      if (amount) await q('INSERT INTO holdem_bank_tx (user_id, amount, balance, reason, room_code) VALUES ($1, $2, $3, $4, $5)', [userId, amount, bal, reason, roomCode || null]);
      return bal;
    },
    async claimBonus(userId) {
      const r = await q(`UPDATE holdem_users SET bankroll = bankroll + $2, bonus_day = CURRENT_DATE
                         WHERE id = $1 AND (bonus_day IS NULL OR bonus_day < CURRENT_DATE) RETURNING bankroll`, [userId, DAILY_BONUS]);
      if (!r.rows.length) return null;
      const bal = Number(r.rows[0].bankroll);
      await q('INSERT INTO holdem_bank_tx (user_id, amount, balance, reason) VALUES ($1, $2, $3, $4)', [userId, DAILY_BONUS, bal, '일일 지원금']);
      return bal;
    },
    async bankHistory(userId, limit) {
      const r = await q('SELECT amount, balance, reason, room_code, at FROM holdem_bank_tx WHERE user_id = $1 ORDER BY id DESC LIMIT $2', [userId, limit]);
      return r.rows.map((x) => ({ amount: Number(x.amount), balance: Number(x.balance), reason: x.reason, room: x.room_code, at: x.at }));
    },
    async richList() {
      const r = await q('SELECT username, bankroll FROM holdem_users ORDER BY bankroll DESC, id ASC LIMIT 30');
      return r.rows.map((x) => ({ username: x.username, bankroll: Number(x.bankroll) }));
    },

    /* ── 상대 전적: 같은 핸드에 있었던 다른 회원별 내 손익 ── */
    async rivals(userId) {
      const r = await q(`SELECT u.username, count(*) AS hands, sum(a.net_bb) AS my_bb, sum(b.net_bb) AS their_bb
                         FROM holdem_hand_players a JOIN holdem_hand_players b ON b.hand_id = a.hand_id AND b.user_id <> a.user_id
                         JOIN holdem_users u ON u.id = b.user_id
                         WHERE a.user_id = $1 GROUP BY u.id, u.username ORDER BY count(*) DESC LIMIT 20`, [userId]);
      return r.rows.map((x) => ({ username: x.username, hands: Number(x.hands), myBB: Number(x.my_bb), theirBB: Number(x.their_bb) }));
    },

    /* ── 리크 분석용: 최근 핸드 원본 (가리기는 서버 API 에서) ── */
    async handsFull(userId, limit) {
      const r = await q(`SELECT h.id, h.room_code, h.played_at, hp.seat, h.data FROM holdem_hand_players hp JOIN holdem_hands h ON h.id = hp.hand_id
                         WHERE hp.user_id = $1 ORDER BY h.id DESC LIMIT $2`, [userId, limit]);
      return r.rows.map((x) => ({ id: Number(x.id), room: x.room_code, at: x.played_at, seat: Number(x.seat), data: json(x.data) }));
    },

    /* ── 공유 · 카드 공개 ── */
    async createShare(userId, handId) {
      const h = await q('SELECT seat FROM holdem_hand_players WHERE user_id = $1 AND hand_id = $2', [userId, handId]);
      if (!h.rows.length) return null;
      const old = await q('SELECT token FROM holdem_shares WHERE user_id = $1 AND hand_id = $2', [userId, handId]);
      if (old.rows.length) return old.rows[0].token;
      const tk = crypto.randomBytes(12).toString('base64url');
      await q('INSERT INTO holdem_shares (token, hand_id, user_id, seat) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING', [tk, handId, userId, Number(h.rows[0].seat)]);
      return (await q('SELECT token FROM holdem_shares WHERE user_id = $1 AND hand_id = $2', [userId, handId])).rows[0].token;
    },
    async sharedHand(token) {
      if (typeof token !== 'string' || token.length > 40) return null;
      const r = await q(`SELECT s.seat, u.username, h.id, h.room_code, h.played_at, h.data FROM holdem_shares s
                         JOIN holdem_hands h ON h.id = s.hand_id JOIN holdem_users u ON u.id = s.user_id WHERE s.token = $1`, [token]);
      if (!r.rows.length) return null;
      const x = r.rows[0];
      return { id: Number(x.id), room: x.room_code, at: x.played_at, seat: Number(x.seat), username: x.username, data: json(x.data) };
    },
    // 핸드가 끝난 뒤 "카드 보여주기" — 기록에도 공개로 표시
    async revealCards(handId, pid) {
      const r = await q('SELECT data FROM holdem_hands WHERE id = $1', [handId]);
      if (!r.rows.length) return;
      const d = json(r.rows[0].data);
      const p = d.players.find((x) => x.id === pid);
      if (!p || p.shown) return;
      p.shown = true; p.revealed = true;
      await q('UPDATE holdem_hands SET data = $2::jsonb WHERE id = $1', [handId, JSON.stringify(d)]);
    },
    // 오래된 방을 지우기 전에 그 방 칩을 주인에게 돌려주려고 읽음
    async expiringRooms(days) {
      const r = await q(`SELECT data FROM holdem_rooms WHERE updated_at < now() - ($1::int * interval '1 day')`, [days]);
      return r.rows.map((x) => json(x.data));
    },

    async leaderboard(minHands) {
      const r = await q(`SELECT u.username, count(*) AS hands, sum(hp.net_bb) AS bb
                         FROM holdem_hand_players hp JOIN holdem_users u ON u.id = hp.user_id
                         GROUP BY u.id, u.username HAVING count(*) >= $1 ORDER BY sum(hp.net_bb) DESC LIMIT 30`, [minHands]);
      return r.rows.map((x) => ({ username: x.username, hands: Number(x.hands), bb: Number(x.bb), bb100: (Number(x.bb) / Number(x.hands)) * 100 }));
    },
  };
}

// 그래프 점이 너무 많으면 균등하게 줄임 (마지막 점 유지)
function thin(pts, max) {
  if (pts.length <= max) return pts;
  const out = [];
  const step = pts.length / max;
  for (let i = 0; i < max; i++) out.push(pts[Math.floor(i * step)]);
  out.push(pts[pts.length - 1]);
  return out;
}

module.exports = { connect, hashPassword, checkPassword, START_BANKROLL, DAILY_BONUS };
