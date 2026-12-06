/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once

/*
 * TCI (Expert Electronics "Transceiver Control Interface", protocol 2.1, docs/TCI Protocol 2.1.pdf) without I/O
 * (test/host_tci): parsing the text commands, the initialization sequence, the radio state as TCI commands and
 * what changed since the last one, the answers to a client's commands, and the RX audio stream (channel mapping,
 * rate reduction to 8 / 12 / 24 / 48 kHz, int16 / int24 / int32 / float32 samples, the 64-byte block header).
 *
 * The board is TCI transceiver 0 with two channels: channel 0 is MAIN (VFO-A), channel 1 is SUB (VFO-B), so a
 * split is VFO:0,0 (receive) and VFO:0,1 (transmit) with SPLIT_ENABLE:0,true. No IQ stream. Transmit (TRX, TUNE,
 * DRIVE, TX audio) is not served: TX_ENABLE:0,false tells the clients so (safety rule 1 in GEMINI.md).
 */

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define TCI_DEFAULT_PORT   40001
#define TCI_PROTOCOL_VER   "2.1"
#define TCI_ARGS_MAX       6
#define TCI_ARG_MAX        40       // one argument, with its NUL
#define TCI_CMD_MAX        160      // one command: longer ones are ignored
#define TCI_HEADER_BYTES   64
#define TCI_SAMPLES_MIN    100
#define TCI_SAMPLES_MAX    2048
#define TCI_DECIM_TAPS     48

typedef struct {
    char name[28];                          // lower case
    uint8_t argc;                           // empty arguments are dropped (the spec's note 1)
    char arg[TCI_ARGS_MAX][TCI_ARG_MAX];
} tci_cmd_t;

/** The next command of a text message ("vfo:0,0;modulation:0;"): its start and length without the ';'.
 *  False when no command is left. */
bool tci_next(const char *text, size_t len, size_t *pos, const char **cmd, size_t *cmd_len);
/** One command "NAME:arg1,arg2" (no ';'). False if malformed (no name, too long, too many arguments). */
bool tci_parse(const char *cmd, size_t len, tci_cmd_t *out);
/** "true" or "1" in any case (the spec's note 3) */
bool tci_arg_bool(const char *s);
/** A decimal number (optionally signed); false if it is not one */
bool tci_arg_int(const char *s, long long *out);

/** The radio as TCI shows it */
typedef struct {
    bool connected;
    char device[16];          // "FTX-1"
    uint32_t vfo_min, vfo_max;
    uint32_t vfo[2];          // channel 0 MAIN / VFO-A, channel 1 SUB / VFO-B
    char mode[2];             // Yaesu mode codes ('1'..'I'), 0 unknown
    bool split;               // transmitting on channel 1
    bool tx;                  // the radio transmits (from the web TX panel or its own PTT)
    bool tune;                // its tuner runs
    int drive;                // TX power setting in % of the radio's maximum, -1 unknown
    int volume_db;            // MAIN AF gain as -60..0 dB
    int smeter_dbm;           // MAIN S meter
} tci_state_t;

/** The TCI modulation name of a Yaesu mode code ("" if none) */
const char *tci_mode_name(char code);
/** The Yaesu mode code of a TCI modulation name (any case), 0 if the radio has none */
char tci_mode_code(const char *name);
/** The FTX-1 / FTDX10 S meter (0-255, S9 near 120, S9+60 at 255) in dBm, approximately */
int tci_smeter_dbm(unsigned raw);
/** AF gain 0-255 as -60..0 dB, and back */
int tci_volume_db(unsigned af);
unsigned tci_volume_af(int db);

typedef void (*tci_emit_fn)(void *arg, const char *cmd);

/** The initialization commands (PROTOCOL ... MODULATIONS_LIST), in the spec's order */
void tci_emit_init(const tci_state_t *st, const char *program, tci_emit_fn emit, void *arg);
/** The state commands that differ from prev (all of them when prev is NULL). The S meter is not among them. */
void tci_emit_state(const tci_state_t *prev, const tci_state_t *cur, tci_emit_fn emit, void *arg);

/** Sample types of the audio stream (Stream.format) and stream types (Stream.type) */
enum { TCI_INT16 = 0, TCI_INT24 = 1, TCI_INT32 = 2, TCI_FLOAT32 = 3 };
enum { TCI_STREAM_IQ = 0, TCI_STREAM_RX_AUDIO = 1, TCI_STREAM_TX_AUDIO = 2, TCI_STREAM_TX_CHRONO = 3,
       TCI_STREAM_LINEOUT = 4 };

/** One client's own settings (the unidirectional commands) */
typedef struct {
    uint32_t rate;            // AUDIO_SAMPLERATE: 8000, 12000, 24000, 48000 (default 48000)
    uint8_t format;           // AUDIO_STREAM_SAMPLE_TYPE (default float32)
    uint8_t channels;         // AUDIO_STREAM_CHANNELS 1..2 (default 2)
    uint16_t samples;         // AUDIO_STREAM_SAMPLES, 0 = the rate's default
    bool audio;               // AUDIO_START:0 .. AUDIO_STOP:0
    bool sensors;             // RX_SENSORS_ENABLE
    uint16_t sensors_ms;      // its interval, 30..1000 (default 200)
} tci_client_t;

void tci_client_defaults(tci_client_t *c);
/** Stream.length of this client's audio blocks: its setting or the rate's default, a multiple of its channels */
unsigned tci_client_length(const tci_client_t *c);

/** What a command asks the board to do on the radio (the caller writes it, if allowed) */
typedef enum {
    TCI_ACT_NONE, TCI_ACT_FREQ, TCI_ACT_MODE, TCI_ACT_SPLIT, TCI_ACT_VOLUME, TCI_ACT_AUDIO,
} tci_act_kind_t;

typedef struct {
    tci_act_kind_t kind;
    bool sub;                 // FREQ / MODE: channel 1 (SUB / VFO-B)
    uint32_t hz;
    char mode;                // Yaesu mode code
    bool on;                  // SPLIT, AUDIO (start / stop)
    uint8_t af;               // VOLUME as AF gain 0-255
} tci_action_t;

/**
 * A client's command: the answers go to emit (this client only), *act gets what to change on the radio. A set
 * the client may not make (read_only, transmit, a value the radio cannot take) is answered with the current
 * state, as the spec's server does. Unknown commands and wrong receiver numbers are ignored (note 5).
 */
void tci_handle(const tci_cmd_t *c, const tci_state_t *st, tci_client_t *cl, bool read_only, tci_action_t *act,
                tci_emit_fn emit, void *arg);

/** The 64-byte block header (little endian) */
void tci_audio_header(uint8_t out[TCI_HEADER_BYTES], uint32_t receiver, uint32_t rate, uint32_t format,
                      uint32_t length, uint32_t type, uint32_t channels, uint32_t count);
/** Bytes of one sample of a format */
unsigned tci_sample_bytes(unsigned format);
/** n int16 values as samples of format into dst; the bytes written */
size_t tci_put_samples(uint8_t *dst, const int16_t *src, size_t n, unsigned format);
/** frames of in_ch channels into out_ch (1 or 2): mono doubled, or the first (MAIN) channel kept. out may be in. */
void tci_map_channels(const int16_t *in, size_t frames, unsigned in_ch, unsigned out_ch, int16_t *out);

/** A windowed-sinc FIR decimator by an integer factor (1 passes through), up to 2 channels */
typedef struct {
    uint8_t factor, channels, phase;
    uint16_t pos;
    float taps[TCI_DECIM_TAPS];
    float hist[2][2 * TCI_DECIM_TAPS];
} tci_decim_t;

void tci_decim_init(tci_decim_t *d, unsigned factor, unsigned channels);
/** frames in, the output frames written to out (at most frames / factor + 1). out may not overlap in. */
size_t tci_decim_run(tci_decim_t *d, const int16_t *in, size_t frames, int16_t *out);
