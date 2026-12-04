// SPDX-License-Identifier: GPL-3.0-only
// ---- BOARD LOG: the board's own log (GET /syslog, serial menu b) and diagnostic commands (POST /syscmd: help,
// status, log <level>, cat <commands>, reboot). The panel shows only when the board keeps its log; it reads the log
// once a second while it is open.
const boardLogSection = document.getElementById('boardLogSection');
const boardLogText = document.getElementById('boardLogText');
const boardLogInfo = document.getElementById('boardLogInfo');
const BOARD_LOG_KEEP = 200000;   // characters shown at most
let boardLogNext = 0, boardLogBusy = false;

async function boardLogPoll(first = false) {
  if (boardLogBusy || (!first && (!boardLogSection.open || document.getElementById('boardLogPause').checked))) return;
  boardLogBusy = true;
  try {
    const res = await fetch('/syslog?since=' + boardLogNext, { cache: 'no-store', signal: AbortSignal.timeout(5000) });
    if (res.status === 404) { boardLogSection.hidden = true; return; }
    if (!res.ok) throw new Error('HTTP ' + res.status);
    boardLogSection.hidden = false;
    const text = await res.text();
    boardLogNext = Number(res.headers.get('X-Log-Next')) || boardLogNext;
    if (first && !boardLogSection.open) return;   // only learnt that the log is there
    if (text) {
      const atBottom = boardLogText.scrollTop + boardLogText.clientHeight >= boardLogText.scrollHeight - 8;
      boardLogText.textContent = (boardLogText.textContent + text).slice(-BOARD_LOG_KEEP);
      if (atBottom) boardLogText.scrollTop = boardLogText.scrollHeight;
    }
    boardLogInfo.textContent = '';
  } catch (e) {
    boardLogInfo.textContent = 'log unavailable';
  } finally {
    boardLogBusy = false;
  }
}

document.getElementById('boardLogClear').addEventListener('click', () => { boardLogText.textContent = ''; });
boardLogSection.addEventListener('toggle', () => {
  if (boardLogSection.open) { boardLogNext = 0; boardLogText.textContent = ''; boardLogPoll(); }
});
setInterval(boardLogPoll, 1000);
// Not with the page's first requests: is the log kept at all?
setTimeout(() => boardLogPoll(true), 6000);

document.getElementById('boardCmdForm').addEventListener('submit', async () => {
  const input = document.getElementById('boardCmdInput');
  const info = document.getElementById('boardCmdInfo');
  const cmd = input.value.trim();
  if (!cmd) return;
  if (cmd === 'reboot' && !confirm('Reboot the ESP32-S3 device?')) return;
  info.textContent = '…';
  try {
    const res = await fetch('/syscmd', { method: 'POST', headers: { 'X-Requested-With': 'ftx1', 'Content-Type': 'text/plain' },
                                         body: cmd, signal: AbortSignal.timeout(8000) });
    const reply = (await res.text()).trim();
    info.textContent = res.ok ? '' : reply;
    if (res.ok) {
      boardLogText.textContent = (boardLogText.textContent + `> ${cmd}\n${reply}\n`).slice(-BOARD_LOG_KEEP);
      boardLogText.scrollTop = boardLogText.scrollHeight;
      input.value = '';
    }
  } catch (e) {
    info.textContent = cmd === 'reboot' ? 'Rebooting…' : 'No connection to the board';
  }
});
