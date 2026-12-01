/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once

/*
 * TUNE, antenna and tuner logic of the CAT task, without CAT I/O or locking: how a tune is judged
 * (TUNE OK / HI-SWR / did not start) and the FTX-1 antenna / tuner rules. cat.c holds the state lock
 * and calls these; the commands still go through the allow-list there.
 */
#include <stdbool.h>
#include <stdint.h>
#include "cat.h"

#define FTX1_TUNER_MAX_HZ     54000000U   // the FTX-1 tuner works on HF and 50 MHz (V/UHF has its own antenna port)
#define TUNE_START_TIMEOUT_US 6000000     // no TX (FTDX10) or tuning flag (FTX-1) by then: the tune did not start
#define TUNE_JUDGE_US         1500000     // a failed tune can last 0.4 s: the HIGH SWR flag may come just after
#define TUNE_SWR_BAD          300         // the last SWR measured on the tuning carrier above 3.0: HI-SWR

typedef struct {
    bool saw_tx;               // the radio was seen tuning (FTDX10 TX, FTX-1 tuning flag)
    bool hiswr;                // Hi-SWR: the last reading while tuning, or any reading after the end
    int64_t start_us;
    int64_t judge_until_us;    // after the end: Hi-SWR readings still count until then (0 = tuning)
} cat_tune_judge_t;

/** A tune was started at `now_us`. */
void cat_tune_begin(cat_tune_judge_t *j, int64_t now_us);
/** Forget the running tune (it ended, or the radio was lost). */
void cat_tune_reset(cat_tune_judge_t *j);
/** The radio's tuning indication (FTDX10 TX, FTX-1 RI P6 or AC P3) is `on`. */
void cat_tune_tx(cat_tune_judge_t *j, bool on, int64_t now_us);
/** A Hi-SWR flag reading (RI P2). */
void cat_tune_hiswr(cat_tune_judge_t *j, bool hi);
/** True while the radio still tunes: SWR readings then belong to the tuning carrier. */
bool cat_tune_measuring(const cat_tune_judge_t *j);
/** Every CAT loop: 0 = keep going, 1 = judged (ask cat_tune_verdict), 3 = the radio never started. */
uint8_t cat_tune_poll(const cat_tune_judge_t *j, int64_t now_us);
/** The result of a finished tune: 1 TUNE OK, 2 HI-SWR. `swr_x100` is the last SWR on the tuning carrier. */
uint8_t cat_tune_verdict(const cat_tune_judge_t *j, uint16_t swr_x100);

/** FTX-1 TUNE / TUNER ON-OFF: only while the transmitter's VFO is on HF or 50 MHz. */
bool cat_tuner_band_ok(const cat_state_t *st);
/** The FTX-1 tuner in use: 0 INT, 1 INT(FAST), 2 EXT, 3 ATAS, -1 unknown or not an FTX-1. */
int cat_ftx1_tuner_type(const cat_state_t *st);
/** The FTX-1 command that starts the tuner of type `tuner_type`, or NULL (ATAS, unknown). */
const char *cat_ftx1_tune_command(int tuner_type);
/** The FTX-1 antenna / tuner menu reads for the head (1 FIELD, 2 OPTIMA / SPA-1). */
const char *cat_ftx1_state_reads(uint8_t head);
