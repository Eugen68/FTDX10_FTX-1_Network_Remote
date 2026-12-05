/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once

/**
 * Bytes written to a TCP socket that the peer has not acknowledged yet (queued or in flight), read in the TCP/IP
 * thread. -1 if the socket is not a connected TCP socket.
 */
int tcp_queue_bytes(int fd);
