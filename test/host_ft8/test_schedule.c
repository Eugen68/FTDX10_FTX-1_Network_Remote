/* SPDX-License-Identifier: GPL-3.0-only */
#include <assert.h>
#include <stdio.h>
#include <string.h>
#define CONFIG_FT8_NTP_SERVER "pool.ntp.org"
#define CONFIG_FT8_FTX1_AUDIO_LEAD_MS 20
#define CONFIG_FT8_FTDX10_AUDIO_LEAD_MS 45
#include "ft8_tx.c"

int64_t g_now_us = 1000000;
static tx_state_t state = {.reason = ""};
static unsigned keyed;
static bool complete = true;
static bool miss;
static int64_t feed_at, feed_offset, setup_delay_us;
static cat_rig_t model = CAT_RIG_FTDX10;

void cat_get_state(cat_state_t *radio) { *radio = (cat_state_t){.rig = model}; }
bool tx_acquire(uint32_t owner)
{
    if (state.phase != TX_IDLE) return false;
    state = (tx_state_t){.phase = TX_ARMED, .owner = owner, .reason = ""};
    return true;
}
bool tx_key_ft8(uint32_t owner, int64_t feed, int64_t utc_offset)
{
    assert(state.owner == owner && state.phase == TX_ARMED);
    g_now_us += setup_delay_us;
    if (miss || g_now_us >= feed) {
        tx_release(owner, TX_FT8_SLOT_MISSED);
        return false;
    }
    feed_at = feed;
    feed_offset = utc_offset;
    state.phase = TX_KEYED;
    ++keyed;
    return true;
}
void tx_release(uint32_t owner, const char *reason)
{
    if (state.owner == owner) state = (tx_state_t){.reason = reason};
}
void tx_heartbeat(uint32_t owner) { assert(owner == 1); }
tx_state_t tx_get_state(void) { return state; }
bool usb_audio_ft8_complete(void) { return complete; }

static void advance_with_heartbeats(int64_t target)
{
    while (g_now_us + 250000 < target) {
        g_now_us += 250000;
        ft8_tx_heartbeat(1);
    }
    g_now_us = target;
    ft8_tx_heartbeat(1);
}

// Move into the other parity's slot, so the armed frame is scheduled on time (no late start)
static void to_other_parity(void)
{
    const int64_t offset = clock_locked(s_job.owner, g_now_us).offset_us;
    const int64_t utc = g_now_us + offset;
    int64_t other = (utc / FT8_TX_SLOT_US) * FT8_TX_SLOT_US;
    if (((other / FT8_TX_SLOT_US) & 1) == (int64_t)s_job.odd) other += FT8_TX_SLOT_US;
    if (other + 2000000 > utc) advance_with_heartbeats(other + 2000000 - offset);
}

static int64_t kick(void)
{
    to_other_parity();
    s_job.ready = true;
    ft8_tick();
    const int64_t slot = s_job.slot;
    assert(slot > g_now_us);
    advance_with_heartbeats(slot - (model == CAT_RIG_FTX1 ? FTX1_PREPARE_LEAD_US : PREPARE_LEAD_US));
    ft8_tick();
    return slot;
}

int main(void)
{
    assert(ft8_tx_init() == ESP_OK);
    const int64_t utc_ms = 1800000000000LL;
    char timestamp[FT8_UTC_TEXT_SIZE];
    ft8_format_utc(utc_ms * 1000 + 123456, timestamp);
    assert(strcmp(timestamp, "2027-01-15T08:00:00.123Z") == 0);
    assert(*ft8_tx_arm(1, "CQ K1ABC FN42", 1500, false, -24));
    ft8_tx_browser_clock(2, utc_ms, 20);
    assert(*ft8_tx_arm(1, "CQ K1ABC FN42", 1500, false, -24));
    ft8_tx_browser_clock(1, utc_ms, 180);
    assert(*ft8_tx_arm(1, "CQ K1ABC FN42", 1500, false, -24));
    ft8_tx_browser_clock(1, utc_ms, 20);
    struct timeval ntp = {.tv_sec = 1800000001};
    ntp_synced(&ntp);
    assert(strcmp(ft8_tx_status(1).clock, "sntp") == 0);

    assert(!*ft8_tx_arm(1, "CQ K1ABC FN42", 1500, false, -24));
    // No repeat limit: the armed message goes on until Halt (here 6 frames, more than the old limit of 3).
    for (unsigned count = 0; count < 6; ++count) {
        const int64_t slot = kick();
        assert(state.phase == TX_KEYED && keyed == count + 1);
        assert(feed_at == slot + FT8_TX_AUDIO_US - 45000LL);
        assert((feed_at + feed_offset) % FT8_TX_SLOT_US == 455000);
        assert((slot + s_ntp.offset_us) % (2 * FT8_TX_SLOT_US) == 0);
        advance_with_heartbeats(s_job.end_us);
        ft8_tick();
        assert(state.phase == TX_IDLE && s_job.finishing);
        ft8_tick();
    }
    assert(s_job.owner == 1 && s_job.sent == 6 && ft8_tx_status(1).sent == 6);
    ft8_tx_halt(1, "Halted");
    assert(!s_job.owner);
    assert(!*ft8_tx_arm(1, "CQ K1ABC FN42", 1500, true, -24));
    ft8_tx_halt(2, "Wrong owner");
    assert(s_job.owner == 1);
    g_now_us += HEARTBEAT_US;
    ft8_tick();
    assert(!s_job.owner && strcmp(s_job.reason, "FT8 heartbeat lost") == 0);

    assert(!*ft8_tx_arm(1, "CQ K1ABC FN42", 1500, true, -24));
    miss = true;
    kick();
    assert(state.phase == TX_IDLE && s_job.finishing);
    ft8_tick();
    assert(s_job.sent == 0 && s_job.slot == 0);   // a missed slot is not counted
    miss = false;
    kick();
    assert(state.phase == TX_KEYED);
    complete = false;
    advance_with_heartbeats(s_job.end_us);
    ft8_tick();
    assert(!s_job.owner && strcmp(s_job.reason, "FT8 playback missed its deadline") == 0);

    assert(!*ft8_tx_arm(1, "CQ K1ABC FN42", 1500, true, -24));
    kick();
    s_ntp.offset_us += MAX_CLOCK_CHANGE_US + 1;
    ft8_tick();
    assert(!s_job.owner && strcmp(s_job.reason, "FT8 clock offset changed: re-arm for a new slot") == 0);
    s_ntp = (ft8_clock_t){0};
    ft8_tx_browser_clock(1, utc_ms, 20);
    assert(!*ft8_tx_arm(1, "CQ K1ABC FN42", 1500, false, -24));
    ft8_tx_browser_clock(1, utc_ms, 200);
    assert(ft8_tx_status(1).rtt_ms == 20);
    advance_with_heartbeats(g_now_us + BROWSER_MAX_AGE_US);
    ft8_tick();
    assert(!s_job.owner && strcmp(s_job.reason, "FT8 clock expired: check SNTP or browser RTT") == 0);
    ntp_synced(&ntp);
    model = CAT_RIG_FTX1;
    setup_delay_us = 800000;
    assert(!*ft8_tx_arm(1, "CQ K1ABC FN42", 1500, false, -24));
    const int64_t ftx1_slot = kick();
    assert(state.phase == TX_KEYED);
    assert(g_now_us == ftx1_slot - FTX1_PREPARE_LEAD_US + setup_delay_us);
    assert(feed_at == ftx1_slot + FT8_TX_AUDIO_US - 20000LL);
    assert((feed_at + feed_offset) % FT8_TX_SLOT_US == 480000);
    int gain = 0;
    int16_t pcm[8];
    for (unsigned i = 0; i < 8; ++i) s_pcm[i] = 32767;
    ft8_tx_copy(pcm, 0, 4, 2, &gain);
    assert(gain == level_gain(-24) && pcm[0] == pcm[7]);
    ft8_tx_set_level(2, -50);
    assert(atomic_load(&s_gain_q15) == gain);
    ft8_tx_set_level(1, -50);
    ft8_tx_copy(pcm, 4, 4, 2, &gain);
    assert(gain == level_gain(-50));
    assert(pcm[0] == pcm[1] && pcm[0] > pcm[2] && pcm[2] > pcm[6]);
    assert(pcm[6] >= gain - 2 && pcm[6] == pcm[7]);
    ft8_tx_halt(1, "Done");

    // The automatic QSO replaces its armed message before the frame: the transmitter stays acquired
    // (no release / receive confirmation), the new tones are rendered and scheduled again.
    model = CAT_RIG_FTDX10;
    setup_delay_us = 0;
    state = (tx_state_t){0};
    assert(!*ft8_tx_arm(1, "K1ABC YO9VA KN23", 1500, false, -24));
    to_other_parity();
    s_job.ready = true;
    ft8_tick();
    assert(s_job.slot && state.phase == TX_ARMED);
    uint8_t before[FT8_TX_SYMBOLS];
    memcpy(before, s_job.tones, sizeof(before));
    assert(!*ft8_tx_arm(1, "K1ABC YO9VA R-08", 1700, true, -30));
    assert(s_job.owner == 1 && state.phase == TX_ARMED && !s_job.ready && !s_job.slot && s_job.odd && s_job.hz == 1700);
    assert(memcmp(before, s_job.tones, sizeof(before)) != 0);
    assert(*ft8_tx_arm(2, "K1ABC YO9VA RR73", 1500, true, -24));   // another page: busy
    s_rendering = true;
    assert(*ft8_tx_arm(1, "K1ABC YO9VA RR73", 1500, true, -24));   // while rendering: busy
    s_rendering = false;
    kick();
    assert(state.phase == TX_KEYED);
    assert(*ft8_tx_arm(1, "K1ABC YO9VA RR73", 1500, true, -24));   // the frame has started: not replaced
    ft8_tx_halt(1, "Done");

    // Late start: armed 1.0 s into our own slot, the frame still goes out in it, shifted
    state = (tx_state_t){0};
    model = CAT_RIG_FTDX10;
    const int64_t utc_now = g_now_us + s_ntp.offset_us;
    const int64_t even = (utc_now / (2 * FT8_TX_SLOT_US) + 1) * 2 * FT8_TX_SLOT_US;   // a future even slot
    g_now_us = even + 1000000 - s_ntp.offset_us;
    assert(!*ft8_tx_arm(1, "K1ABC YO9VA R-08", 1500, false, -24));
    s_job.ready = true;
    ft8_tick();
    assert(state.phase == TX_KEYED && s_job.started);
    assert(s_job.late_us == 1000000 + PREPARE_LEAD_US);   // keyed now, audio 0.8 s later: 1.3 s late
    assert(s_job.slot + s_ntp.offset_us == even);
    assert(feed_at == even - s_ntp.offset_us + FT8_TX_AUDIO_US + s_job.late_us - 45000LL);
    assert(s_job.end_us == feed_at + 45000LL + FT8_TX_FRAME_US + 30000);
    ft8_tx_halt(1, "Done");
    // Armed 1.6 s in: 1.9 s late, the full frame would end at 15.07 s. It stops at the slot's end (14.85 s),
    // before its full length, as a normal end (no error).
    state = (tx_state_t){0};
    g_now_us = even + 2 * FT8_TX_SLOT_US + 1600000 - s_ntp.offset_us;
    assert(!*ft8_tx_arm(1, "K1ABC YO9VA R-08", 1500, false, -24));
    s_job.ready = true;
    ft8_tick();
    assert(state.phase == TX_KEYED && s_job.late_us == 1900000);
    assert(s_job.end_us > s_job.slot + FT8_TX_SLOT_US);
    advance_with_heartbeats(s_job.slot + FT8_TX_SLOT_US - FT8_SLOT_END_MARGIN_US - 1000);
    ft8_tick();
    assert(state.phase == TX_KEYED);
    advance_with_heartbeats(s_job.slot + FT8_TX_SLOT_US - FT8_SLOT_END_MARGIN_US);
    complete = false;   // the tail was never played
    ft8_tick();
    assert(state.phase == TX_IDLE && s_job.finishing && s_job.owner == 1);
    assert(strcmp(state.reason, "FT8 frame complete (cut at the slot end)") == 0);
    complete = true;
    ft8_tx_halt(1, "Done");
    // 3 s into the slot: too late for the frame to fit, it waits for the next slot of that parity
    state = (tx_state_t){0};
    g_now_us = even + 4 * FT8_TX_SLOT_US + 3000000 - s_ntp.offset_us;
    assert(!*ft8_tx_arm(1, "K1ABC YO9VA R-08", 1500, false, -24));
    s_job.ready = true;
    ft8_tick();
    assert(state.phase == TX_ARMED && !s_job.started && s_job.late_us == 0);
    assert(strcmp(s_job.reason, "Waiting for FT8 slot: armed too late in this one") == 0);
    assert(s_job.slot + s_ntp.offset_us == even + 6 * FT8_TX_SLOT_US);
    ft8_tx_halt(1, "Done");
    free(s_pcm);
    puts("FT8 clock selection, ownership, no repeat limit, message replacement, late start, late schedule and fail-safe stops passed");
}
