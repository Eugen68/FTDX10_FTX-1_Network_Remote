/* SPDX-License-Identifier: GPL-3.0-only */
// The main page as the board serves it: main/web/ assembled by tools/build_page.py (as the firmware build does).
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const root = path.join(__dirname, '..');
module.exports = execFileSync('python3', [path.join(root, 'tools/build_page.py'), path.join(root, 'main/web/index.html'), '-'],
  { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
