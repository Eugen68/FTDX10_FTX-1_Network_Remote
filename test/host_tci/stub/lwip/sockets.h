/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once
// The test's own getpeername and close (test_tci_server.c), not the host's
#include <sys/socket.h>
#include <netinet/in.h>
#define getpeername test_getpeername
#define close test_close
int test_getpeername(int fd, struct sockaddr *addr, socklen_t *len);
int test_close(int fd);
