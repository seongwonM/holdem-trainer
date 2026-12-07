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
];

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
        await q(`INSERT INTO holdem_hand_players (hand_id, user_id, seat, pos, net, net_bb, vpip, pfr, saw_flop, showdown, won)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING`,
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

module.exports = { connect, hashPassword, checkPassword };
