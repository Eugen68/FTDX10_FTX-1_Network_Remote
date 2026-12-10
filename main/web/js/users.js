// SPDX-License-Identifier: GPL-3.0-only
// ---- Settings → Users: everyone changes their own password; an admin lists, adds, edits and deletes users and
// makes API tokens (GET / POST /users). The board refuses to delete or demote the last admin.
const usersBody = document.getElementById('usersBody');
const usersInfo = document.getElementById('usersInfo');
const pwForm = document.getElementById('pwForm');
const pwInfo = document.getElementById('pwInfo');
const userAddForm = document.getElementById('userAddForm');

async function usersPost(body) {
  for (let attempt = 0; ; ++attempt) {
    const res = await fetch('/users', { method: 'POST', headers: CAT_POST_HEADERS, cache: 'no-store', body: JSON.stringify(body) });
    if (res.status === 503 && attempt < 20) { await new Promise((done) => setTimeout(done, 3000)); continue; }
    const d = await res.json().catch(() => ({}));
    if (!res.ok || !d.ok) throw new Error(d.error || 'HTTP ' + res.status);
    return d;
  }
}

function usersCell(child) {
  const td = document.createElement('td');
  if (typeof child === 'string') td.textContent = child; else if (child) td.append(child);
  return td;
}

function usersButton(text, title, action) {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = text;
  b.title = title;
  b.addEventListener('click', action);
  return b;
}

async function usersAct(body, done) {
  usersInfo.textContent = '…';
  try {
    const d = await usersPost(body);
    usersInfo.textContent = done || 'Saved';
    await usersLoad(d);
    return d;
  } catch (e) {
    usersInfo.textContent = e.message;
    return null;
  }
}

function usersRow(u) {
  const tr = document.createElement('tr');
  const me = authMe && authMe.id === u.id;
  tr.append(usersCell(u.name + (me ? ' (you)' : '')));
  const role = document.createElement('select');
  for (const r of ['listener', 'operator', 'admin']) role.add(new Option(r[0].toUpperCase() + r.slice(1), r, false, r === u.role));
  role.addEventListener('change', () => usersAct({ op: 'edit', id: u.id, role: role.value }));
  tr.append(usersCell(role));
  const tx = document.createElement('input');
  tx.type = 'checkbox';
  tx.checked = u.tx;
  tx.title = 'May transmit (operator or admin, with the TX password)';
  tx.addEventListener('change', () => usersAct({ op: 'edit', id: u.id, tx: tx.checked }));
  tr.append(usersCell(tx));
  const tokenCell = usersCell(u.token ? 'set' : '—');
  tr.append(tokenCell);
  const actions = document.createElement('span');
  actions.append(
    usersButton('Token', 'Make a new API token (replaces the old one; shown once)', async () => {
      if (u.token && !confirm(`Replace the API token of ${u.name}? Programs using the old one stop working.`)) return;
      const d = await usersAct({ op: 'token', id: u.id }, 'New token: copy it now, it is not shown again');
      if (d && d.token) {
        const row = [...usersBody.rows].find((r) => r.dataset.id === String(u.id));
        if (row) { row.cells[3].innerHTML = ''; const t = document.createElement('span'); t.className = 'users-token'; t.textContent = d.token; row.cells[3].append(t); }
      }
    }),
    usersButton('Password', 'Set a new password for this user', () => {
      const pass = prompt(`New password for ${u.name} (6 to 64 characters):`);
      if (pass) usersAct({ op: 'edit', id: u.id, pass }, 'Password changed');
    }),
    usersButton('Delete', 'Delete this user', () => {
      if (confirm(`Delete the user ${u.name}?`)) usersAct({ op: 'delete', id: u.id }, 'Deleted');
    }));
  if (u.token) actions.append(usersButton('No token', 'Remove the API token', () => usersAct({ op: 'untoken', id: u.id }, 'Token removed')));
  tr.append(usersCell(actions));
  tr.dataset.id = String(u.id);
  return tr;
}

async function usersLoad() {
  const admin = authMe && authMe.role === 'admin';
  document.getElementById('usersAdmin').hidden = !admin;
  if (!admin) return;
  try {
    const res = await fetch('/users', { cache: 'no-store', signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const d = await res.json();
    usersBody.replaceChildren(...(d.users || []).map(usersRow));
    userAddForm.querySelector('button').disabled = (d.users || []).length >= (d.max || 8);
  } catch (e) {
    usersInfo.textContent = 'User list unavailable';
  }
}

pwForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = pwForm.elements;
  if (f.pass.value !== f.pass2.value) { pwInfo.textContent = 'The two new passwords differ'; return; }
  pwInfo.textContent = '…';
  try {
    await usersPost({ op: 'password', old: f.old.value, pass: f.pass.value });
    pwForm.reset();
    pwInfo.textContent = 'Password changed';
  } catch (err) {
    pwInfo.textContent = err.message;
  }
});

userAddForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!userAddForm.reportValidity()) return;
  const f = userAddForm.elements;
  const d = await usersAct({ op: 'add', name: f.name.value.trim(), pass: f.pass.value, role: f.role.value, tx: f.tx.checked }, 'User added');
  if (d) userAddForm.reset();
});
