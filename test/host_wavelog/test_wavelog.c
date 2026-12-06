/* SPDX-License-Identifier: GPL-3.0-only */
// Host test: the Wavelog client's pure logic (main/wavelog_proto.c): URLs and JSON bodies for v1 keys and v2
// tokens, the answers' classification, ADIF cleaning, WSJT-X datagrams, the QSY path, duplicates and the queue.
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "wavelog_cfg.h"
#include "wavelog_proto.h"

static void test_urls(void)
{
    char u[200];
    assert(wl_url_valid("https://log.example.com/index.php"));
    assert(wl_url_valid("http://192.168.1.10/wavelog/index.php/"));
    assert(!wl_url_valid("ftp://x"));
    assert(!wl_url_valid("https://"));
    assert(!wl_url_valid("https://a b"));
    assert(!wl_url_valid("https://a\"b"));
    assert(wl_build_url(u, sizeof(u), "https://l.example/index.php/", "abc", WL_EP_QSO) > 0);
    assert(!strcmp(u, "https://l.example/index.php/api/qso"));
    wl_build_url(u, sizeof(u), "https://l.example/index.php", "abc", WL_EP_QSO_DRYRUN);
    assert(!strcmp(u, "https://l.example/index.php/api/qso/true"));
    wl_build_url(u, sizeof(u), "https://l.example/index.php", "abc", WL_EP_RADIO);
    assert(!strcmp(u, "https://l.example/index.php/api/radio"));
    wl_build_url(u, sizeof(u), "https://l.example/index.php", "abc", WL_EP_STATIONS);
    assert(!strcmp(u, "https://l.example/index.php/api/station_info/abc"));
    assert(wl_build_url(u, sizeof(u), "https://l.example", "a/b", WL_EP_STATIONS) < 0);   // never into the path
    assert(wl_build_url(u, sizeof(u), "https://l.example", "abc", WL_EP_TOKEN) < 0);
    wl_build_url(u, sizeof(u), "https://l.example", "wl2_xyz", WL_EP_QSO_DRYRUN);
    assert(!strcmp(u, "https://l.example/api/v2/qso"));
    wl_build_url(u, sizeof(u), "https://l.example", "wl2_xyz", WL_EP_STATIONS);
    assert(!strcmp(u, "https://l.example/api/v2/station"));
    wl_build_url(u, sizeof(u), "https://l.example", "wl2_xyz", WL_EP_TOKEN);
    assert(!strcmp(u, "https://l.example/api/v2/token"));
    wl_build_url(u, sizeof(u), "https://l.example", "wl2_xyz", WL_EP_RADIO);
    assert(!strcmp(u, "https://l.example/api/v2/radio"));
    assert(wl_build_url(u, 10, "https://l.example", "abc", WL_EP_QSO) < 0);
    // POST /api/version (v1 only, in the reference since Wavelog 2.0)
    wl_build_url(u, sizeof(u), "https://l.example/index.php", "abc", WL_EP_VERSION);
    assert(!strcmp(u, "https://l.example/index.php/api/version"));
    assert(wl_build_url(u, sizeof(u), "https://l.example", "wl2_xyz", WL_EP_VERSION) < 0);
}

static void test_json(void)
{
    char j[512];
    assert(wl_json_qso(j, sizeof(j), "k1", "3", "<CALL:4>YO9X \"q\"<EOR>", false) > 0);
    assert(!strcmp(j, "{\"key\":\"k1\",\"station_profile_id\":\"3\",\"type\":\"adif\","
                      "\"string\":\"<CALL:4>YO9X \\\"q\\\"<EOR>\"}"));
    wl_json_qso(j, sizeof(j), "wl2_t", "3", "<CALL:4>YO9X<EOR>", true);
    assert(!strcmp(j, "{\"station_profile_id\":3,\"import_type\":\"adif\",\"adif\":\"<CALL:4>YO9X<EOR>\","
                      "\"dryrun\":true}"));
    assert(wl_json_qso(j, 20, "k1", "3", "<CALL:4>YO9X<EOR>", false) < 0);
    assert(wl_json_qso(j, sizeof(j), "wl2_t", "", "<CALL:4>YO9X<EOR>", false) < 0);   // v2: a number is required
    assert(wl_json_key(j, sizeof(j), "k\"1") > 0 && !strcmp(j, "{\"key\":\"k\\\"1\"}"));
    char v[24];
    assert(wl_version_parse("{\"status\": \"ok\", \"version\": \"2.0.5\"}", v, sizeof(v)) && !strcmp(v, "2.0.5"));
    assert(!wl_version_parse("{\"status\":\"failed\",\"reason\":\"missing api key\"}", v, sizeof(v)));

    wl_radio_t r;
    wl_radio_from_cat(&r, 14074000, 'C', 14080000, '2', false, 10);
    assert(r.freq_hz == 14074000 && !strcmp(r.mode, "PKTUSB") && r.power_w == 10 && r.freq_rx_hz == 0);
    wl_json_radio(j, sizeof(j), "k1", "FTX-1", &r, "");
    assert(!strcmp(j, "{\"radio\":\"FTX-1\",\"key\":\"k1\",\"frequency\":14074000,\"mode\":\"PKTUSB\",\"power\":10}"));
    wl_json_radio(j, sizeof(j), "k1", "FTX-1", &r, "https://trx-remote.local:54321");
    assert(!strcmp(j, "{\"radio\":\"FTX-1\",\"key\":\"k1\",\"cat_url\":\"https://trx-remote.local:54321\","
                      "\"frequency\":14074000,\"mode\":\"PKTUSB\",\"power\":10}"));
    wl_radio_from_cat(&r, 7074000, '1', 7080000, '2', true, 0);   // split: TX on SUB
    assert(r.freq_hz == 7080000 && !strcmp(r.mode, "USB") && r.freq_rx_hz == 7074000 && !strcmp(r.mode_rx, "LSB"));
    wl_json_radio(j, sizeof(j), "wl2_t", "R\\1", &r, "https://x.local:54321");   // v2 cannot set cat_url
    assert(!strcmp(j, "{\"radio\":\"R\\\\1\",\"frequency\":7080000,\"mode\":\"USB\",\"frequency_rx\":7074000,"
                      "\"mode_rx\":\"LSB\"}"));
    wl_json_ws_status(j, sizeof(j), "WLGate", &r, 1700000000123LL);
    assert(strstr(j, "{\"type\":\"radio_status\",\"radio\":\"WLGate\",\"frequency\":7080000") == j);
    assert(strstr(j, ",\"timestamp\":1700000000123}"));
    wl_radio_from_cat(&r, 7074000, '1', 7074000, '1', true, 5);   // "split" on the same frequency: none
    assert(r.freq_rx_hz == 0);
    assert(!strcmp(wl_mode_name('3'), "CW") && !strcmp(wl_mode_name('9'), "RTTYR") && !wl_mode_name('Z')[0]);

    char e[16];
    assert(wl_json_escape(e, sizeof(e), "a\x01\n") == 9 && !strcmp(e, "a\\u0001\\n"));
    assert(wl_json_escape(e, 4, "abcd") < 0);
}

static void test_classify(void)
{
    char why[128];
    assert(wl_classify_qso(0, "", false, why, sizeof(why)) == WL_RETRY);
    assert(wl_classify_qso(503, "x", false, why, sizeof(why)) == WL_RETRY);
    assert(wl_classify_qso(429, "", true, why, sizeof(why)) == WL_RETRY);
    assert(wl_classify_qso(200, "<!DOCTYPE html><html>", false, why, sizeof(why)) == WL_FAIL && strstr(why, "wrong URL"));
    assert(wl_classify_qso(201, "{\"status\":\"created\",\"type\":\"adif\"}", false, why, sizeof(why)) == WL_OK);
    assert(wl_classify_qso(400, "{\"status\":\"failed\",\"reason\":\"wrong JSON\"}", false, why, sizeof(why)) == WL_FAIL);
    assert(strstr(why, "wrong JSON"));
    assert(wl_classify_qso(200, "{\"status\":\"abort\",\"reason\":\"Duplicate QSO\"}", false, why, sizeof(why)) == WL_FAIL);
    assert(!strcmp(why, "Duplicate QSO"));
    assert(wl_classify_qso(200, "{\"status\":\"abort\"}", false, why, sizeof(why)) == WL_FAIL && !strcmp(why, "abort"));
    assert(wl_classify_qso(201, "{\"data\":{\"imported\":1},\"error\":null}", true, why, sizeof(why)) == WL_OK);
    assert(wl_classify_qso(403, "{\"data\":null,\"error\":{\"code\":\"forbidden\",\"message\":\"Missing scope qso:write\"}}",
                           true, why, sizeof(why)) == WL_FAIL && !strcmp(why, "Missing scope qso:write"));
    assert(wl_classify_qso(200, "{\"data\":null,\"error\":{\"code\":\"dupe\"}}", true, why, sizeof(why)) == WL_FAIL);
    assert(!strcmp(why, "dupe"));
    // v2 ADIF import (the reference): 201 with counts; nothing imported is a refusal, a dry run is fine
    assert(wl_classify_qso(201, "{\"data\":{\"parsed\":1,\"imported\":1,\"skipped\":0,\"messages\":[]},\"meta\":{}}", true,
                           why, sizeof(why)) == WL_OK);
    assert(wl_classify_qso(201, "{\"data\":{\"parsed\":1,\"imported\":0,\"skipped\":1,\"messages\":[\"Duplicate for DL1X\"]}}",
                           true, why, sizeof(why)) == WL_FAIL && !strcmp(why, "Duplicate for DL1X"));
    assert(wl_classify_qso(201, "{\"data\":{\"parsed\":1,\"imported\":0,\"skipped\":1,\"messages\":[]}}", true, why,
                           sizeof(why)) == WL_FAIL && strstr(why, "not imported"));
    assert(wl_classify_qso(200, "{\"data\":{\"dryrun\":true,\"parsed\":1}}", true, why, sizeof(why)) == WL_OK);
    assert(wl_classify_qso(400, "{\"error\":{\"code\":\"validation_error\",\"message\":\"station_profile_id invalid\"}}",
                           true, why, sizeof(why)) == WL_FAIL && !strcmp(why, "station_profile_id invalid"));
    assert(wl_classify_other(200, "{}", false, why, sizeof(why)) == WL_OK);
    assert(wl_classify_other(401, "{\"status\":\"failed\",\"reason\":\"missing api key\"}", false, why, sizeof(why)) == WL_FAIL);
    assert(!strcmp(why, "HTTP 401: missing api key"));

    char s[200];
    assert(wl_format_stations("[{\"station_profile_name\":\"Home\",\"station_callsign\":\"YO9VA\",\"station_id\":\"1\","
                              "\"station_active\":\"1\"},{\"station_profile_name\":\"Portable {x}\",\"station_callsign\":"
                              "\"YO9VA/P\",\"station_id\":\"7\"}]", false, s, sizeof(s)) == 2);
    assert(!strcmp(s, "1 YO9VA (Home) active; 7 YO9VA/P (Portable {x})"));
    assert(wl_format_stations("{\"data\":[{\"id\":3,\"name\":\"Home\",\"callsign\":\"DL1X\"}],\"error\":null}", true, s,
                              sizeof(s)) == 1);
    assert(!strcmp(s, "3 DL1X (Home)"));
    assert(wl_format_stations("{\"status\":\"failed\"}", false, s, sizeof(s)) < 0);
    char js[256];
    assert(wl_stations_json("[{\"station_profile_name\":\"Home \\\"A\\\"\",\"station_callsign\":\"YO9VA\",\"station_id\":\"1\"},"
                            "{\"station_id\":\"x\"},{\"station_id\":\"12\",\"station_callsign\":\"YO9VA/P\"}]", false, js,
                            sizeof(js)) == 2);
    assert(!strcmp(js, "[{\"id\":\"1\",\"call\":\"YO9VA\",\"name\":\"Home \\\"A\\\"\",\"active\":false},"
                       "{\"id\":\"12\",\"call\":\"YO9VA/P\",\"name\":\"\",\"active\":false}]"));
    // v2 station object (the reference): id number, name, callsign, active boolean
    assert(wl_stations_json("{\"data\":[{\"id\":3,\"uuid\":\"c8\",\"name\":\"H\",\"callsign\":\"DL1X\",\"dxcc\":230,"
                            "\"active\":true}],\"meta\":{}}", true, js, sizeof(js)) == 1);
    assert(!strcmp(js, "[{\"id\":\"3\",\"call\":\"DL1X\",\"name\":\"H\",\"active\":true}]"));
    assert(wl_stations_json("[]", false, js, sizeof(js)) == 0 && !strcmp(js, "[]"));
    assert(wl_stations_json("{\"status\":\"failed\"}", false, js, sizeof(js)) < 0);
    assert(wl_stations_json("[{\"station_id\":\"1\",\"station_callsign\":\"YO9VA\"},{\"station_id\":\"2\"}]", false, js, 56) == 1);
    assert(!strcmp(js, "[{\"id\":\"1\",\"call\":\"YO9VA\",\"name\":\"\",\"active\":false}]"));
    {
        // 60 profiles with Wavelog's many fields (an answer of ~30 KB): all of them in a 12 KB list, as on the board
        static char big[64 * 1024], list[12 * 1024];
        size_t n = 0;
        n += (size_t)snprintf(big + n, sizeof(big) - n, "[");
        for (int i = 1; i <= 60; ++i) {
            n += (size_t)snprintf(big + n, sizeof(big) - n,
                "%s{\"station_id\":\"%d\",\"station_profile_name\":\"Profile number %d with a long name\","
                "\"station_gridsquare\":\"KN34BJ\",\"station_city\":\"Bucharest\",\"station_iota\":\"\","
                "\"station_sota\":\"\",\"station_country\":\"Romania\",\"station_cq\":\"20\",\"station_itu\":\"28\","
                "\"station_callsign\":\"YO9VA/%d\",\"station_active\":\"%d\",\"eqslqthnickname\":\"\"}",
                i > 1 ? "," : "", i, i, i, i == 1);
        }
        snprintf(big + n, sizeof(big) - n, "]");
        assert(strlen(big) > 16 * 1024);
        assert(wl_stations_json(big, false, list, sizeof(list)) == 60);
        assert(strstr(list, "{\"id\":\"60\",\"call\":\"YO9VA/60\",\"name\":\"Profile number 60 with a long name\",\"active\":false}]"));
    }
    wl_token_missing_scopes("{\"data\":{\"scopes\":[\"station:read\",\"qso:write\"]}}", s, sizeof(s));
    assert(!strcmp(s, "radio:write"));
    wl_token_missing_scopes("{\"data\":{\"scopes\":[\"station:read\",\"qso:write\",\"radio:write\"]}}", s, sizeof(s));
    assert(!s[0]);
}

static void test_adif(void)
{
    char out[WL_ADIF_MAX];
    wl_qso_id_t id;
    const char *rec = "WSJT-X ADIF Export<eoh>\n<call:5>YO9VA <gridsquare:4>KN34 <Mode:3>FT8 <rst_sent:3>-10 "
                      "<qso_date:8>20261206 <time_on:6>101500 <freq:9>14.075500 <tx_pwr:5>0.1kW <k_index:3>3.6 "
                      "<programid:6>WSJT-X <comment:5:S>a<b>c <eor>\n<call:4>XX1X <eor>";
    const int n = wl_adif_clean(rec, strlen(rec), out, sizeof(out), &id);
    assert(n == (int)strlen(out));
    assert(!strcmp(out, "<CALL:5>YO9VA <GRIDSQUARE:4>KN34 <MODE:3>FT8 <RST_SENT:3>-10 <QSO_DATE:8>20261206 "
                        "<TIME_ON:6>101500 <FREQ:9>14.075500 <TX_PWR:3>100 <K_INDEX:1>4 <COMMENT:5>a<b>c "
                        "<BAND:3>20m <EOR>"));
    assert(!strcmp(id.call, "YO9VA") && !strcmp(id.band, "20M") && !strcmp(id.mode, "FT8"));
    assert(!strcmp(id.date, "20261206") && !strcmp(id.time, "101500"));

    // A record without header, with a BAND, SUBMODE, mW and a value cut short by the end of the text
    const char *r2 = "<CALL:4>DL1X<BAND:3>40m<MODE:4>MFSK<SUBMODE:3>FT4<TX_PWR:5>500mW<NAME:20>Hans";
    assert(wl_adif_clean(r2, strlen(r2), out, sizeof(out), &id) > 0);
    assert(!strcmp(out, "<CALL:4>DL1X <BAND:3>40m <MODE:4>MFSK <SUBMODE:3>FT4 <TX_PWR:3>0.5 <NAME:4>Hans <EOR>"));
    assert(!strcmp(id.mode, "FT4") && !strcmp(id.band, "40M"));

    // No CALL, a broken tag, a K_INDEX that is no number
    assert(wl_adif_clean("<MODE:3>FT8<EOR>", 16, out, sizeof(out), &id) < 0);
    const char *r3 = "<CALL:4>DL1X <bad <K_INDEX:3>abc <TX_PWR:2>xx <EOR>";
    assert(wl_adif_clean(r3, strlen(r3), out, sizeof(out), &id) > 0 && !strcmp(out, "<CALL:4>DL1X <EOR>"));
    assert(wl_adif_clean(rec, strlen(rec), out, 40, &id) < 0);
    assert(!strcmp(wl_band_of_mhz(50.313), "6m") && !wl_band_of_mhz(15.0)[0]);
}

static void put32(uint8_t *p, uint32_t v)
{
    p[0] = (uint8_t)(v >> 24); p[1] = (uint8_t)(v >> 16); p[2] = (uint8_t)(v >> 8); p[3] = (uint8_t)v;
}

static void test_udp(void)
{
    uint8_t d[128];
    const char *adif;
    size_t len;
    put32(d, 0xadbccbda); put32(d + 4, 2); put32(d + 8, 12);
    put32(d + 12, 6); memcpy(d + 16, "WSJT-X", 6);
    put32(d + 22, 16); memcpy(d + 26, "<CALL:4>DL1X<EOR>", 16);
    assert(wl_udp_payload(d, 42, &adif, &len) == WL_UDP_ADIF && len == 16 && !memcmp(adif, "<CALL:4>DL1X<EOR", 16));
    put32(d + 12, 0xffffffff);   // a null id
    put32(d + 16, 3); memcpy(d + 20, "<A>", 3);
    assert(wl_udp_payload(d, 23, &adif, &len) == WL_UDP_ADIF && len == 3);
    assert(wl_udp_payload(d, 22, &adif, &len) == WL_UDP_BAD);    // cut short
    put32(d + 8, 5);
    assert(wl_udp_payload(d, 42, &adif, &len) == WL_UDP_IGNORE);   // QSO Logged: the Logged ADIF follows
    put32(d + 8, 0);
    assert(wl_udp_payload(d, 12, &adif, &len) == WL_UDP_IGNORE);   // heartbeat
    put32(d + 4, 9); put32(d + 8, 12);
    assert(wl_udp_payload(d, 42, &adif, &len) == WL_UDP_BAD);      // unknown schema
    assert(wl_udp_payload((const uint8_t *)"<CALL:2>AB<EOR>", 15, &adif, &len) == WL_UDP_ADIF && len == 15);
    assert(wl_udp_payload((const uint8_t *)"hello", 5, &adif, &len) == WL_UDP_IGNORE);
}

static void test_qsy(void)
{
    uint32_t hz;
    char m;
    assert(wl_qsy_parse("/14074000/pktusb", &hz, &m) && hz == 14074000 && m == 'C');
    assert(wl_qsy_parse("/7074000/PKT", &hz, &m) && m == 'C');
    assert(wl_qsy_parse("/7100000/ssb", &hz, &m) && m == '1');
    assert(wl_qsy_parse("/14200000/ssb", &hz, &m) && m == '2');
    assert(wl_qsy_parse("/10136000", &hz, &m) && hz == 10136000 && m == 0);
    assert(wl_qsy_parse("/10136000/", &hz, &m) && m == 0);
    assert(wl_qsy_parse("/3573000/cw?x=1", &hz, &m) && m == '3');
    assert(wl_qsy_parse("/3573000/c4fm", &hz, &m) && hz == 3573000 && m == 0);   // unknown: frequency only
    assert(!wl_qsy_parse("/", &hz, &m));
    assert(!wl_qsy_parse("/abc/usb", &hz, &m));
    assert(!wl_qsy_parse("/0", &hz, &m));
    assert(!wl_qsy_parse("/99999999999", &hz, &m));
    assert(!wl_qsy_parse("/14074000/us-b", &hz, &m));
    assert(!wl_qsy_parse("/14074000/usb/x", &hz, &m));
    assert(!wl_qsy_parse("14074000", &hz, &m));
}

static int s_allocs;
static void *t_alloc(size_t n) { ++s_allocs; return malloc(n); }
static void t_free(void *p) { --s_allocs; free(p); }

static void test_queue(void)
{
    wl_dedupe_t d = {0};
    wl_qso_id_t a = {.call = "YO9VA", .band = "20M", .mode = "FT8", .date = "20261206", .time = "101500"};
    wl_qso_id_t b = a;
    strcpy(b.time, "1015");
    assert(!wl_dedupe_seen(&d, &a, 1000));
    assert(wl_dedupe_seen(&d, &b, 5000));      // same minute, seconds or not
    assert(!wl_dedupe_seen(&d, &a, 16000));    // more than 10 s after the last one
    strcpy(b.call, "DL1X");
    assert(!wl_dedupe_seen(&d, &b, 16000));

    wl_queue_t q = {.alloc = t_alloc, .release = t_free};
    assert(!wl_queue_due(&q, 0));
    assert(wl_queue_push(&q, "<CALL:1>A<EOR>", "A", 100));
    assert(!wl_queue_due(&q, 99));
    wl_queue_entry_t *e = wl_queue_due(&q, 100);
    assert(e && !strcmp(e->call, "A") && !strcmp(e->adif, "<CALL:1>A<EOR>"));
    wl_queue_after(&q, false, 100);   // retry in 30 s, then 60, 120 ... up to 10 min
    assert(!wl_queue_due(&q, 30099) && wl_queue_due(&q, 30100));
    wl_queue_after(&q, false, 30100);
    assert(!wl_queue_due(&q, 90099) && wl_queue_due(&q, 90100));
    for (int i = 0; i < 10; ++i) wl_queue_after(&q, false, 0);
    assert(q.e[q.head].due_ms == 600000);
    wl_queue_after(&q, true, 0);
    assert(q.count == 0 && s_allocs == 0);
    for (int i = 0; i < WL_QUEUE_MAX + 3; ++i) {
        char call[8];
        snprintf(call, sizeof(call), "C%d", i);
        assert(wl_queue_push(&q, "<CALL:1>A<EOR>", call, i));
    }
    assert(q.count == WL_QUEUE_MAX && q.dropped == 3 && s_allocs == WL_QUEUE_MAX);
    assert(!strcmp(wl_queue_due(&q, 1000)->call, "C3"));
    wl_queue_clear(&q);
    assert(q.count == 0 && s_allocs == 0);
}

static void test_cfg(void)
{
    wl_cfg_t c;
    char why[128], out[WL_CFG_OUT_BYTES];
    wl_cfg_defaults(&c);
    assert(c.radio_push && c.qso_upload && c.verify_tls && !c.enabled && !strcmp(c.radio, "WLGate"));
    assert(c.qsy_port == 54321 && c.ws_port == 54322 && c.udp_port == 2333);
    // Uploads need URL, key and station
    assert(!wl_cfg_apply_json("{\"enabled\":true}", &c, why, sizeof(why)) && strstr(why, "URL"));
    assert(!wl_cfg_apply_json("{\"enabled\":true,\"url\":\"bad\",\"key\":\"abc123\"}", &c, why, sizeof(why)));
    assert(!c.enabled && !c.key[0]);   // unchanged on an error
    // Without a station: saved (its list comes from Wavelog afterwards)
    wl_cfg_t c2 = c;
    assert(wl_cfg_apply_json("{\"enabled\":true,\"url\":\"https://l.example/index.php\",\"key\":\"abc123\"}", &c2, why,
                             sizeof(why)) && c2.enabled && !c2.station[0]);
    assert(wl_cfg_apply_json("{ \"enabled\" : true, \"url\":\" https://l.example/index.php/ \",\"key\":\"abc123\","
                             "\"station\":\"3\",\"radio\":\"FTX-1\",\"qsy_on\":true,\"ws_on\":true,\"udp_on\":true,"
                             "\"udp_port\":2334,\"allow\":\" 192.168.1.0/24, 10.8.0.5\",\"verify\":false}", &c, why, sizeof(why)));
    assert(c.enabled && !strcmp(c.url, "https://l.example/index.php") && !strcmp(c.key, "abc123") && !strcmp(c.station, "3"));
    assert(!strcmp(c.radio, "FTX-1") && c.qsy_on && c.ws_on && c.udp_on && c.udp_port == 2334 && !c.verify_tls);
    assert(!strcmp(c.allow, "192.168.1.0/24,10.8.0.5"));
    assert(wl_cfg_format(&c, out, sizeof(out)) > 0);
    assert(!strstr(out, "abc123") && strstr(out, "\"key_set\":true,\"key_hint\":\"c123\",\"key_v2\":false"));
    assert(strstr(out, "\"url\":\"https://l.example/index.php\"") && strstr(out, "\"allow\":\"192.168.1.0/24,10.8.0.5\""));
    // An empty key keeps it, key_clear removes it (refused while uploads are on)
    assert(wl_cfg_apply_json("{\"key\":\"\"}", &c, why, sizeof(why)) && !strcmp(c.key, "abc123"));
    assert(!wl_cfg_apply_json("{\"key_clear\":true}", &c, why, sizeof(why)));
    assert(wl_cfg_apply_json("{\"enabled\":false,\"key_clear\":true}", &c, why, sizeof(why)) && !c.key[0]);
    assert(wl_cfg_apply_json("{\"key\":\"wl2_AbC-9\"}", &c, why, sizeof(why)));
    wl_cfg_format(&c, out, sizeof(out));
    assert(strstr(out, "\"key_v2\":true"));
    // Refused: bad URL, key with a slash, station not a number, same TCP ports, web ports, bad CIDR, unknown key
    assert(!wl_cfg_apply_json("{\"url\":\"l.example\"}", &c, why, sizeof(why)));
    assert(!wl_cfg_apply_json("{\"key\":\"a/b\"}", &c, why, sizeof(why)));
    assert(!wl_cfg_apply_json("{\"station\":\"x1\"}", &c, why, sizeof(why)));
    assert(!wl_cfg_apply_json("{\"ws_port\":54321}", &c, why, sizeof(why)));
    assert(!wl_cfg_apply_json("{\"udp_port\":443}", &c, why, sizeof(why)));
    assert(!wl_cfg_apply_json("{\"allow\":\"10.0.0.1/8\"}", &c, why, sizeof(why)));
    assert(!wl_cfg_apply_json("{\"bogus\":1}", &c, why, sizeof(why)));
    assert(!wl_cfg_apply_json("{\"radio\":\"\"}", &c, why, sizeof(why)));
    assert(!wl_cfg_apply_json("{\"radio\":\"x\"} x", &c, why, sizeof(why)));
    assert(wl_cfg_apply_json("{}", &c, why, sizeof(why)) && c.udp_port == 2334);
    assert(wl_cfg_apply_json("{\"udp_port\":54321}", &c, why, sizeof(why)));   // UDP may share a TCP port's number
}

int main(void)
{
    test_cfg();
    test_urls();
    test_json();
    test_classify();
    test_adif();
    test_udp();
    test_qsy();
    test_queue();
    puts("host_wavelog: OK");
    return 0;
}
