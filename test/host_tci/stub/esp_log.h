/* SPDX-License-Identifier: GPL-3.0-only */
// tci.c's log lines are its only use of TAG: name it here so GCC does not report TAG as unused
#pragma once
#include <stdio.h>
#define ESP_LOGI(t, ...) do { (void)(t); } while (0)
#define ESP_LOGW(t, ...) do { (void)(t); } while (0)
#define ESP_LOGE(t, ...) do { (void)(t); } while (0)
