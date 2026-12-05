/* SPDX-License-Identifier: GPL-3.0-only */
// How much of a socket's send buffer is still waiting for the peer. lwIP has no per-socket SIOCOUTQ; the TCP
// control block's free send space tells it. Read in the TCP/IP thread (core locking is off), where the
// control block cannot be freed under us.
#include "lwip/opt.h"
#include "lwip/api.h"
#include "lwip/tcp.h"
#include "lwip/priv/tcpip_priv.h"
#include "lwip/priv/sockets_priv.h"
#include "tcp_queue.h"

typedef struct {
    struct tcpip_api_call_data call;
    int fd;
    int queued;
} queue_msg_t;

static err_t read_queue(struct tcpip_api_call_data *call)
{
    queue_msg_t *m = (queue_msg_t *)call;
    struct lwip_sock *sock = lwip_socket_dbg_get_socket(m->fd);
    m->queued = -1;
    if (sock && sock->conn && NETCONNTYPE_GROUP(netconn_type(sock->conn)) == NETCONN_TCP && sock->conn->pcb.tcp) {
        m->queued = (int)TCP_SND_BUF - (int)tcp_sndbuf(sock->conn->pcb.tcp);
    }
    return ERR_OK;
}

int tcp_queue_bytes(int fd)
{
    queue_msg_t m = {.fd = fd, .queued = -1};
    if (tcpip_api_call(read_queue, &m.call) != ERR_OK) return -1;
    return m.queued;
}
