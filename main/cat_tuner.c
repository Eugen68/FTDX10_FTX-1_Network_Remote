/* SPDX-License-Identifier: GPL-3.0-only */
#include "cat_tuner.h"

#include <stddef.h>

void cat_tune_begin(cat_tune_judge_t *j, int64_t now_us)
{
    *j = (cat_tune_judge_t){.start_us = now_us};
}

void cat_tune_reset(cat_tune_judge_t *j)
{
    j->saw_tx = false;
    j->judge_until_us = 0;
}

void cat_tune_tx(cat_tune_judge_t *j, bool on, int64_t now_us)
{
    if (on) {
        j->saw_tx = true;
    } else if (j->saw_tx && !j->judge_until_us) {
        // The radio stopped tuning. The SWR is high at the start of every tune on purpose, so the result is
        // the last Hi-SWR reading while tuning plus any in the next TUNE_JUDGE_US.
        j->judge_until_us = now_us + TUNE_JUDGE_US;
    }
}

void cat_tune_hiswr(cat_tune_judge_t *j, bool hi)
{
    if (j->judge_until_us) j->hiswr = j->hiswr || hi;
    else j->hiswr = hi;
}

bool cat_tune_measuring(const cat_tune_judge_t *j)
{
    return !j->judge_until_us;
}

uint8_t cat_tune_poll(const cat_tune_judge_t *j, int64_t now_us)
{
    if (j->judge_until_us && now_us >= j->judge_until_us) return 1;
    if (!j->saw_tx && now_us - j->start_us > TUNE_START_TIMEOUT_US) return 3;
    return 0;
}

uint8_t cat_tune_verdict(const cat_tune_judge_t *j, uint16_t swr_x100)
{
    // The FTX-1 does not set its Hi-SWR flag (RI P2) when the tuner gives up: the SWR meter read on the
    // tuning carrier itself decides too
    return j->hiswr || swr_x100 > TUNE_SWR_BAD ? 2 : 1;
}

bool cat_tuner_band_ok(const cat_state_t *st)
{
    // The antenna switch (HF ANT SELECT) needs no band check: V/UHF has its own antenna port
    const uint32_t hz = st->tx_vfo == CAT_TX_VFO_SUB ? st->freq_sub :
                        st->tx_vfo == CAT_TX_VFO_MAIN ? st->freq_main : 0;
    return hz >= 30000U && hz < FTX1_TUNER_MAX_HZ;
}

int cat_ftx1_tuner_type(const cat_state_t *st)
{
    if (!st || st->rig != CAT_RIG_FTX1) return -1;
    if (st->tx_power_head == 2) {
        if (st->antenna_select < 0 || st->antenna_select > 1) return -1;
        return st->tuner_type[(unsigned)st->antenna_select];
    }
    if (st->tx_power_head == 1) return st->tuner_select;
    return -1;
}

const char *cat_ftx1_tune_command(int tuner_type)
{
    // AC103 starts the tuner of the selected antenna, INT, INT(FAST) or EXT: the radio picks it from the
    // antenna's menu. AC003 (the manual's "internal tuner") is refused with "?;" on the radio (tested on
    // an FTX-1 optima; Hamlib's FTX-1 backend uses AC103 the same way).
    if (tuner_type >= 0 && tuner_type <= 2) return "AC103;";
    return NULL;  // ATAS and unknown tuner types are not supported
}

const char *cat_ftx1_state_reads(uint8_t head)
{
    if (head == 2) return "EX030704;EX030701;EX030702;EX030703;AC;";
    if (head == 1) return "EX030104;AC;";
    return "AC;";
}
