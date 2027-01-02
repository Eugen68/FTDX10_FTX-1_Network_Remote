#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-only
# Records the board's TCI receive audio for a few seconds, as JTDX reads it (48 kHz float32 stereo, left channel),
# into tci_record.wav, and prints per-second level and block timing. Python 3 only, no packages.
# Usage: python tci_record.py 192.168.55.54 [port] [seconds]
import base64, math, os, socket, struct, sys, time, wave

host = sys.argv[1] if len(sys.argv) > 1 else "192.168.55.54"
port = int(sys.argv[2]) if len(sys.argv) > 2 else 40001
seconds = float(sys.argv[3]) if len(sys.argv) > 3 else 20

s = socket.create_connection((host, port), timeout=5)
key = base64.b64encode(os.urandom(16)).decode()
s.sendall(("GET / HTTP/1.1\r\nHost: %s:%d\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
           "Sec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n\r\n" % (host, port, key)).encode())
buf = b""
while b"\r\n\r\n" not in buf:
    buf += s.recv(4096)
head, buf = buf.split(b"\r\n\r\n", 1)
if b" 101 " not in head.split(b"\r\n")[0]:
    sys.exit("No WebSocket: " + head.decode(errors="replace"))

def send_text(t):
    data = t.encode()
    mask = os.urandom(4)
    hdr = bytes([0x81, 0x80 | len(data)]) + mask
    s.sendall(hdr + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

def read_exact(n):
    global buf
    while len(buf) < n:
        chunk = s.recv(65536)
        if not chunk:
            raise EOFError
        buf += chunk
    out, buf = buf[:n], buf[n:]
    return out

def read_frame():
    b0, b1 = read_exact(2)
    n = b1 & 0x7F
    if n == 126:
        n = struct.unpack(">H", read_exact(2))[0]
    elif n == 127:
        n = struct.unpack(">Q", read_exact(8))[0]
    return b0 & 0x0F, read_exact(n)

send_text("audio_start:0;")
samples = []
texts = []
blocks = 0
last_t = None
max_gap = 0.0
per_sec = {}
t0 = time.time()
s.settimeout(3)
while time.time() - t0 < seconds:
    op, payload = read_frame()
    if op == 1:
        texts.append(payload.decode(errors="replace"))
        continue
    if op != 2 or len(payload) < 64:
        continue
    rx, rate, fmt, codec, crc, length, typ, ch = struct.unpack("<8I", payload[:32])
    if typ != 1:
        continue
    now = time.time()
    if last_t is not None:
        max_gap = max(max_gap, now - last_t)
        if now - last_t > 0.2:
            print("gap of %.0f ms before the block at %.1f s" % ((now - last_t) * 1000, now - t0))
    last_t = now
    blocks += 1
    if blocks == 1:
        print("first block: rate %d format %d length %d type %d channels %d bytes %d" % (rate, fmt, length, typ, ch, len(payload)))
    vals = struct.unpack("<%df" % length, payload[64:64 + 4 * length]) if fmt == 3 else ()
    left = vals[0::2] if ch == 2 else vals
    samples.extend(left)
    sec = int(now - t0)
    acc = per_sec.setdefault(sec, [0.0, 0, 0.0])
    for v in left:
        acc[0] += v * v
        acc[2] = max(acc[2], abs(v))
    acc[1] += len(left)
s.close()

print("blocks %d, left samples %d (%.2f s of audio in %.2f s), longest gap between blocks %.0f ms"
      % (blocks, len(samples), len(samples) / 48000.0, time.time() - t0, max_gap * 1000))
for sec in sorted(per_sec):
    e, n, peak = per_sec[sec]
    rms = math.sqrt(e / n) if n else 0
    db = 20 * math.log10(rms * 32767) if rms > 0 else 0
    print("second %2d: %6d samples, level %5.1f dB (WSJT-X scale), peak %.3f" % (sec, n, db, peak))
with wave.open("tci_record.wav", "wb") as w:
    w.setnchannels(1)
    w.setsampwidth(2)
    w.setframerate(48000)
    w.writeframes(b"".join(struct.pack("<h", max(-32768, min(32767, int(v * 32767)))) for v in samples))
print("wrote tci_record.wav")
print("text from the board:", " ".join(texts)[:600])
