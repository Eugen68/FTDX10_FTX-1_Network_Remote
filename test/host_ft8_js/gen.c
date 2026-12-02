/* SPDX-License-Identifier: GPL-3.0-only */
// Print the 79 FT8 tones of each message on the command line (the board's packer, main/ft8_wave.c),
// one line per message, for the browser decoder test.
#include <stdio.h>
#include "ft8_wave.h"

int main(int argc, char **argv)
{
    for (int i = 1; i < argc; ++i) {
        uint8_t tones[FT8_TX_SYMBOLS];
        if (!ft8_wave_pack(argv[i], tones)) {
            fprintf(stderr, "cannot pack: %s\n", argv[i]);
            return 1;
        }
        for (unsigned k = 0; k < FT8_TX_SYMBOLS; ++k) printf("%u%c", tones[k], k + 1 < FT8_TX_SYMBOLS ? ' ' : '\n');
    }
    return 0;
}
