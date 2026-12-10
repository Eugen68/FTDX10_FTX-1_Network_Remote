/* SPDX-License-Identifier: GPL-3.0-only */
#include "user_store.h"

#include <string.h>
#include "esp_heap_caps.h"
#include "esp_log.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "nvs.h"
#include "app_config.h"

#define NVS_NS  "users"
#define NVS_KEY "db"

static const char *TAG = "users";

static user_db_t *s_db;        // PSRAM
static user_db_t *s_undo;      // PSRAM: the table before a change, put back if saving fails
static SemaphoreHandle_t s_lock;
static bool s_unreadable;      // a stored table could not be read: the web page may not create the first admin

static void rnd(void *buf, size_t n)
{
    esp_fill_random(buf, n);
}

static void info_of(const user_rec_t *u, user_info_t *out)
{
    memset(out, 0, sizeof(*out));
    out->id = u->id;
    out->gen = u->gen;
    out->role = u->role;
    out->tx = u->tx;
    out->has_token = u->has_token;
    strlcpy(out->name, u->name, sizeof(out->name));
}

static esp_err_t save_locked(void)
{
    nvs_handle_t h;
    esp_err_t err = nvs_open(NVS_NS, NVS_READWRITE, &h);
    if (err == ESP_OK) {
        err = nvs_set_blob(h, NVS_KEY, s_db, sizeof(*s_db));
        if (err == ESP_OK) err = nvs_commit(h);
        nvs_close(h);
    }
    if (err != ESP_OK) ESP_LOGE(TAG, "Saving the accounts failed: %s", esp_err_to_name(err));
    return err;
}

/* Begin a change: lock and keep the table as it was */
static void begin(void)
{
    xSemaphoreTake(s_lock, portMAX_DELAY);
    memcpy(s_undo, s_db, sizeof(*s_db));
}

/* End a change: save it, or undo it if it failed or could not be saved */
static user_err_t end(user_err_t err)
{
    if (err == USER_OK && memcmp(s_undo, s_db, sizeof(*s_db)) != 0 && save_locked() != ESP_OK) err = USER_ERR_STORAGE;
    if (err != USER_OK) memcpy(s_db, s_undo, sizeof(*s_db));
    memset(s_undo, 0, sizeof(*s_undo));
    xSemaphoreGive(s_lock);
    return err;
}

static void migrate_legacy(void)
{
    app_config_t *cfg = heap_caps_calloc(1, sizeof(*cfg), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    if (!cfg) return;
    app_config_get(cfg);
    if (cfg->web_pass[0]) {
        const char *name = user_db_name_valid(cfg->web_user) ? cfg->web_user : "admin";
        int slot;
        user_err_t err = user_db_add(s_db, rnd, name, cfg->web_pass, USER_ROLE_ADMIN, true, &slot);
        if (err == USER_OK && save_locked() != ESP_OK) err = USER_ERR_STORAGE;
        if (err == USER_OK) {
            ESP_LOGW(TAG, "The web password became the admin account \"%s\" (with TX). Log in with it.", name);
            cfg->web_pass[0] = '\0';   // no longer used: do not keep it in the settings
            if (app_config_save(cfg) != ESP_OK) ESP_LOGW(TAG, "The old web password is still in the settings");
        } else {
            user_db_init(s_db);
            ESP_LOGE(TAG, "The web password could not become an account: %s", user_err_text(err));
        }
    }
    memset(cfg, 0, sizeof(*cfg));
    free(cfg);
}

esp_err_t user_store_init(void)
{
    if (s_db) return ESP_OK;
    s_db = heap_caps_calloc(1, sizeof(*s_db), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    s_undo = heap_caps_calloc(1, sizeof(*s_undo), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);
    s_lock = xSemaphoreCreateMutex();
    if (!s_db || !s_undo || !s_lock) return ESP_ERR_NO_MEM;
    user_db_init(s_db);
    nvs_handle_t h;
    if (nvs_open(NVS_NS, NVS_READONLY, &h) == ESP_OK) {
        size_t size = sizeof(*s_db);
        const esp_err_t err = nvs_get_blob(h, NVS_KEY, s_db, &size);
        nvs_close(h);
        if (err == ESP_ERR_NVS_NOT_FOUND) {
            user_db_init(s_db);
        } else if (err != ESP_OK || size != sizeof(*s_db) || !user_db_check(s_db)) {
            // Start without accounts, but do not let the network claim the board: only the serial menu (or the
            // old web password, migrated below) can then create the admin
            ESP_LOGE(TAG, "The stored accounts are unreadable (%s): create an admin in the serial menu (9)",
                     esp_err_to_name(err));
            user_db_init(s_db);
            s_unreadable = true;
        }
    }
    if (user_db_count(s_db) == 0) migrate_legacy();
    const int n = user_db_count(s_db);
    if (n == 0) {
        ESP_LOGW(TAG, "No user account: create the admin in the web page or in the serial menu (9)");
    } else {
        ESP_LOGI(TAG, "%d user account%s, %d admin%s", n, n == 1 ? "" : "s", user_db_admins(s_db),
                 user_db_admins(s_db) == 1 ? "" : "s");
    }
    return ESP_OK;
}

bool user_store_web_setup_allowed(void)
{
    return !s_unreadable && user_store_count() == 0;
}

int user_store_count(void)
{
    if (!s_db) return 0;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    const int n = user_db_count(s_db);
    xSemaphoreGive(s_lock);
    return n;
}

bool user_store_login(const char *name, const char *pass, user_info_t *out)
{
    if (!s_db) return false;
    const int64_t t0 = esp_timer_get_time();
    xSemaphoreTake(s_lock, portMAX_DELAY);
    const int slot = user_db_verify(s_db, name, pass);
    if (slot >= 0) info_of(&s_db->u[slot], out);
    xSemaphoreGive(s_lock);
    ESP_LOGI(TAG, "Login check for \"%s\": %s (%lld ms)", name, slot >= 0 ? "ok" : "refused",
             (long long)((esp_timer_get_time() - t0) / 1000));
    return slot >= 0;
}

bool user_store_token(const char *token, user_info_t *out)
{
    if (!s_db) return false;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    const int slot = user_db_token_lookup(s_db, token);
    if (slot >= 0) info_of(&s_db->u[slot], out);
    xSemaphoreGive(s_lock);
    return slot >= 0;
}

bool user_store_get(uint32_t id, user_info_t *out)
{
    if (!s_db) return false;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    const int slot = user_db_find_id(s_db, id);
    if (slot >= 0) info_of(&s_db->u[slot], out);
    xSemaphoreGive(s_lock);
    return slot >= 0;
}

int user_store_list(user_info_t *out, int max)
{
    if (!s_db) return 0;
    int n = 0;
    xSemaphoreTake(s_lock, portMAX_DELAY);
    for (int i = 0; i < USER_DB_MAX && n < max; i++) {
        if (s_db->u[i].id) info_of(&s_db->u[i], &out[n++]);
    }
    xSemaphoreGive(s_lock);
    return n;
}

user_err_t user_store_add(const char *name, const char *pass, user_role_t role, bool tx, user_info_t *out)
{
    if (!s_db) return USER_ERR_STORAGE;
    begin();
    int slot = -1;
    const user_err_t err = user_db_add(s_db, rnd, name, pass, role, tx, &slot);
    if (err == USER_OK && out) info_of(&s_db->u[slot], out);
    return end(err);
}

user_err_t user_store_setup(const char *name, const char *pass, user_info_t *out)
{
    if (!s_db) return USER_ERR_STORAGE;
    begin();
    int slot = -1;
    const user_err_t err = user_db_count(s_db) ? USER_ERR_SETUP
                                               : user_db_add(s_db, rnd, name, pass, USER_ROLE_ADMIN, true, &slot);
    if (err == USER_OK && out) info_of(&s_db->u[slot], out);
    if (err == USER_OK) ESP_LOGW(TAG, "First admin account \"%s\" created", name);
    return end(err);
}

user_err_t user_store_edit(uint32_t id, user_role_t role, int tx, const char *pass)
{
    if (!s_db) return USER_ERR_STORAGE;
    begin();
    const int slot = user_db_find_id(s_db, id);
    user_err_t err = slot < 0 ? USER_ERR_NOT_FOUND : USER_OK;
    if (err == USER_OK && pass && !user_db_pass_valid(pass)) err = USER_ERR_PASS;   // before any change
    if (err == USER_OK && (role != USER_ROLE_NONE || tx >= 0)) {
        err = user_db_set_role(s_db, slot, role != USER_ROLE_NONE ? role : (user_role_t)s_db->u[slot].role,
                               tx >= 0 ? tx != 0 : s_db->u[slot].tx);
    }
    if (err == USER_OK && pass) err = user_db_set_pass(s_db, rnd, slot, pass);
    return end(err);
}

user_err_t user_store_delete(uint32_t id)
{
    if (!s_db) return USER_ERR_STORAGE;
    begin();
    const int slot = user_db_find_id(s_db, id);
    return end(slot < 0 ? USER_ERR_NOT_FOUND : user_db_delete(s_db, slot));
}

user_err_t user_store_new_token(uint32_t id, char token[USER_TOKEN_LEN + 1])
{
    if (!s_db) return USER_ERR_STORAGE;
    begin();
    const int slot = user_db_find_id(s_db, id);
    const user_err_t err = end(slot < 0 ? USER_ERR_NOT_FOUND : user_db_new_token(s_db, rnd, slot, token));
    if (err != USER_OK) memset(token, 0, USER_TOKEN_LEN + 1);
    return err;
}

user_err_t user_store_clear_token(uint32_t id)
{
    if (!s_db) return USER_ERR_STORAGE;
    begin();
    const int slot = user_db_find_id(s_db, id);
    return end(slot < 0 ? USER_ERR_NOT_FOUND : user_db_clear_token(s_db, slot));
}

user_err_t user_store_change_own(uint32_t id, const char *old_pass, const char *new_pass)
{
    if (!s_db) return USER_ERR_STORAGE;
    begin();
    const int slot = user_db_find_id(s_db, id);
    user_err_t err = slot < 0 ? USER_ERR_NOT_FOUND : USER_OK;
    if (err == USER_OK && user_db_verify(s_db, s_db->u[slot].name, old_pass) != slot) err = USER_ERR_PASS;
    if (err == USER_OK) err = user_db_set_pass(s_db, rnd, slot, new_pass);
    return end(err);
}

user_err_t user_store_reset_admin(const char *name, const char *pass, char name_out[USER_NAME_MAX + 1])
{
    if (!s_db) return USER_ERR_STORAGE;
    begin();
    user_err_t err;
    int slot = -1;
    if (user_db_count(s_db) == 0) {
        err = user_db_add(s_db, rnd, name && name[0] ? name : "admin", pass, USER_ROLE_ADMIN, true, &slot);
    } else {
        if (name && name[0]) {
            slot = user_db_find_name(s_db, name);
        } else {
            for (int i = 0; i < USER_DB_MAX && slot < 0; i++) {
                if (s_db->u[i].id && s_db->u[i].role == USER_ROLE_ADMIN) slot = i;
            }
        }
        err = slot < 0 || s_db->u[slot].role != USER_ROLE_ADMIN ? USER_ERR_NOT_FOUND
                                                                : user_db_set_pass(s_db, rnd, slot, pass);
    }
    if (err == USER_OK) strlcpy(name_out, s_db->u[slot].name, USER_NAME_MAX + 1);
    return end(err);
}
