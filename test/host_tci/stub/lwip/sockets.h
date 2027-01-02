/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once
// The test's own getpeername and close (test_tci_server.c), not the host's
#include <sys/socket.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#define getpeername test_getpeername
#define close test_close
#define send test_send
#define setsockopt test_setsockopt
int test_getpeername(int fd, struct sockaddr *addr, socklen_t *len);
int test_close(int fd);
ssize_t test_send(int fd, const void *data, size_t len, int flags);
int test_setsockopt(int fd, int level, int name, const void *value, socklen_t len);
