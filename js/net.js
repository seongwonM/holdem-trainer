/* 서버 주소 · 계정 API 공용 모듈 (online.html, profile.html) */
(function () {
  'use strict';
  const SERVER_KEY = 'holdemOnline.server', AUTH_KEY = 'holdemOnline.auth';

  function serverBase() {
    const q = new URLSearchParams(location.search).get('server');
    if (q) localStorage.setItem(SERVER_KEY, q);
    const saved = localStorage.getItem(SERVER_KEY);
    if (saved) return saved.replace(/\/+$/, '');
    // 서버(Render·로컬)에서 연 페이지면 같은 주소, GitHub Pages·파일이면 설정된 서버
    if (/^https?:$/.test(location.protocol) && !/github\.io$/.test(location.hostname)) return location.origin;
    if (window.HOLDEM_SERVER) return window.HOLDEM_SERVER.replace(/\/+$/, '');
    return '';
  }
  function setServer(v) {
    if (v) localStorage.setItem(SERVER_KEY, v.trim()); else localStorage.removeItem(SERVER_KEY);
  }

  // 로그인 정보: { token, user: { id, username } }
  function getAuth() { try { return JSON.parse(localStorage.getItem(AUTH_KEY) || 'null'); } catch (e) { return null; } }
  function setAuth(a) { if (a) localStorage.setItem(AUTH_KEY, JSON.stringify(a)); else localStorage.removeItem(AUTH_KEY); }

  async function api(method, path, body) {
    const base = serverBase();
    if (!base) throw new Error('서버 주소가 설정되지 않았습니다');
    const a = getAuth();
    let r;
    try {
      r = await fetch(base + path, {
        method,
        headers: Object.assign({ 'content-type': 'application/json' }, a ? { authorization: 'Bearer ' + a.token } : {}),
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (e) { throw new Error('서버에 연결할 수 없습니다 (무료 서버는 깨어나는 데 30초쯤 걸릴 수 있어요)'); }
    let data = {};
    try { data = await r.json(); } catch (e) { /* 빈 응답 */ }
    if (r.status === 401 && a && path !== '/api/login') setAuth(null);
    if (!r.ok) { const err = new Error(data.error || '요청 실패 (' + r.status + ')'); err.status = r.status; throw err; }
    return data;
  }

  async function signup(username, password) { const d = await api('POST', '/api/signup', { username, password }); setAuth(d); return d.user; }
  async function login(username, password) { const d = await api('POST', '/api/login', { username, password }); setAuth(d); return d.user; }
  async function logout() { try { await api('POST', '/api/logout'); } catch (e) { /* 무시 */ } setAuth(null); }
  async function me() { if (!getAuth()) return null; try { const d = await api('GET', '/api/me'); return Object.assign({}, d.user, { bank: d.bank || null }); } catch (e) { return e.status === 401 ? null : (getAuth() || {}).user || null; } }

  window.HoldemNet = { serverBase, setServer, getAuth, setAuth, api, signup, login, logout, me };
})();
