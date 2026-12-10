// SPDX-License-Identifier: GPL-3.0-only
// ---- Login and roles: who is logged in (GET /me), what the page shows for that role, logout. The board checks
// every request; this only hides what the user cannot use. A 401 from the board (session ended) goes to the login
// page. Roles: listener (audio, status), operator (and CAT control), admin (and settings, users, OTA). TX needs the
// user's TX flag (and the TX password, as before).
let authMe = null;              // {id, name, role, tx, may_tx, token} or null (unknown: older board, no accounts)
const AUTH_ROLES = { listener: 1, operator: 2, admin: 3 };

(() => {
  const realFetch = window.fetch.bind(window);
  let leaving = false;
  window.fetch = async (input, init) => {
    const res = await realFetch(input, init);
    if (res.status === 401 && !leaving) {
      let url;
      try { url = new URL(typeof input === 'string' ? input : input.url, location.href); } catch (e) { url = null; }
      if (url && url.origin === location.origin && url.pathname !== '/login') {
        leaving = true;
        location.href = '/login';
      }
    }
    return res;
  };
})();

function authRoleAtLeast(role) {
  return !authMe || (AUTH_ROLES[authMe.role] || 0) >= AUTH_ROLES[role];
}

function authApply() {
  const b = document.body;
  b.classList.toggle('auth-on', !!authMe);
  for (const r of Object.keys(AUTH_ROLES)) b.classList.toggle('role-' + r, !!authMe && authMe.role === r);
  b.classList.toggle('may-tx', !authMe || !!authMe.may_tx);
  const box = document.getElementById('authBox');
  if (!authMe) { box.hidden = true; return; }
  document.getElementById('authUser').textContent = authMe.name;
  document.getElementById('authRole').textContent = authMe.role + (authMe.may_tx ? ' · TX' : '');
  box.hidden = false;
}

async function authLoad() {
  try {
    const res = await fetch('/me', { cache: 'no-store', signal: AbortSignal.timeout(5000) });
    if (!res.ok) return;
    const d = await res.json();
    authMe = d && d.user && d.user.role ? d.user : null;
  } catch (e) { /* unknown: show everything, the board still checks */ }
  authApply();
}

async function authLogout() {
  try {
    await fetch('/logout', { method: 'POST', headers: { 'X-Requested-With': 'ftx1' }, cache: 'no-store' });
  } catch (e) {}
  location.href = '/login';
}

document.getElementById('authLogout').addEventListener('click', authLogout);
const authReady = authLoad();
