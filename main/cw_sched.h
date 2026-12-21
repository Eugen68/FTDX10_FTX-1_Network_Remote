/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once
// CW keyer elements from the page (docs/cw-keyer-plan.md): the TX WebSocket frame and the board's timeline.
// The page's keyer decides each element (key down at start_ms for down_ms, relative to its burst); the board plays
// them CW_DELAY later, so network jitter below that delay changes nothing in the sent CW. Pure C, host tested.
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define CW_FRAME_TYPE      5
#define CW_FRAME_HEADER    5
#define CW_ELEM_BYTES      6
#define CW_FRAME_MAX_ELEMS 64
#define CW_FRAME_MAX_BYTES (CW_FRAME_HEADER + CW_FRAME_MAX_ELEMS * CW_ELEM_BYTES)
#define CW_FLAG_FIRST      0x01   // the first frame of a burst: a new timeline
#define CW_FLAG_LAST       0x02   // the burst is complete (a macro)
#define CW_FLAG_STOP       0x04   // empty the queue and raise the line now
#define CW_FLAG_LINE_SHIFT 3      // bits 3-4: keying line, 0 Auto (the radio's PC KEYING), 1 RTS, 2 DTR
#define CW_FLAG_DELAY_SHIFT 5     // bits 5-7: d, playout delay 100 + 50 * d ms (d = 2: 200 ms)
#define CW_LINE_AUTO       0
#define CW_LINE_RTS        1
#define CW_LINE_DTR        2
#define CW_DOWN_MIN_MS     10
#define CW_DOWN_MAX_MS     400    // a dash at 10 WPM is 360 ms: no carrier held from the keyer
#define CW_QUEUE_MAX       512
#define CW_LATE_MARGIN_US  2000   // an element due sooner than this is moved later
#define CW_BURST_GAP_US    100000 // a new burst starts at least this long after the queued one ends

typedef struct {
    uint32_t start_ms;   // from the burst's first element
    uint16_t down_ms;
} cw_elem_t;

typedef struct {
    uint8_t flags;      // FIRST, LAST, STOP
    uint8_t line;       // CW_LINE_*
    uint16_t delay_ms;  // 100..450
    uint16_t burst;
    uint8_t count;
} cw_frame_t;

typedef struct {
    int64_t down_us, up_us;
} cw_slot_t;

typedef struct {
    cw_slot_t slots[CW_QUEUE_MAX];
    unsigned head, count;
    bool burst_open;
    uint16_t burst;
    int64_t base_us;        // board time of the burst's start_ms 0
    uint32_t last_end_ms;   // end of the burst's last element, burst time
    int64_t last_up_us;     // end of the last queued element, board time (0 = none yet)
    unsigned late;          // elements that came after their time
} cw_queue_t;

typedef enum {
    CW_OK = 0,
    CW_ERR_FRAME,     // malformed frame or element
    CW_ERR_BURST,     // not the first frame and no open burst with this id
    CW_ERR_FULL,      // the queue cannot take all of it
} cw_result_t;

/** Parse and check one frame: header, element lengths, ascending non-overlapping elements, STOP without elements */
cw_result_t cw_frame_parse(const uint8_t *buf, size_t len, cw_frame_t *frame, cw_elem_t *elems);
void cw_queue_init(cw_queue_t *q);
/** Empty the queue and close the burst */
void cw_queue_clear(cw_queue_t *q);
/** Queue a parsed frame at board time now_us, playing the burst delay_us after its first element arrived */
cw_result_t cw_queue_add(cw_queue_t *q, const cw_frame_t *frame, const cw_elem_t *elems, int64_t now_us,
                         int64_t delay_us);
/** The line state at now_us (true = key down); drops finished elements; *next_us = the next edge, INT64_MAX if none */
bool cw_queue_line(cw_queue_t *q, int64_t now_us, int64_t *next_us);

/* Radio keyer text (FTDX10, owner 2026-12-20): binary type 6 on the TX WebSocket, played by the radio's own keyer
 *   [0] 6, [1] flags (CW_FLAG_FIRST, CW_FLAG_STOP, CW_FLAG_RTTY), [2] memory 1-5, [3] WPM 4-60 (RTTY: 0),
 *   [4] n 0..50, [5..] text
 * CW: A-Z, 0-9, space and / ? . , = + - (what the radio's keyer memory plays).
 * RTTY (CW_FLAG_RTTY): A-Z, 0-9, space and - ? : ( ) . , ' / (Baudot, the same in CCITT and US). STOP has no text. */
#define CW_FLAG_RTTY       0x08   // type 6 only: the RTTY message memory (EM) and encoder (EN), MAIN in RTTY
/* RTTY FSK (owner 2026-12-21): with CW_FLAG_RTTY | CW_FLAG_FSK the board keys the text itself on the radio's Standard
 * COM Port, 45.45 baud: [2] is the lines, bits 0-1 the shift line (SHIFT PORT), bits 2-3 the PTT line, each
 * CW_LINE_RTS or CW_LINE_DTR, not the same one. The line is asserted for space and released for mark. */
#define CW_FLAG_FSK        0x10
#define RTTY_BIT_MS        22     // 45.45 baud
#define RTTY_STOP_MS       33     // 1.5 stop bits
#define RTTY_CHAR_MS       (6 * RTTY_BIT_MS + RTTY_STOP_MS)
#define RTTY_FSK_ELEMS_MAX 256    // elements of one 50-character piece, with its shifts, fit with room to spare
#define CW_TEXT_FRAME_TYPE 6
#define CW_TEXT_HEADER     5
#define CW_TEXT_MAX        50

typedef struct {
    uint8_t flags, memory, wpm, count;
    char text[CW_TEXT_MAX + 1];
} cw_text_frame_t;

cw_result_t cw_text_parse(const uint8_t *buf, size_t len, cw_text_frame_t *frame);
/** How long the text takes at wpm (PARIS: a dot is 1200 / wpm ms; 3 dots between letters, 7 between words) */
uint32_t cw_text_ms(const char *text, unsigned wpm);
/** RTTY FSK shift state across the pieces of a session: -1 unknown (the session's start, or after a space,
 *  which some receivers take as a return to letters), 0 letters, 1 figures */
typedef struct { int8_t figures; } rtty_fsk_state_t;
/** The text as FSK elements (each a space run: start_ms from t0_ms, down_ms its length), the LTRS / FIGS shifts
 *  added; first: the session's start, LTRS CR LF before the text. Returns the count, 0 when it does not fit in
 *  max; *end_ms is the end of the last stop bit. */
unsigned rtty_fsk_elems(const char *text, bool first, rtty_fsk_state_t *st, uint32_t t0_ms, cw_elem_t *out,
                        unsigned max, uint32_t *end_ms);
/** How long rtty_fsk_elems() keys the text for (the same shifts), in ms */
uint32_t rtty_fsk_ms(const char *text, bool first, rtty_fsk_state_t st);
/** How long the radio's RTTY encoder takes for the text: 45.45 baud, 165 ms a character, the LTRS / FIGS shifts,
 *  and the CR LF and shift characters it may add (an estimate on the long side) */
uint32_t rtty_text_ms(const char *text);
