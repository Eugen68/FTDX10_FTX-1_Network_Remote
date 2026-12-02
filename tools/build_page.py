# SPDX-License-Identifier: GPL-3.0-only
"""Assemble a web page from its parts, used by main/CMakeLists.txt and the host tests.

A line that is only  <!-- #include path -->  is replaced by that file (path relative to the template),
without the part's own first line when that is its SPDX licence comment.
The parts are kept apart so that changes to different areas do not conflict; the browser still gets one page.
Usage: build_page.py <template> <output | ->
"""
import os
import re
import sys

INCLUDE = re.compile(r'^[ \t]*<!-- #include (\S+) -->[ \t]*\n?$')


def assemble(template):
    base = os.path.dirname(os.path.abspath(template))
    out = []
    with open(template, encoding='utf-8', newline='') as f:
        for line in f:
            m = INCLUDE.match(line)
            if not m:
                out.append(line)
                continue
            with open(os.path.join(base, m.group(1)), encoding='utf-8', newline='') as part:
                text = part.read()
            first, _, rest = text.partition('\n')
            if 'SPDX-License-Identifier' in first:
                text = rest
            if text and not text.endswith('\n'):
                text += '\n'
            out.append(text)
    return ''.join(out)


if __name__ == '__main__':
    page = assemble(sys.argv[1]).encode('utf-8')
    if sys.argv[2] == '-':
        sys.stdout.buffer.write(page)
    else:
        with open(sys.argv[2], 'wb') as f:
            f.write(page)
