/* SPDX-License-Identifier: GPL-3.0-only */
// The CW keyer's settings (main/cw_cfg.c): defaults, a round trip, and the refusals.
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "cw_cfg.h"

int main(void)
{
    cw_cfg_t c, d;
    char json[CW_CFG_JSON_BYTES];
    assert(cw_cfg_parse(" {} ", &c));
    assert(!c.panel && c.wpm == 20 && c.mode == 'B' && c.line == 0 && c.delay_ms == 200 && c.pitch == 600 &&
           !c.radio_keyer && c.memory == 5);
    assert(strcmp(c.title[0], "CQ") == 0 && strstr(c.text[0], "{mycall}"));
    assert(!c.rtty_panel && strcmp(c.rtty_title[1], "ANS") == 0 && strstr(c.rtty_text[0], "PSE K"));

    // Every field changed, all macros at their longest: it fits and comes back the same
    c.panel = true; c.wpm = 35; c.mode = 'S'; c.rev = true; c.line = 2; c.delay_ms = 450; c.pitch = 1000; c.vol = 0;
    c.radio_keyer = true; c.memory = 1;
    for (int i = 0; i < CW_CFG_MACROS; i++) {
        memset(c.title[i], 'W', CW_CFG_TITLE_MAX); c.title[i][CW_CFG_TITLE_MAX] = 0;
        memset(c.text[i], '?', CW_CFG_TEXT_MAX); c.text[i][CW_CFG_TEXT_MAX] = 0;
        memset(c.rtty_title[i], 'R', CW_CFG_TITLE_MAX); c.rtty_title[i][CW_CFG_TITLE_MAX] = 0;
        memset(c.rtty_text[i], '/', CW_CFG_TEXT_MAX); c.rtty_text[i][CW_CFG_TEXT_MAX] = 0;
    }
    c.rtty_panel = true;
    c.rtty_fsk = true; c.rtty_shift = 1;
    const int n = cw_cfg_format(&c, json, sizeof(json));
    assert(n > 0 && (size_t)n < sizeof(json));
    assert(cw_cfg_parse(json, &d) && memcmp(&c, &d, sizeof(c)) == 0);
    assert(cw_cfg_format(&c, json, 200) == -1);

    // Partial: the rest keeps its default
    assert(cw_cfg_parse("{\"wpm\":12,\"line\":\"rts\",\"panel\":true}", &c));
    assert(c.wpm == 12 && c.line == 1 && c.panel && c.mode == 'B');
    assert(cw_cfg_parse("{\"keyer\":\"radio\",\"mem\":3}", &c) && c.radio_keyer && c.memory == 3);
    assert(cw_cfg_parse("{\"keyer\":\"page\"}", &c) && !c.radio_keyer && c.memory == 5);
    assert(cw_cfg_parse("{\"rpanel\":true,\"rmacros\":[{\"t\":\"A\",\"x\":\"RYRY\"},{\"t\":\"\",\"x\":\"\"},"
                        "{\"t\":\"A\",\"x\":\"B\"},{\"t\":\"A\",\"x\":\"B\"},{\"t\":\"A\",\"x\":\"B\"},{\"t\":\"A\",\"x\":\"B\"},"
                        "{\"t\":\"A\",\"x\":\"B\"},{\"t\":\"A\",\"x\":\"B\"}]}", &c));
    assert(c.rtty_panel && !strcmp(c.rtty_text[0], "RYRY") && !strcmp(c.title[0], "CQ"));
    // RTTY FSK: off by default, shift on DTR (PTT on RTS)
    assert(cw_cfg_parse("{}", &c) && !c.rtty_fsk && c.rtty_shift == 2);
    assert(cw_cfg_parse("{\"rkey\":\"fsk\",\"rshift\":\"rts\"}", &c) && c.rtty_fsk && c.rtty_shift == 1);
    assert(cw_cfg_parse("{\"rkey\":\"radio\"}", &c) && !c.rtty_fsk);

    // Refused: out of range, unknown key, a key twice, bad characters, too long, wrong macro count, trailing data
    const char *bad[] = {
        "{\"wpm\":9}", "{\"wpm\":36}", "{\"delay\":125}", "{\"delay\":500}", "{\"pitch\":299}", "{\"vol\":101}",
        "{\"mode\":\"C\"}", "{\"mode\":\"\"}", "{\"line\":\"usb\"}", "{\"x\":1}", "{\"wpm\":20,\"wpm\":20}",
        "{\"panel\":1}", "{\"keyer\":\"cat\"}", "{\"mem\":0}", "{\"mem\":6}", "{\"keyer\":true}",
        "{\"wpm\":-1}", "{\"rpanel\":1}", "{\"rmacros\":[]}", "{\"wpm\":20", "{\"wpm\":20}x", "",
        "{\"macros\":[]}", "{\"rkey\":\"cat\"}", "{\"rshift\":\"auto\"}", "{\"rkey\":true}",
        "{\"macros\":[{\"t\":\"A\",\"x\":\"B\"}]}",
        "{\"macros\":[{\"t\":\"A\\\"\",\"x\":\"B\"},{\"t\":\"A\",\"x\":\"B\"},{\"t\":\"A\",\"x\":\"B\"},{\"t\":\"A\",\"x\":\"B\"},"
        "{\"t\":\"A\",\"x\":\"B\"},{\"t\":\"A\",\"x\":\"B\"},{\"t\":\"A\",\"x\":\"B\"},{\"t\":\"A\",\"x\":\"B\"}]}",
        "{\"macros\":[{\"t\":\"A#\",\"x\":\"B\"},{\"t\":\"A\",\"x\":\"B\"},{\"t\":\"A\",\"x\":\"B\"},{\"t\":\"A\",\"x\":\"B\"},"
        "{\"t\":\"A\",\"x\":\"B\"},{\"t\":\"A\",\"x\":\"B\"},{\"t\":\"A\",\"x\":\"B\"},{\"t\":\"A\",\"x\":\"B\"}]}",
        "{\"macros\":[{\"t\":\"TOOLONGTI\",\"x\":\"B\"},{\"t\":\"A\",\"x\":\"B\"},{\"t\":\"A\",\"x\":\"B\"},{\"t\":\"A\",\"x\":\"B\"},"
        "{\"t\":\"A\",\"x\":\"B\"},{\"t\":\"A\",\"x\":\"B\"},{\"t\":\"A\",\"x\":\"B\"},{\"t\":\"A\",\"x\":\"B\"}]}",
    };
    for (size_t i = 0; i < sizeof(bad) / sizeof(bad[0]); i++) {
        if (cw_cfg_parse(bad[i], &c)) { printf("accepted: %s\n", bad[i]); return 1; }
        assert(c.wpm == 20 && strcmp(c.title[0], "CQ") == 0);   // defaults after a refusal
    }
    assert(cw_cfg_parse("{\"macros\":[{\"t\":\"a\",\"x\":\"b {call}\"},{\"t\":\"\",\"x\":\"\"},{\"t\":\"A\",\"x\":\"B\"},"
                        "{\"t\":\"A\",\"x\":\"B\"},{\"t\":\"A\",\"x\":\"B\"},{\"t\":\"A\",\"x\":\"B\"},{\"t\":\"A\",\"x\":\"B\"},"
                        "{\"t\":\"A\",\"x\":\"B\"}]}", &c));
    assert(strcmp(c.text[0], "b {call}") == 0 && c.title[1][0] == 0);
    // Prosigns in angle brackets are kept
    assert(cw_cfg_parse("{\"macros\":[{\"t\":\"73\",\"x\":\"TU 73 <SK>\"},{\"t\":\"<KN>\",\"x\":\"<AR> <BT> <KN>\"},"
                        "{\"t\":\"A\",\"x\":\"B\"},{\"t\":\"A\",\"x\":\"B\"},{\"t\":\"A\",\"x\":\"B\"},{\"t\":\"A\",\"x\":\"B\"},"
                        "{\"t\":\"A\",\"x\":\"B\"},{\"t\":\"A\",\"x\":\"B\"}]}", &c));
    assert(strcmp(c.text[0], "TU 73 <SK>") == 0 && strcmp(c.title[1], "<KN>") == 0);
    puts("CW keyer settings: all checks passed");
    return 0;
}
