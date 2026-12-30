/* SPDX-License-Identifier: GPL-3.0-only */
// Host test of the TCI protocol module (main/tci_proto.c): commands, init and state, client commands, audio.
#include <assert.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "tci_proto.h"

typedef struct {
    char text[4096];
    int count;
} sink_t;

static void emit(void *arg, const char *cmd)
{
    sink_t *s = arg;
    strcat(s->text, cmd);
    s->count++;
}

static void test_parse(void)
{
    const char *msg = "VFO:0,0,7100000; modulation:0 ;;\r\nREADY;audio_start:0";
    size_t pos = 0, len;
    const char *cmd;
    tci_cmd_t c;
    assert(tci_next(msg, strlen(msg), &pos, &cmd, &len) && tci_parse(cmd, len, &c));
    assert(!strcmp(c.name, "vfo") && c.argc == 3 && !strcmp(c.arg[2], "7100000"));
    assert(tci_next(msg, strlen(msg), &pos, &cmd, &len) && tci_parse(cmd, len, &c));
    assert(!strcmp(c.name, "modulation") && c.argc == 1 && !strcmp(c.arg[0], "0"));
    assert(tci_next(msg, strlen(msg), &pos, &cmd, &len) && tci_parse(cmd, len, &c));
    assert(!strcmp(c.name, "ready") && c.argc == 0);
    assert(tci_next(msg, strlen(msg), &pos, &cmd, &len) && tci_parse(cmd, len, &c));
    assert(!strcmp(c.name, "audio_start") && c.argc == 1);
    assert(!tci_next(msg, strlen(msg), &pos, &cmd, &len));

    // Empty arguments are dropped (note 1): VFO:0,,7100000 is a read of channel 7100000
    assert(tci_parse("VFO:0,,7100000", 14, &c) && c.argc == 2 && !strcmp(c.arg[1], "7100000"));
    assert(!tci_parse(":0", 2, &c));
    assert(!tci_parse("bad name:0", 10, &c));
    assert(!tci_parse("x:1,2,3,4,5,6,7", 15, &c));
    assert(tci_arg_bool("TRUE") && tci_arg_bool("1") && !tci_arg_bool("yes"));
    long long v;
    assert(tci_arg_int("-350", &v) && v == -350 && !tci_arg_int("12a", &v) && !tci_arg_int("", &v));
}

static tci_state_t radio(void)
{
    tci_state_t st = {.connected = true, .device = "FTX-1", .vfo_min = 30000, .vfo_max = 470000000,
                      .vfo = {14074000, 14080000}, .mode = {'C', '2'}, .drive = 50, .volume_db = -20,
                      .smeter_dbm = -73};
    return st;
}

static void test_state(void)
{
    tci_state_t st = radio();
    sink_t s = {0};
    tci_emit_init(&st, "YaesuRemoteBridge", emit, &s);
    assert(!strcmp(s.text, "protocol:YaesuRemoteBridge,2.1;device:FTX-1;receive_only:false;trx_count:1;"
                           "channels_count:2;vfo_limits:30000,470000000;if_limits:-48000,48000;"
                           "modulations_list:am,lsb,usb,cw,nfm,digl,digu,rtty;"));
    memset(&s, 0, sizeof(s));
    tci_emit_state(NULL, &st, emit, &s);
    assert(strstr(s.text, "dds:0,14074000;if:0,0,0;vfo:0,0,14074000;if:0,1,6000;vfo:0,1,14080000;"
                          "modulation:0,digu;"));
    assert(strstr(s.text, "tx_enable:0,false;") && strstr(s.text, "split_enable:0,false;"));
    assert(strstr(s.text, "trx:0,false;") && strstr(s.text, "drive:0,50;") && strstr(s.text, "volume:-20;"));
    assert(strstr(s.text, "tx_frequency:14074000;"));

    // Only what changed
    tci_state_t next = st;
    next.vfo[1] = 14081000;
    next.split = true;
    memset(&s, 0, sizeof(s));
    tci_emit_state(&st, &next, emit, &s);
    assert(!strcmp(s.text, "if:0,1,7000;vfo:0,1,14081000;split_enable:0,true;rx_channel_enable:0,1,true;"
                           "tx_frequency:14081000;"));
    memset(&s, 0, sizeof(s));
    tci_emit_state(&next, &next, emit, &s);
    assert(s.count == 0);
    next.tx = true;
    next.mode[0] = '1';
    memset(&s, 0, sizeof(s));
    tci_emit_state(&st, &next, emit, &s);
    assert(strstr(s.text, "modulation:0,lsb;") && strstr(s.text, "trx:0,true;"));

    assert(!strcmp(tci_mode_name('8'), "DIGL") && !strcmp(tci_mode_name('7'), "CW") && !tci_mode_name('Z')[0]);
    assert(tci_mode_code("digu") == 'C' && tci_mode_code("NFM") == '4' && tci_mode_code("WFM") == 0);
    assert(tci_smeter_dbm(0) == -121 && tci_smeter_dbm(120) == -73 && tci_smeter_dbm(255) == -13);
    assert(tci_volume_db(0) == -60 && tci_volume_db(255) == 0 && tci_volume_af(-60) == 0 && tci_volume_af(0) == 255);
    assert(tci_volume_db(tci_volume_af(-20)) == -20);
}

static void handle(const char *text, tci_state_t *st, tci_client_t *cl, bool ro, tci_action_t *act, sink_t *s)
{
    tci_cmd_t c;
    memset(s, 0, sizeof(*s));
    assert(tci_parse(text, strlen(text), &c));
    tci_handle(&c, st, cl, ro, act, emit, s);
}

static void test_handle(void)
{
    tci_state_t st = radio();
    tci_client_t cl;
    tci_client_defaults(&cl);
    tci_action_t a;
    sink_t s;

    handle("vfo:0,0,7074000", &st, &cl, false, &a, &s);
    assert(a.kind == TCI_ACT_FREQ && !a.sub && a.hz == 7074000 && !strcmp(s.text, "vfo:0,0,7074000;"));
    handle("vfo:0,1,7080000", &st, &cl, false, &a, &s);
    assert(a.kind == TCI_ACT_FREQ && a.sub && a.hz == 7080000);
    handle("vfo:0,1", &st, &cl, false, &a, &s);
    assert(a.kind == TCI_ACT_NONE && !strcmp(s.text, "vfo:0,1,14080000;"));
    // Read-only: the current value answers a set
    handle("vfo:0,0,7074000", &st, &cl, true, &a, &s);
    assert(a.kind == TCI_ACT_NONE && !strcmp(s.text, "vfo:0,0,14074000;"));
    // Out of the radio's range, another receiver, a channel that does not exist: no write
    handle("vfo:0,0,1000", &st, &cl, false, &a, &s);
    assert(a.kind == TCI_ACT_NONE && !strcmp(s.text, "vfo:0,0,14074000;"));
    handle("vfo:1,0,7074000", &st, &cl, false, &a, &s);
    assert(a.kind == TCI_ACT_NONE && s.count == 0);
    handle("vfo:0,2,7074000", &st, &cl, false, &a, &s);
    assert(a.kind == TCI_ACT_NONE && s.count == 0);
    handle("dds:0,3573000", &st, &cl, false, &a, &s);
    assert(a.kind == TCI_ACT_FREQ && !a.sub && a.hz == 3573000);
    handle("if:0,1,-1000", &st, &cl, false, &a, &s);
    assert(a.kind == TCI_ACT_FREQ && a.sub && a.hz == 14073000);
    handle("if:0,0", &st, &cl, false, &a, &s);
    assert(!strcmp(s.text, "if:0,0,0;"));

    handle("MODULATION:0,DIGU", &st, &cl, false, &a, &s);
    assert(a.kind == TCI_ACT_MODE && a.mode == 'C' && !strcmp(s.text, "modulation:0,DIGU;"));
    handle("modulation:0,WFM", &st, &cl, false, &a, &s);
    assert(a.kind == TCI_ACT_NONE && !strcmp(s.text, "modulation:0,digu;"));
    handle("split_enable:0,true", &st, &cl, false, &a, &s);
    assert(a.kind == TCI_ACT_SPLIT && a.on);
    handle("volume:-12", &st, &cl, false, &a, &s);
    assert(a.kind == TCI_ACT_VOLUME && a.af == tci_volume_af(-12));

    // Transmit off (tx_allowed false, the default): TRX / TUNE / DRIVE sets answer the current state, nothing to do
    handle("trx:0,true,tci", &st, &cl, false, &a, &s);
    assert(a.kind == TCI_ACT_NONE && !strcmp(s.text, "trx:0,false;"));
    handle("tune:0,true", &st, &cl, false, &a, &s);
    assert(a.kind == TCI_ACT_NONE && !strcmp(s.text, "tune:0,false;"));
    handle("drive:0,100", &st, &cl, false, &a, &s);
    assert(a.kind == TCI_ACT_NONE && !strcmp(s.text, "drive:0,50;"));
    handle("tx_enable:0,true", &st, &cl, false, &a, &s);
    assert(!strcmp(s.text, "tx_enable:0,false;"));
    handle("rx_smeter:0,0", &st, &cl, false, &a, &s);
    assert(!strcmp(s.text, "rx_smeter:0,0,-73;"));

    // TCI transmit on: the caller keys and answers TRX / TUNE; DRIVE is echoed; never when read-only
    st.tx_allowed = true;
    handle("trx:0,true,TCI", &st, &cl, false, &a, &s);
    assert(a.kind == TCI_ACT_TRX && a.on && a.tci_audio && s.count == 0);
    handle("trx:0,true", &st, &cl, false, &a, &s);
    assert(a.kind == TCI_ACT_TRX && a.on && !a.tci_audio);
    handle("trx:0,false", &st, &cl, false, &a, &s);
    assert(a.kind == TCI_ACT_TRX && !a.on);
    handle("trx:0", &st, &cl, false, &a, &s);
    assert(a.kind == TCI_ACT_NONE && !strcmp(s.text, "trx:0,false;"));
    handle("trx:1,true", &st, &cl, false, &a, &s);
    assert(a.kind == TCI_ACT_NONE && s.count == 0);
    handle("trx:0,true,tci", &st, &cl, true, &a, &s);
    assert(a.kind == TCI_ACT_NONE && !strcmp(s.text, "trx:0,false;"));
    handle("tune:0,true", &st, &cl, false, &a, &s);
    assert(a.kind == TCI_ACT_TUNE && a.on && !a.tci_audio);
    handle("drive:0,30", &st, &cl, false, &a, &s);
    assert(a.kind == TCI_ACT_DRIVE && a.percent == 30 && !strcmp(s.text, "drive:0,30;"));
    handle("drive:0,101", &st, &cl, false, &a, &s);
    assert(a.kind == TCI_ACT_NONE && !strcmp(s.text, "drive:0,50;"));
    handle("tune_drive:0,20", &st, &cl, false, &a, &s);
    assert(a.kind == TCI_ACT_NONE && !strcmp(s.text, "tune_drive:0,50;"));
    handle("tx_enable:0", &st, &cl, false, &a, &s);
    assert(!strcmp(s.text, "tx_enable:0,true;"));
    handle("tx_stream_audio_buffering:1000", &st, &cl, false, &a, &s);
    assert(cl.tx_buffer_ms == 500 && !strcmp(s.text, "tx_stream_audio_buffering:500;"));
    st.tx_allowed = false;

    // Per client audio settings
    assert(tci_client_length(&cl) == 2048);
    handle("audio_samplerate:12000", &st, &cl, false, &a, &s);
    assert(cl.rate == 12000 && !strcmp(s.text, "audio_samplerate:12000;") && tci_client_length(&cl) == 512);
    handle("audio_samplerate:44100", &st, &cl, false, &a, &s);
    assert(cl.rate == 12000 && !strcmp(s.text, "audio_samplerate:12000;"));
    handle("audio_stream_sample_type:INT16", &st, &cl, false, &a, &s);
    assert(cl.format == TCI_INT16 && !strcmp(s.text, "audio_stream_sample_type:int16;"));
    handle("audio_stream_sample_type:mp3", &st, &cl, false, &a, &s);
    assert(cl.format == TCI_INT16);
    handle("audio_stream_channels:5", &st, &cl, false, &a, &s);
    assert(cl.channels == 2);
    handle("audio_stream_samples:50", &st, &cl, false, &a, &s);
    assert(cl.samples == 100 && !strcmp(s.text, "audio_stream_samples:100;"));
    handle("audio_stream_channels:1", &st, &cl, false, &a, &s);
    handle("audio_stream_samples:333", &st, &cl, false, &a, &s);
    assert(tci_client_length(&cl) == 333);
    handle("audio_start:0", &st, &cl, false, &a, &s);
    assert(a.kind == TCI_ACT_AUDIO && a.on && cl.audio && !strcmp(s.text, "audio_start:0;"));
    handle("audio_stop:0", &st, &cl, false, &a, &s);
    assert(a.kind == TCI_ACT_AUDIO && !a.on && !cl.audio && !strcmp(s.text, "audio_stop:0;"));
    handle("rx_sensors_enable:true,5", &st, &cl, false, &a, &s);
    assert(cl.sensors && cl.sensors_ms == 30);
    handle("iq_start:0", &st, &cl, false, &a, &s);
    assert(a.kind == TCI_ACT_NONE && s.count == 0);
}

static void test_audio(void)
{
    uint8_t h[TCI_HEADER_BYTES];
    tci_audio_header(h, 0, 12000, TCI_FLOAT32, 512, TCI_STREAM_RX_AUDIO, 2, 7);
    assert(h[4] == 0xe0 && h[5] == 0x2e && h[8] == 3 && h[20] == 0x00 && h[21] == 0x02 && h[24] == 1 && h[28] == 2);
    assert(h[32] == 7 && h[12] == 0 && h[16] == 0 && h[63] == 0);

    const int16_t in[3] = {16384, -32768, 1};
    uint8_t out[16];
    assert(tci_put_samples(out, in, 3, TCI_INT16) == 6 && out[0] == 0x00 && out[1] == 0x40 && out[3] == 0x80);
    assert(tci_put_samples(out, in, 2, TCI_INT24) == 6 && out[0] == 0 && out[1] == 0 && out[2] == 0x40 && out[5] == 0x80);
    assert(tci_put_samples(out, in, 1, TCI_INT32) == 4 && out[3] == 0x40 && out[2] == 0);
    assert(tci_put_samples(out, in, 2, TCI_FLOAT32) == 8);
    float f;
    memcpy(&f, out, 4);
    assert(f == 0.5f);
    memcpy(&f, out + 4, 4);
    assert(f == -1.0f);

    int16_t st[6] = {1, 2, 3, 4, 5, 6}, mono[6] = {7, 8, 9};
    int16_t o[6];
    tci_map_channels(st, 3, 2, 1, o);
    assert(o[0] == 1 && o[1] == 3 && o[2] == 5);
    tci_map_channels(mono, 3, 1, 2, mono);
    assert(mono[0] == 7 && mono[1] == 7 && mono[4] == 9 && mono[5] == 9);
    tci_map_channels(st, 3, 2, 2, o);
    assert(o[4] == 5 && o[5] == 6);

    // Decimation by 4 (48 -> 12 kHz): a 1 kHz tone passes, a 10 kHz one is removed; DC keeps its level
    static int16_t sig[4800], res[1300];
    tci_decim_t d;
    for (int k = 0; k < 2; ++k) {
        const double hz = k ? 10000 : 1000;
        for (int i = 0; i < 4800; ++i) sig[i] = (int16_t)lrint(10000 * sin(2 * M_PI * hz * i / 48000));
        tci_decim_init(&d, 4, 1);
        const size_t n = tci_decim_run(&d, sig, 4800, res);
        assert(n == 1200);
        int peak = 0;
        for (size_t i = 100; i < n; ++i) peak = abs(res[i]) > peak ? abs(res[i]) : peak;
        if (k == 0) assert(peak > 9500 && peak < 10500);
        else assert(peak < 300);
    }
    for (int i = 0; i < 480; ++i) sig[i] = 1000;
    tci_decim_init(&d, 6, 1);
    size_t n = tci_decim_run(&d, sig, 480, res);
    assert(n == 80 && abs(res[79] - 1000) <= 2);
    // Stereo stays interleaved; factor 1 copies
    for (int i = 0; i < 960; ++i) sig[i] = i % 2 ? -2000 : 2000;
    tci_decim_init(&d, 2, 2);
    n = tci_decim_run(&d, sig, 480, res);
    assert(n == 240 && abs(res[2 * 239] - 2000) <= 2 && abs(res[2 * 239 + 1] + 2000) <= 2);
    tci_decim_init(&d, 1, 2);
    assert(tci_decim_run(&d, sig, 10, res) == 10 && res[19] == -2000);
}

static void test_tx_enable_push(void)
{
    const tci_state_t a = radio();
    tci_state_t b = a;
    b.tx_allowed = true;
    sink_t s;
    memset(&s, 0, sizeof(s));
    tci_emit_state(&a, &b, emit, &s);
    assert(!strcmp(s.text, "tx_enable:0,true;"));
    memset(&s, 0, sizeof(s));
    tci_emit_state(NULL, &b, emit, &s);
    assert(strstr(s.text, "tx_enable:0,true;"));
}

static int16_t tx_out[8 * TCI_TX_FRAME];
static int tx_frames;
static void tx_sink(void *arg, const int16_t f[TCI_TX_FRAME])
{
    (void)arg;
    if (tx_frames < 8) memcpy(tx_out + tx_frames * TCI_TX_FRAME, f, sizeof(int16_t) * TCI_TX_FRAME);
    ++tx_frames;
}

/** A TX audio block of a 1 kHz tone at amplitude amp (and its negative on a second channel) */
static size_t tx_block(uint8_t *b, uint32_t rate, unsigned format, unsigned ch, unsigned frames, unsigned *phase,
                       int amp)
{
    int16_t v[2 * 2048];
    for (unsigned i = 0; i < frames; ++i, ++*phase) {
        const int16_t x = (int16_t)lrint(amp * sin(2 * M_PI * 1000.0 * *phase / rate));
        v[i * ch] = x;
        if (ch == 2) v[i * ch + 1] = (int16_t)-x;
    }
    tci_audio_header(b, 0, rate, format, frames * ch, TCI_STREAM_TX_AUDIO, ch, 0);
    return TCI_HEADER_BYTES + tci_put_samples(b + TCI_HEADER_BYTES, v, frames * ch, format);
}

static void test_tx_audio(void)
{
    static uint8_t b[TCI_HEADER_BYTES + 2 * 2048 * 4];
    static tci_txconv_t c;
    const uint32_t rates[] = {48000, 24000, 12000, 8000};
    for (unsigned r = 0; r < 4; ++r) {
        for (unsigned format = 0; format < 4; ++format) {
            for (unsigned ch = 1; ch <= 2; ++ch) {
                tci_txconv_reset(&c);
                tx_frames = 0;
                unsigned phase = 0;
                // 200 ms in blocks of 20 ms: 10 frames of 20 ms at 16 kHz (the filter delay may hold back one)
                for (int k = 0; k < 10; ++k) {
                    const size_t len = tx_block(b, rates[r], format, ch, rates[r] / 50, &phase, 16000);
                    assert(tci_txconv_block(&c, b, len, tx_sink, NULL) == (int)(rates[r] / 50));
                }
                assert(tx_frames >= 9 && tx_frames <= 10);
                // The first channel, a 1 kHz tone at about the same level, after the filter's start
                int peak = 0, cross = 0;
                for (int i = 2 * TCI_TX_FRAME; i < 8 * TCI_TX_FRAME; ++i) {
                    peak = abs(tx_out[i]) > peak ? abs(tx_out[i]) : peak;
                    cross += (tx_out[i - 1] < 0) != (tx_out[i] < 0);
                }
                assert(peak > 15000 && peak < 16800);
                assert(cross >= 236 && cross <= 244);   // 1 kHz over 120 ms at 16 kHz: 240 zero crossings
            }
        }
    }
    // Other stream types are not TX audio; bad blocks are refused
    unsigned phase = 0;
    size_t len = tx_block(b, 48000, TCI_INT16, 1, 960, &phase, 1000);
    b[24] = TCI_STREAM_RX_AUDIO;
    assert(tci_txconv_block(&c, b, len, tx_sink, NULL) == 0);
    b[24] = TCI_STREAM_TX_AUDIO;
    assert(tci_txconv_block(&c, b, 63, tx_sink, NULL) == -1);
    assert(tci_txconv_block(&c, b, len - 1, tx_sink, NULL) == -1);   // not whole samples
    b[4] = 0x44; b[5] = 0xAC; b[6] = 0; b[7] = 0;                       // 44100 Hz
    assert(tci_txconv_block(&c, b, len, tx_sink, NULL) == -1);
    // A float NaN or one beyond full scale is clipped, not wrapped
    tci_txconv_reset(&c);
    tx_frames = 0;
    tci_audio_header(b, 0, 16000 * 0 + 8000, TCI_FLOAT32, 160, TCI_STREAM_TX_AUDIO, 1, 0);
    for (int i = 0; i < 160; ++i) {
        const float f = i % 3 == 0 ? NAN : i % 3 == 1 ? 4.0f : -4.0f;
        memcpy(b + TCI_HEADER_BYTES + 4 * i, &f, 4);
    }
    assert(tci_txconv_block(&c, b, TCI_HEADER_BYTES + 640, tx_sink, NULL) == 160);
    assert(tx_frames == 1);
    for (int i = 0; i < TCI_TX_FRAME; ++i) assert(tx_out[i] >= -32768 && tx_out[i] <= 32767);
}

/** JTDX / WSJT-X Improved (TCITransceiver.cpp), as they talk to an SDR: replayed here command by command */
static void test_jtdx(void)
{
    tci_state_t st = radio();
    st.tx_allowed = true;
    tci_client_t cl;
    tci_client_defaults(&cl);
    tci_action_t a;
    sink_t s;
    // They never set the audio format: the defaults must be what they assume (48 kHz, float32, stereo)
    assert(cl.rate == 48000 && cl.format == TCI_FLOAT32 && cl.channels == 2);
    // do_start: audio_start:<rx>; then it waits 500 ms for audio_start:<rx>; back, else "TCI Audio could not be
    // switched on"
    handle("audio_start:0", &st, &cl, false, &a, &s);
    assert(a.kind == TCI_ACT_AUDIO && a.on && !strcmp(s.text, "audio_start:0;"));
    handle("smeter:0,0", &st, &cl, false, &a, &s);
    handle("drive:50", &st, &cl, false, &a, &s);
    assert(a.kind == TCI_ACT_DRIVE && a.percent == 50 && !strcmp(s.text, "drive:50;"));
    // do_frequency: VFO:0,0,<hz>; then MODULATION:0,<lower-case name>; each waits for its own value back, the mode
    // compared case-sensitively ("TCI failed set rxfreq" / "TCI failed set mode" otherwise)
    handle("vfo:0,0,7074000", &st, &cl, false, &a, &s);
    assert(a.kind == TCI_ACT_FREQ && a.hz == 7074000 && !strcmp(s.text, "vfo:0,0,7074000;"));
    handle("modulation:0,digu", &st, &cl, false, &a, &s);
    assert(a.kind == TCI_ACT_MODE && a.mode == 'C' && !strcmp(s.text, "modulation:0,digu;"));
    handle("modulation:0,usb", &st, &cl, false, &a, &s);
    assert(a.kind == TCI_ACT_MODE && a.mode == '2' && !strcmp(s.text, "modulation:0,usb;"));
    // The state they read back (a push) is in lower case too
    tci_state_t prev = st;
    st.mode[0] = '8';
    memset(&s, 0, sizeof(s));
    tci_emit_state(&prev, &st, emit, &s);
    assert(!strcmp(s.text, "modulation:0,digl;"));
    // do_ptt: TRX:0,true; without ",tci" (they are not ExpertSDR3); with their TCI audio running, it is TCI audio
    handle("trx:0,true", &st, &cl, false, &a, &s);
    assert(a.kind == TCI_ACT_TRX && a.on && a.tci_audio);
    handle("trx:0,true,tci", &st, &cl, false, &a, &s);
    assert(a.kind == TCI_ACT_TRX && a.on && a.tci_audio);
    // Its TX block answers a TX_CHRONO: receiver, rate, format, length copied, type 2; the channels field is left
    // unset and the message is twice the length (length * 2 floats), the second half not written
    static uint8_t b[TCI_HEADER_BYTES + 2 * 2048 * 4];
    static tci_txconv_t c;
    tci_txconv_reset(&c);
    tx_frames = 0;
    unsigned phase = 0;
    for (int k = 0; k < 10; ++k) {
        const size_t len = tx_block(b, 48000, TCI_FLOAT32, 2, 960, &phase, 16000);
        memset(b + 28, 0, 4);   // channels unset
        for (size_t i = len; i < len + 1920 * 4; i += 4) {
            const float junk = 1e9f;
            memcpy(b + i, &junk, 4);
        }
        assert(tci_txconv_block(&c, b, len + 1920 * 4, tx_sink, NULL) == 960);
    }
    assert(tx_frames >= 9 && tx_frames <= 10);
    int peak = 0;
    for (int i = 2 * TCI_TX_FRAME; i < 8 * TCI_TX_FRAME; ++i) peak = abs(tx_out[i]) > peak ? abs(tx_out[i]) : peak;
    assert(peak > 15000 && peak < 16800);   // the tone, not the junk past the length
    // A length beyond the message is refused
    const size_t len = tx_block(b, 48000, TCI_FLOAT32, 2, 960, &phase, 16000);
    assert(tci_txconv_block(&c, b, len - 8, tx_sink, NULL) == -1);
    handle("trx:0,false", &st, &cl, false, &a, &s);
    assert(a.kind == TCI_ACT_TRX && !a.on);
    handle("audio_stop:0", &st, &cl, false, &a, &s);
    assert(!strcmp(s.text, "audio_stop:0;"));
    // Without TCI audio, TRX:0,true; is PTT (the radio's own audio input)
    handle("trx:0,true", &st, &cl, false, &a, &s);
    assert(a.kind == TCI_ACT_TRX && a.on && !a.tci_audio);
}

int main(void)
{
    test_parse();
    test_state();
    test_handle();
    test_audio();
    test_jtdx();
    test_tx_audio();
    test_tx_enable_push();
    printf("host_tci: OK\n");
    return 0;
}
