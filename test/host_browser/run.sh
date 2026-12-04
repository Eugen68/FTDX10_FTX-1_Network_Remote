#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-only
set -eu
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
node "$here/test_antenna_tuner.cjs"
node "$here/test_tx_backlog.cjs"
node "$here/test_mic_chain.cjs"
node "$here/test_ft8_log.cjs"
node "$here/test_ft8_autoseq.cjs"
node "$here/test_ft8_country.cjs"
node "$here/test_ft8_engine.cjs"
node "$here/test_ft8_list.cjs"
node "$here/test_smeter.cjs"
node "$here/test_acc_hidden.cjs"
node "$here/test_ft8_late_change.cjs"
node "$here/test_page_clock.cjs"
node "$here/test_qso_log_table.cjs"
node "$here/test_ft8_worked.cjs"
node "$here/test_qso_log_edit.cjs"
node "$here/test_settings.cjs"
node "$here/test_acc_web.cjs"
node "$here/test_freq_history.cjs"
node "$here/test_settings_network.cjs"
node "$here/test_board_log.cjs"
