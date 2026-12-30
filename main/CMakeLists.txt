# Self-signed TLS certificate for the HTTPS server.
# Generated at configure time into the build directory (already git-ignored), so the private
# key can never be committed. Note: `idf.py fullclean` / `set-target` removes it and the next
# build issues a new certificate, so the browser warning has to be accepted again.
# Use a new directory so an existing build cannot reuse the old host certificate.
set(CERT_DIR "${CMAKE_BINARY_DIR}/certs/network_remote")
set(CERT_FILE "${CERT_DIR}/servercert.pem")
set(KEY_FILE "${CERT_DIR}/prvtkey.pem")

if(NOT EXISTS "${CERT_FILE}" OR NOT EXISTS "${KEY_FILE}")
    find_program(OPENSSL_EXECUTABLE openssl)
    if(NOT OPENSSL_EXECUTABLE)
        message(FATAL_ERROR "openssl was not found. Install it to generate the self-signed certificate.")
    endif()
    file(MAKE_DIRECTORY "${CERT_DIR}")
    message(STATUS "Generating self-signed certificate in ${CERT_DIR}")
    execute_process(
        COMMAND ${OPENSSL_EXECUTABLE} req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes
                -keyout "${KEY_FILE}" -out "${CERT_FILE}" -days 730
                -subj "/O=FTDX10 FTX-1 Network Remote/CN=trx-remote.local"
                -addext "subjectAltName=DNS:trx-remote.local,DNS:trx-remote,DNS:ftx-1c.local"
        RESULT_VARIABLE cert_result
        ERROR_VARIABLE cert_error)
    if(NOT cert_result EQUAL 0)
        message(FATAL_ERROR "Certificate generation failed: ${cert_error}")
    endif()
    file(CHMOD "${KEY_FILE}" PERMISSIONS OWNER_READ OWNER_WRITE)
endif()

idf_component_register(SRCS "web_auth.c" "console_menu.c" "app_config.c" "ui_prefs.c" "qso_adif.c" "qso_log.c" "log_udp.c" "net_cfg.c" "conn_list.c" "board_log.c" "reset_info.c" "main.c" "usb_audio.c" "rx_ring.c" "rx_hub.c" "tci_proto.c" "tci.c" "wifi_sta.c" "web_server.c" "https_identity.c" "tls_gate.c" "ota.c" "cat.c" "cat_tuner.c" "cat_cdc_trace.c" "rigctld.c" "rigctl_protocol.c" "yaesu_catd.c" "yaesu_cat_protocol.c" "tx.c" "cw_key.c" "cw_sched.c" "cw_cfg.c" "tx_swr.c" "tx_tone.c" "tx_voice.c" "ft8_wave.c" "ft8_tx.c" "acc_scope.c" "acc_frame.c" "acc_web.c" "adpcm.c" "http_chunk.c" "tcp_queue.c" "build_info.c"
                    INCLUDE_DIRS "."
                    PRIV_REQUIRES ft8_lib esp-tls esp_wifi esp_netif esp_event nvs_flash esp_https_server espressif__mdns lwip
                                  app_update esp_app_format mbedtls esp_timer espressif__usb espressif__usb_host_cdc_acm
                                  esp_driver_usb_serial_jtag esp_driver_uart esp_driver_gpio esp_driver_spi esp_ringbuf fatfs wear_levelling
                    EMBED_TXTFILES "tx_mic.js" "map.html" "${CERT_FILE}" "${KEY_FILE}"
                    )
# reset_info.c keeps a crash's reason and backtrace in RTC memory for the next boot (the COM port may speak CAT)
target_link_libraries(${COMPONENT_LIB} INTERFACE "-Wl,--wrap=esp_panic_handler")
# tls_gate.c: a connection that sends no ClientHello is closed after a short wait, not the 3 s handshake timeout
target_link_libraries(${COMPONENT_LIB} INTERFACE "-Wl,--wrap=esp_tls_server_session_create")

# Gzipped copies of the pages, sent to browsers that accept gzip (all current ones): the page is about
# 3.6 times smaller over Wi-Fi or a VPN. Python ships with ESP-IDF, so this works on every build host.
if(NOT CMAKE_BUILD_EARLY_EXPANSION)
    idf_build_get_property(python PYTHON)
    # The main page is kept in parts (web/: page, style, scripts, workers) and assembled here into one
    # index.html, embedded as before (_binary_index_html_start).
    file(GLOB_RECURSE web_parts CONFIGURE_DEPENDS "${CMAKE_CURRENT_LIST_DIR}/web/*")
    set(index_html "${CMAKE_CURRENT_BINARY_DIR}/index.html")
    add_custom_command(OUTPUT "${index_html}"
        COMMAND "${python}" "${CMAKE_CURRENT_LIST_DIR}/../tools/build_page.py" "${CMAKE_CURRENT_LIST_DIR}/web/index.html" "${index_html}"
        DEPENDS ${web_parts} "${CMAKE_CURRENT_LIST_DIR}/../tools/build_page.py"
        VERBATIM)
    set_property(DIRECTORY "${CMAKE_CURRENT_LIST_DIR}" APPEND PROPERTY ADDITIONAL_CLEAN_FILES "${index_html}")
    target_add_binary_data(${COMPONENT_LIB} "${index_html}" TEXT)
    set(page_src_index.html "${index_html}")
    set(page_src_map.html "${CMAKE_CURRENT_LIST_DIR}/map.html")
    set(page_src_acc_web.html "${CMAKE_CURRENT_LIST_DIR}/acc_web.html")
    # The FT8 decoder (ft8-rs in WebAssembly, tools/ft8_wasm/build.sh) is only ever sent gzipped
    set(ft8_wasm_gz "${CMAKE_CURRENT_BINARY_DIR}/ft8.wasm.gz")
    add_custom_command(OUTPUT "${ft8_wasm_gz}"
        COMMAND "${python}" "${CMAKE_CURRENT_LIST_DIR}/../tools/gzip_file.py" "${CMAKE_CURRENT_LIST_DIR}/ft8.wasm" "${ft8_wasm_gz}"
        DEPENDS "${CMAKE_CURRENT_LIST_DIR}/ft8.wasm" "${CMAKE_CURRENT_LIST_DIR}/../tools/gzip_file.py"
        VERBATIM)
    set_property(DIRECTORY "${CMAKE_CURRENT_LIST_DIR}" APPEND PROPERTY ADDITIONAL_CLEAN_FILES "${ft8_wasm_gz}")
    target_add_binary_data(${COMPONENT_LIB} "${ft8_wasm_gz}" BINARY)
    foreach(page index.html map.html acc_web.html)
        set(gz "${CMAKE_CURRENT_BINARY_DIR}/${page}.gz")
        add_custom_command(OUTPUT "${gz}"
            COMMAND "${python}" "${CMAKE_CURRENT_LIST_DIR}/../tools/gzip_file.py" "${page_src_${page}}" "${gz}"
            DEPENDS "${page_src_${page}}" "${CMAKE_CURRENT_LIST_DIR}/../tools/gzip_file.py"
            VERBATIM)
        set_property(DIRECTORY "${CMAKE_CURRENT_LIST_DIR}" APPEND PROPERTY ADDITIONAL_CLEAN_FILES "${gz}")
        target_add_binary_data(${COMPONENT_LIB} "${gz}" BINARY)
    endforeach()
endif()

# build_info.c carries __DATE__ / __TIME__; force it to be recompiled whenever any other source
# or embedded page changes, so the build time shown in the GUI is always current.
# (set_source_files_properties is not scriptable, so skip it during IDF's requirements scan.)
if(NOT CMAKE_BUILD_EARLY_EXPANSION)
    # Base the validity dates on UTC at configure time without requiring a device clock.
    string(TIMESTAMP HTTPS_CERT_YEAR "%Y" UTC)
    string(TIMESTAMP HTTPS_CERT_MONTH "%m" UTC)
    string(TIMESTAMP HTTPS_CERT_DAY "%d" UTC)
    math(EXPR HTTPS_CERT_EXPIRY_YEAR "${HTTPS_CERT_YEAR} + 10")
    set(HTTPS_CERT_EXPIRY_DAY "${HTTPS_CERT_DAY}")
    if(HTTPS_CERT_MONTH STREQUAL "02" AND HTTPS_CERT_DAY STREQUAL "29")
        set(HTTPS_CERT_EXPIRY_DAY "28")
    endif()
    set_property(SOURCE https_identity.c APPEND PROPERTY COMPILE_DEFINITIONS
        HTTPS_CERT_NOT_BEFORE="${HTTPS_CERT_YEAR}${HTTPS_CERT_MONTH}${HTTPS_CERT_DAY}000000"
        HTTPS_CERT_NOT_AFTER="${HTTPS_CERT_EXPIRY_YEAR}${HTTPS_CERT_MONTH}${HTTPS_CERT_EXPIRY_DAY}000000")
    # Redirect the managed UAC component's ring calls only. The application
    # provides an explicit PSRAM backing store for the 16 KiB TX ring.
    idf_component_get_property(uac_target espressif__usb_host_uac COMPONENT_LIB)
    target_sources(${uac_target} PRIVATE
        "${CMAKE_CURRENT_LIST_DIR}/uac_ringbuffer.c"
        "${CMAKE_CURRENT_LIST_DIR}/uac_tx_transfer.c")
    target_compile_definitions(${uac_target} PRIVATE
        xRingbufferCreate=ftx_uac_ring_create
        vRingbufferDelete=ftx_uac_ring_delete
        usb_host_transfer_submit=ftx_uac_transfer_submit)

    idf_component_get_property(cdc_target espressif__usb_host_cdc_acm COMPONENT_LIB)
    target_compile_definitions(${cdc_target} PRIVATE usb_host_transfer_submit=ftx_cat_cdc_submit)

    file(GLOB BUILD_STAMP_DEPS "${CMAKE_CURRENT_LIST_DIR}/*.c" "${CMAKE_CURRENT_LIST_DIR}/*.h"
                               "${CMAKE_CURRENT_LIST_DIR}/*.html" "${CMAKE_CURRENT_LIST_DIR}/*.js"
                               "${CMAKE_CURRENT_LIST_DIR}/*.wasm")
    # The page's parts too: the page's ETag is the version plus this build time
    file(GLOB_RECURSE BUILD_STAMP_WEB "${CMAKE_CURRENT_LIST_DIR}/web/*")
    list(APPEND BUILD_STAMP_DEPS ${BUILD_STAMP_WEB})
    list(REMOVE_ITEM BUILD_STAMP_DEPS "${CMAKE_CURRENT_LIST_DIR}/build_info.c")
    set_source_files_properties("${CMAKE_CURRENT_LIST_DIR}/build_info.c"
                                PROPERTIES OBJECT_DEPENDS "${BUILD_STAMP_DEPS}")
endif()
