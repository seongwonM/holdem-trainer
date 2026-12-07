/* 친구 플레이 서버 주소.
 * - 서버(Render 등)에서 online.html 을 직접 열면 비워둬도 됨 (같은 주소로 접속)
 * - GitHub Pages 에서 열 때 접속할 서버 주소를 여기에 넣음. 예: 'https://holdem-trainer.onrender.com' */
window.HOLDEM_SERVER = 'https://holdem-trainer-41ut.onrender.com';

// GitHub Pages 에서 온라인 페이지를 열면 서버 사이트로 바로 이동 (로그인·초대 링크가 한 주소에 모이도록)
(function () {
  const s = window.HOLDEM_SERVER;
  window.HOLDEM_ONLINE_URL = s && /github\.io$/.test(location.hostname) ? s.replace(/\/+$/, '') + '/online.html' : 'online.html';
  if (!s || !/github\.io$/.test(location.hostname) || new URLSearchParams(location.search).get('server')) return;
  const page = location.pathname.split('/').pop();
  if (page === 'online.html' || page === 'profile.html') location.replace(s.replace(/\/+$/, '') + '/' + page + location.search + location.hash);
})();
