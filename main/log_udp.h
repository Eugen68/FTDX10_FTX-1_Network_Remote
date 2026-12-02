/* SPDX-License-Identifier: GPL-3.0-only */
#pragma once

/*
 * Each FT8 QSO stored in the log is also sent as one UDP datagram (its ADIF record) to a PC set in the serial
 * menu: a Log4OM "UDP inbound" connection of type ADIF_MESSAGE logs it, as with GridTracker or JTAlert.
 * Send-only (no listening port), off while no IP is set.
 */

/** Send one ADIF record ("<CALL:5>... <EOR>\n") to the configured address; does nothing when it is off. */
void log_udp_send(const char *record);
