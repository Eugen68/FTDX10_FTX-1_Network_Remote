/* SPDX-License-Identifier: GPL-3.0-only */
#include "tci_proto.h"

#include <ctype.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>

#ifndef M_PI
#define M_PI 3.14159265358979323846
#endif

// ---- Commands ----------------------------------------------------------------------------------------------

bool tci_next(const char *text, size_t len, size_t *pos, const char **cmd, size_t *cmd_len)
{
    size_t i = *pos;
    while (i < len) {
        while (i < len && (text[i] == ' ' || text[i] == '\r' || text[i] == '\n' || text[i] == '\t' || text[i] == ';')) {
            ++i;
        }
        if (i >= len) break;
        const size_t start = i;
        while (i < len && text[i] != ';') ++i;
        size_t end = i;
        while (end > start && (text[end - 1] == ' ' || text[end - 1] == '\r' || text[end - 1] == '\n')) --end;
        if (i < len) ++i;   // the ';'
        if (end > start) {
            *pos = i;
            *cmd = text + start;
            *cmd_len = end - start;
            return true;
        }
    }
    *pos = len;
    return false;
}

bool tci_parse(const char *cmd, size_t len, tci_cmd_t *out)
{
    memset(out, 0, sizeof(*out));
    if (len == 0 || len >= TCI_CMD_MAX) return false;
    size_t i = 0, n = 0;
    while (i < len && cmd[i] != ':') {
        const unsigned char c = (unsigned char)cmd[i++];
        if (!isalnum(c) && c != '_') return false;
        if (n + 1 >= sizeof(out->name)) return false;
        out->name[n++] = (char)tolower(c);
    }
    if (n == 0) return false;
    if (i >= len) return true;   // no arguments
    ++i;                          // ':'
    while (i <= len) {
        size_t start = i;
        while (i < len && cmd[i] != ',') ++i;
        size_t end = i;
        while (start < end && cmd[start] == ' ') ++start;
        while (end > start && cmd[end - 1] == ' ') --end;
        if (end > start) {
            if (out->argc >= TCI_ARGS_MAX || end - start >= TCI_ARG_MAX) return false;
            for (size_t k = start; k < end; ++k) {
                if ((unsigned char)cmd[k] < 0x20 || (unsigned char)cmd[k] > 0x7e) return false;
            }
            memcpy(out->arg[out->argc], cmd + start, end - start);
            out->arg[out->argc][end - start] = '\0';
            out->argc++;
        }
        ++i;   // past the ',' (or the end)
    }
    return true;
}

bool tci_arg_bool(const char *s)
{
    return !strcasecmp(s, "true") || !strcmp(s, "1");
}

bool tci_arg_int(const char *s, long long *out)
{
    if (!*s) return false;
    char *end;
    const long long v = strtoll(s, &end, 10);
    if (*end) return false;
    *out = v;
    return true;
}

// ---- Modes and levels --------------------------------------------------------------------------------------

const char *tci_mode_name(char code)
{
    switch (code) {
    case '1': return "LSB";
    case '2': return "USB";
    case '3': case '7': return "CW";
    case '4': case 'B': case 'A': case 'F': case 'H': case 'I': return "NFM";
    case '5': case 'D': return "AM";
    case '6': case '9': return "RTTY";
    case '8': return "DIGL";
    case 'C': case 'E': return "DIGU";
    default: return "";
    }
}

char tci_mode_code(const char *name)
{
    static const struct { const char *name; char code; } map[] = {
        {"LSB", '1'}, {"USB", '2'}, {"CW", '3'}, {"NFM", '4'}, {"FM", '4'}, {"AM", '5'}, {"SAM", '5'},
        {"DIGL", '8'}, {"DIGU", 'C'}, {"RTTY", '6'},
    };
    for (size_t i = 0; i < sizeof(map) / sizeof(map[0]); ++i) {
        if (!strcasecmp(name, map[i].name)) return map[i].code;
    }
    return 0;
}

int tci_smeter_dbm(unsigned raw)
{
    if (raw > 255) raw = 255;
    // S1 (-121 dBm) .. S9 (-73 dBm) over 0..120, then 60 dB over 120..255
    if (raw <= 120) return -121 + (int)((raw * 48 + 60) / 120);
    return -73 + (int)(((raw - 120) * 60 + 67) / 135);
}

int tci_volume_db(unsigned af)
{
    if (af > 255) af = 255;
    return -60 + (int)((af * 60 + 127) / 255);
}

unsigned tci_volume_af(int db)
{
    if (db < -60) db = -60;
    if (db > 0) db = 0;
    return (unsigned)(((db + 60) * 255 + 30) / 60);
}

// ---- Init and state ------------------------------------------------------------------------------------------

#define EMIT(...) do { char line_[96]; snprintf(line_, sizeof(line_), __VA_ARGS__); emit(arg, line_); } while (0)

static const char *tf(bool b)
{
    return b ? "true" : "false";
}

void tci_emit_init(const tci_state_t *st, const char *program, tci_emit_fn emit, void *arg)
{
    EMIT("protocol:%s,%s;", program, TCI_PROTOCOL_VER);
    EMIT("device:%s;", st->device[0] ? st->device : "Yaesu");
    EMIT("receive_only:false;");
    EMIT("trx_count:1;");
    EMIT("channels_count:2;");
    EMIT("vfo_limits:%lu,%lu;", (unsigned long)st->vfo_min, (unsigned long)st->vfo_max);
    EMIT("if_limits:-48000,48000;");
    EMIT("modulations_list:am,lsb,usb,cw,nfm,digl,digu,rtty;");
}

/** A mode name as sent: lower case (as ExpertSDR 1.x / 2.x; JTDX and WSJT-X Improved compare it case-sensitively
 *  with the lower-case name they set), or upper case for a client that set it in upper case */
static void emit_mode(char code, bool upper, tci_emit_fn emit, void *arg)
{
    char name[8] = {0};
    const char *m = tci_mode_name(code);
    if (!m[0]) return;
    for (size_t i = 0; m[i] && i < sizeof(name) - 1; ++i) name[i] = upper ? m[i] : (char)tolower((unsigned char)m[i]);
    EMIT("modulation:0,%s;", name);
}

void tci_emit_state(const tci_state_t *p, const tci_state_t *c, tci_emit_fn emit, void *arg)
{
    const bool all = p == NULL;
    if (all || p->vfo[0] != c->vfo[0]) {
        EMIT("dds:0,%lu;", (unsigned long)c->vfo[0]);
        EMIT("if:0,0,0;");
        EMIT("vfo:0,0,%lu;", (unsigned long)c->vfo[0]);
    }
    if (all || p->vfo[0] != c->vfo[0] || p->vfo[1] != c->vfo[1]) {
        EMIT("if:0,1,%ld;", (long)((long long)c->vfo[1] - (long long)c->vfo[0]));
    }
    if (all || p->vfo[1] != c->vfo[1]) EMIT("vfo:0,1,%lu;", (unsigned long)c->vfo[1]);
    if (all || p->mode[0] != c->mode[0]) emit_mode(c->mode[0], false, emit, arg);
    if (all) {
        EMIT("rx_enable:0,true;");
        EMIT("rit_enable:0,false;");
        EMIT("xit_enable:0,false;");
        EMIT("rit_offset:0,0;");
        EMIT("xit_offset:0,0;");
        EMIT("mute:false;");
        EMIT("rx_mute:0,false;");
    }
    if (all || p->tx_allowed != c->tx_allowed) EMIT("tx_enable:0,%s;", tf(c->tx_allowed));
    if (all || p->split != c->split) {
        EMIT("split_enable:0,%s;", tf(c->split));
        EMIT("rx_channel_enable:0,1,%s;", tf(c->split));
    }
    if (all || p->tx != c->tx) EMIT("trx:0,%s;", tf(c->tx));
    if (all || p->tune != c->tune) EMIT("tune:0,%s;", tf(c->tune));
    if ((all || p->drive != c->drive) && c->drive >= 0) EMIT("drive:0,%d;", c->drive);
    if (all || p->volume_db != c->volume_db) EMIT("volume:%d;", c->volume_db);
    if (all || (c->split ? p->vfo[1] != c->vfo[1] : p->vfo[0] != c->vfo[0]) || p->split != c->split) {
        EMIT("tx_frequency:%lu;", (unsigned long)c->vfo[c->split ? 1 : 0]);
    }
}

// ---- Client commands -------------------------------------------------------------------------------------------

void tci_client_defaults(tci_client_t *c)
{
    memset(c, 0, sizeof(*c));
    c->rate = 48000;
    c->format = TCI_FLOAT32;
    c->channels = 2;
    c->sensors_ms = 200;
    c->tx_buffer_ms = 50;
}

unsigned tci_client_length(const tci_client_t *c)
{
    unsigned n = c->samples;
    if (!n) n = c->rate >= 48000 ? 2048 : c->rate >= 24000 ? 1024 : c->rate >= 12000 ? 512 : 256;
    return n / c->channels * c->channels;
}

static const char *const s_formats[] = {"int16", "int24", "int32", "float32"};

/** The receiver number: arg 0 must be 0 (one transceiver) */
static bool rx0(const tci_cmd_t *c)
{
    long long v;
    return c->argc >= 1 && tci_arg_int(c->arg[0], &v) && v == 0;
}

/** Channel 0 or 1 in arg i */
static int channel(const tci_cmd_t *c, int i)
{
    long long v;
    if (c->argc <= i || !tci_arg_int(c->arg[i], &v) || v < 0 || v > 1) return -1;
    return (int)v;
}

void tci_handle(const tci_cmd_t *c, const tci_state_t *st, tci_client_t *cl, bool read_only, tci_action_t *act,
                tci_emit_fn emit, void *arg)
{
    memset(act, 0, sizeof(*act));
    const char *n = c->name;
    long long v;

    if (!strcmp(n, "vfo")) {
        if (!rx0(c)) return;
        const int ch = channel(c, 1);
        if (ch < 0) return;
        if (c->argc >= 3 && !read_only && tci_arg_int(c->arg[2], &v) && v >= st->vfo_min && v <= st->vfo_max) {
            act->kind = TCI_ACT_FREQ;
            act->sub = ch == 1;
            act->hz = (uint32_t)v;
            EMIT("vfo:0,%d,%lu;", ch, (unsigned long)act->hz);
            return;
        }
        EMIT("vfo:0,%d,%lu;", ch, (unsigned long)st->vfo[ch]);
    } else if (!strcmp(n, "dds")) {
        if (!rx0(c)) return;
        if (c->argc >= 2 && !read_only && tci_arg_int(c->arg[1], &v) && v >= st->vfo_min && v <= st->vfo_max) {
            act->kind = TCI_ACT_FREQ;
            act->hz = (uint32_t)v;
            EMIT("dds:0,%lu;", (unsigned long)act->hz);
            return;
        }
        EMIT("dds:0,%lu;", (unsigned long)st->vfo[0]);
    } else if (!strcmp(n, "if")) {
        // The IF offset from DDS (VFO-A): channel 0 stays at 0, channel 1 is VFO-B
        if (!rx0(c)) return;
        const int ch = channel(c, 1);
        if (ch < 0) return;
        if (c->argc >= 3 && !read_only && ch == 1 && tci_arg_int(c->arg[2], &v) && v >= -48000 && v <= 48000) {
            const long long hz = (long long)st->vfo[0] + v;
            if (hz >= st->vfo_min && hz <= st->vfo_max) {
                act->kind = TCI_ACT_FREQ;
                act->sub = true;
                act->hz = (uint32_t)hz;
                EMIT("if:0,1,%lld;", v);
                return;
            }
        }
        EMIT("if:0,%d,%ld;", ch, ch ? (long)((long long)st->vfo[1] - (long long)st->vfo[0]) : 0L);
    } else if (!strcmp(n, "modulation")) {
        if (!rx0(c)) return;
        const char code = c->argc >= 2 ? tci_mode_code(c->arg[1]) : 0;
        if (code && !read_only) {
            act->kind = TCI_ACT_MODE;
            act->mode = code;
            // Echoed at once in the client's case: JTDX / WSJT-X Improved wait 1 s for their own name back
            bool upper = true;
            for (const char *q = c->arg[1]; *q; ++q) upper = upper && !islower((unsigned char)*q);
            emit_mode(code, upper, emit, arg);
            return;
        }
        emit_mode(st->mode[0], false, emit, arg);
    } else if (!strcmp(n, "split_enable")) {
        if (!rx0(c)) return;
        if (c->argc >= 2 && !read_only) {
            act->kind = TCI_ACT_SPLIT;
            act->on = tci_arg_bool(c->arg[1]);
            EMIT("split_enable:0,%s;", tf(act->on));
            return;
        }
        EMIT("split_enable:0,%s;", tf(st->split));
    } else if (!strcmp(n, "rx_channel_enable")) {
        if (!rx0(c) || channel(c, 1) < 0) return;
        EMIT("rx_channel_enable:0,%d,%s;", channel(c, 1), tf(channel(c, 1) == 0 || st->split));
    } else if (!strcmp(n, "volume")) {
        if (c->argc >= 1 && !read_only && tci_arg_int(c->arg[0], &v) && v >= -60 && v <= 0) {
            act->kind = TCI_ACT_VOLUME;
            act->af = (uint8_t)tci_volume_af((int)v);
            EMIT("volume:%d;", (int)v);
            return;
        }
        EMIT("volume:%d;", st->volume_db);
    } else if (!strcmp(n, "trx") || !strcmp(n, "tune")) {
        // Transmit only with TCI transmit on (tx_allowed): the caller keys and answers; otherwise the state answers
        if (!rx0(c)) return;
        const bool trx = n[0] == 't' && n[1] == 'r';
        if (c->argc >= 2 && st->tx_allowed && !read_only) {
            act->kind = trx ? TCI_ACT_TRX : TCI_ACT_TUNE;
            act->on = tci_arg_bool(c->arg[1]);
            // TRX:0,true,tci; asks for TCI audio. JTDX and WSJT-X Improved send TRX:0,true; with TCI audio running
            // (AUDIO_START) and then answer TX_CHRONO: such a client transmits its TCI audio too.
            act->tci_audio = trx && (c->argc >= 3 ? !strcasecmp(c->arg[2], "tci") : cl->audio);
            return;
        }
        EMIT("%s:0,%s;", n, tf(trx ? st->tx : st->tune));
    } else if (!strcmp(n, "drive") || !strcmp(n, "tune_drive")) {
        // One power setting (the radio's PC): TUNE_DRIVE answers it, only DRIVE sets it. JTDX and WSJT-X Improved
        // send the TCI 1.x form without the receiver (DRIVE:50;) and read the answer's first argument: they get it
        // in that form. DRIVE:0; stays the 2.0 query of receiver 0.
        const bool v1 = c->argc == 1 && strcmp(c->arg[0], "0");
        if (!v1 && !rx0(c)) return;
        const char *value = v1 ? c->arg[0] : c->argc >= 2 ? c->arg[1] : NULL;
        if (n[0] == 'd' && value && st->tx_allowed && !read_only && tci_arg_int(value, &v) && v >= 0 && v <= 100) {
            act->kind = TCI_ACT_DRIVE;
            act->percent = (uint8_t)v;
            if (v1) EMIT("drive:%d;", (int)v);
            else EMIT("drive:0,%d;", (int)v);
            return;
        }
        if (st->drive >= 0 && v1) EMIT("%s:%d;", n, st->drive);
        else if (st->drive >= 0) EMIT("%s:0,%d;", n, st->drive);
    } else if (!strcmp(n, "tx_enable")) {
        if (!rx0(c)) return;
        EMIT("tx_enable:0,%s;", tf(st->tx_allowed));
    } else if (!strcmp(n, "rit_enable") || !strcmp(n, "xit_enable")) {
        if (!rx0(c)) return;
        EMIT("%s:0,false;", n);
    } else if (!strcmp(n, "rit_offset") || !strcmp(n, "xit_offset")) {
        if (!rx0(c)) return;
        EMIT("%s:0,0;", n);
    } else if (!strcmp(n, "mute")) {
        EMIT("mute:false;");
    } else if (!strcmp(n, "rx_mute")) {
        if (!rx0(c)) return;
        EMIT("rx_mute:0,false;");
    } else if (!strcmp(n, "rx_smeter")) {
        // TCI 1.x (a reserved command in 2.1), still asked by older clients: answered for channel 0 and 1
        if (!rx0(c) || channel(c, 1) < 0) return;
        EMIT("rx_smeter:0,%d,%d;", channel(c, 1), st->smeter_dbm);
    } else if (!strcmp(n, "audio_samplerate")) {
        if (c->argc >= 1 && tci_arg_int(c->arg[0], &v) && (v == 8000 || v == 12000 || v == 24000 || v == 48000)) {
            cl->rate = (uint32_t)v;
        }
        EMIT("audio_samplerate:%lu;", (unsigned long)cl->rate);
    } else if (!strcmp(n, "audio_stream_sample_type")) {
        for (unsigned i = 0; c->argc >= 1 && i < 4; ++i) {
            if (!strcasecmp(c->arg[0], s_formats[i])) cl->format = (uint8_t)i;
        }
        EMIT("audio_stream_sample_type:%s;", s_formats[cl->format]);
    } else if (!strcmp(n, "audio_stream_channels")) {
        if (c->argc >= 1 && tci_arg_int(c->arg[0], &v)) cl->channels = v < 1 ? 1 : v > 2 ? 2 : (uint8_t)v;
        EMIT("audio_stream_channels:%u;", cl->channels);
    } else if (!strcmp(n, "audio_stream_samples")) {
        if (c->argc >= 1 && tci_arg_int(c->arg[0], &v)) {
            cl->samples = v < TCI_SAMPLES_MIN ? TCI_SAMPLES_MIN : v > TCI_SAMPLES_MAX ? TCI_SAMPLES_MAX : (uint16_t)v;
        }
        EMIT("audio_stream_samples:%u;", tci_client_length(cl));
    } else if (!strcmp(n, "audio_start") || !strcmp(n, "audio_stop")) {
        if (!rx0(c)) return;
        act->kind = TCI_ACT_AUDIO;
        act->on = n[6] == 's' && n[7] == 't' && n[8] == 'a';   // "audio_start"
        cl->audio = act->on;
        // Echoed: JTDX and WSJT-X Improved wait for it ("TCI Audio could not be switched on" without it)
        EMIT("%s:0;", n);
    } else if (!strcmp(n, "rx_sensors_enable")) {
        if (c->argc >= 1) cl->sensors = tci_arg_bool(c->arg[0]);
        if (c->argc >= 2 && tci_arg_int(c->arg[1], &v)) cl->sensors_ms = v < 30 ? 30 : v > 1000 ? 1000 : (uint16_t)v;
    } else if (!strcmp(n, "tx_stream_audio_buffering")) {
        if (c->argc >= 1 && tci_arg_int(c->arg[0], &v)) cl->tx_buffer_ms = v < 50 ? 50 : v > 500 ? 500 : (uint16_t)v;
        EMIT("tx_stream_audio_buffering:%u;", cl->tx_buffer_ms);
    }
    // Everything else (IQ, spots, CW macros, line out, TX sensors ...) is ignored
}

// ---- Audio -------------------------------------------------------------------------------------------------

static void put32(uint8_t *p, uint32_t v)
{
    p[0] = (uint8_t)v;
    p[1] = (uint8_t)(v >> 8);
    p[2] = (uint8_t)(v >> 16);
    p[3] = (uint8_t)(v >> 24);
}

void tci_audio_header(uint8_t out[TCI_HEADER_BYTES], uint32_t receiver, uint32_t rate, uint32_t format,
                      uint32_t length, uint32_t type, uint32_t channels, uint32_t count)
{
    memset(out, 0, TCI_HEADER_BYTES);
    put32(out + 0, receiver);
    put32(out + 4, rate);
    put32(out + 8, format);
    // codec (12) and crc (16) stay 0
    put32(out + 20, length);
    put32(out + 24, type);
    put32(out + 28, channels);
    put32(out + 32, count);
}

unsigned tci_sample_bytes(unsigned format)
{
    return format == TCI_INT16 ? 2 : format == TCI_INT24 ? 3 : 4;
}

size_t tci_put_samples(uint8_t *dst, const int16_t *src, size_t n, unsigned format)
{
    uint8_t *p = dst;
    for (size_t i = 0; i < n; ++i) {
        const int32_t s = src[i];
        switch (format) {
        case TCI_INT16:
            p[0] = (uint8_t)s;
            p[1] = (uint8_t)(s >> 8);
            p += 2;
            break;
        case TCI_INT24: {
            const int32_t v = s * 256;
            p[0] = (uint8_t)v;
            p[1] = (uint8_t)(v >> 8);
            p[2] = (uint8_t)(v >> 16);
            p += 3;
            break;
        }
        case TCI_INT32:
            put32(p, (uint32_t)(s * 65536));
            p += 4;
            break;
        default: {
            const float f = (float)s / 32768.0f;
            uint32_t u;
            memcpy(&u, &f, 4);
            put32(p, u);
            p += 4;
            break;
        }
        }
    }
    return (size_t)(p - dst);
}

void tci_map_channels(const int16_t *in, size_t frames, unsigned in_ch, unsigned out_ch, int16_t *out)
{
    if (in_ch == out_ch && in == out) return;
    if (out_ch == 2 && in_ch == 1) {
        // Backwards: out may be in
        for (size_t i = frames; i-- > 0;) {
            out[2 * i] = out[2 * i + 1] = in[i];
        }
        return;
    }
    for (size_t i = 0; i < frames; ++i) {
        if (out_ch == 1) {
            out[i] = in[i * in_ch];
        } else {
            out[2 * i] = in[i * in_ch];
            out[2 * i + 1] = in[i * in_ch + (in_ch > 1 ? 1 : 0)];
        }
    }
}

void tci_decim_init(tci_decim_t *d, unsigned factor, unsigned channels)
{
    memset(d, 0, sizeof(*d));
    d->factor = (uint8_t)(factor ? factor : 1);
    d->channels = (uint8_t)(channels > 2 ? 2 : channels ? channels : 1);
    // Blackman-windowed sinc, cut-off at 45 % of the output rate, unity gain at DC
    const float fc = 0.45f / (float)d->factor;
    const float mid = (TCI_DECIM_TAPS - 1) / 2.0f;
    float sum = 0;
    for (int k = 0; k < TCI_DECIM_TAPS; ++k) {
        const float x = (float)k - mid;
        const float sinc = x == 0.0f ? 2.0f * fc : sinf(2.0f * (float)M_PI * fc * x) / ((float)M_PI * x);
        const float w = 0.42f - 0.5f * cosf(2.0f * (float)M_PI * k / (TCI_DECIM_TAPS - 1)) +
                        0.08f * cosf(4.0f * (float)M_PI * k / (TCI_DECIM_TAPS - 1));
        d->taps[k] = sinc * w;
        sum += d->taps[k];
    }
    for (int k = 0; k < TCI_DECIM_TAPS; ++k) d->taps[k] /= sum;
}

#if defined(__GNUC__) && !defined(__clang__)
__attribute__((optimize("O2")))
#endif
size_t tci_decim_run(tci_decim_t *d, const int16_t *in, size_t frames, int16_t *out)
{
    const unsigned ch = d->channels;
    if (d->factor == 1) {
        memcpy(out, in, frames * ch * sizeof(int16_t));
        return frames;
    }
    size_t n = 0;
    for (size_t f = 0; f < frames; ++f) {
        for (unsigned c = 0; c < ch; ++c) {
            const float v = (float)in[f * ch + c];
            d->hist[c][d->pos] = v;
            d->hist[c][d->pos + TCI_DECIM_TAPS] = v;
        }
        if (++d->pos == TCI_DECIM_TAPS) d->pos = 0;
        if (++d->phase < d->factor) continue;
        d->phase = 0;
        for (unsigned c = 0; c < ch; ++c) {
            // hist[c][pos .. pos + TAPS - 1] is the window, oldest first
            const float *h = &d->hist[c][d->pos];
            float acc = 0;
            for (int k = 0; k < TCI_DECIM_TAPS; ++k) acc += d->taps[k] * h[k];
            const long r = lrintf(acc);
            out[n * ch + c] = (int16_t)(r > 32767 ? 32767 : r < -32768 ? -32768 : r);
        }
        ++n;
    }
    return n;
}

// ---- TX audio --------------------------------------------------------------------------------------------------

static uint32_t get32(const uint8_t *p)
{
    return (uint32_t)p[0] | (uint32_t)p[1] << 8 | (uint32_t)p[2] << 16 | (uint32_t)p[3] << 24;
}

/** One sample of a format as int16 */
static int16_t get_sample(const uint8_t *p, unsigned format)
{
    switch (format) {
    case TCI_INT16: return (int16_t)(p[0] | p[1] << 8);
    case TCI_INT24: return (int16_t)(p[1] | p[2] << 8);   // the high 16 of 24 bits
    case TCI_INT32: return (int16_t)(p[2] | p[3] << 8);
    default: {
        float f;
        const uint32_t u = get32(p);
        memcpy(&f, &u, sizeof(f));
        if (!(f == f)) return 0;   // NaN
        const float v = f * 32768.0f;
        return (int16_t)(v > 32767.0f ? 32767 : v < -32768.0f ? -32768 : lrintf(v));
    }
    }
}

void tci_txconv_reset(tci_txconv_t *c)
{
    memset(c, 0, sizeof(*c));
}

static void tx_put(tci_txconv_t *c, int16_t v, tci_frame_fn out, void *arg)
{
    c->frame[c->n++] = v;
    if (c->n == TCI_TX_FRAME) {
        c->n = 0;
        out(arg, c->frame);
    }
}

int tci_txconv_block(tci_txconv_t *c, const uint8_t *msg, size_t len, tci_frame_fn out, void *arg)
{
    if (len < TCI_HEADER_BYTES) return -1;
    if (get32(msg + 24) != TCI_STREAM_TX_AUDIO) return 0;
    const uint32_t rate = get32(msg + 4), format = get32(msg + 8), length = get32(msg + 20);
    uint32_t channels = get32(msg + 28);
    // JTDX and WSJT-X Improved leave the channels field unset (0, or what was in the buffer): stereo, the stream default
    if (channels < 1 || channels > 2) channels = 2;
    if ((rate != 8000 && rate != 12000 && rate != 24000 && rate != 48000) || format > TCI_FLOAT32) return -1;
    const unsigned frame_bytes = tci_sample_bytes(format) * channels;
    // The header's length (samples of all channels) counts, not the message size: JTDX sends a buffer twice as big
    size_t payload = len - TCI_HEADER_BYTES;
    if (length) {
        const size_t want = (size_t)length * tci_sample_bytes(format);
        if (want > payload) return -1;
        payload = want;
    }
    if (payload % frame_bytes) return -1;
    if (c->rate != rate) {
        // A new stream or a new rate: start over (the partial frame goes)
        tci_txconv_reset(c);
        c->rate = rate;
        if (rate == 48000) tci_decim_init(&c->dec, 3, 1);
        else c->step_q16 = (uint32_t)(((uint64_t)rate << 16) / TCI_TX_RATE);
    }
    const uint8_t *p = msg + TCI_HEADER_BYTES;
    const size_t frames = payload / frame_bytes;
    for (size_t i = 0; i < frames; ++i, p += frame_bytes) {
        const int16_t x = get_sample(p, format);   // the first channel
        if (rate == 48000) {
            int16_t y;
            if (tci_decim_run(&c->dec, &x, 1, &y)) tx_put(c, y, out, arg);
            continue;
        }
        // Linear interpolation between prev (at 0) and x (at 1 << 16): every output position below x's
        while (c->t_q16 < 65536u) {
            const int32_t y = c->prev + (int32_t)(((int64_t)(x - c->prev) * c->t_q16) >> 16);
            tx_put(c, (int16_t)y, out, arg);
            c->t_q16 += c->step_q16;
        }
        c->t_q16 -= 65536u;
        c->prev = x;
    }
    return (int)frames;
}
