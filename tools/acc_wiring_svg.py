#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-only
# Draws docs/acc-wiring.svg (FTDX10 ACC socket to ESP32-S3). The PNG is a screenshot of it.
rows = {1:("—","nc"),2:("GND","gnd"),3:("DATA1","opt"),4:("DATA2","sig"),5:("CLOCK","sig"),6:("CS","sig"),
        7:("—","nc"),8:("+13.8 V","pwr"),9:("PTT","nc"),10:("—","nc"),11:("CNT RX","cnt"),12:("CNT TX","cnt"),13:("—","nc")}
gpio = {2:"GND",3:"GPIO14",4:"GPIO11",5:"GPIO10",6:"GPIO13",11:"GPIO39",12:"GPIO38"}
role = {3:"(not used by firmware)",4:"SPI data in",5:"SPI clock in",6:"SPI chip select in",11:"",12:""}
C = dict(ink="#16202b",mute="#5b6570",sig="#0b63c4",gnd="#16202b",red="#c8231e",pwr="#d06b00",opt="#8a939c",cnt="#6a3fb5",panel="#f3f5f7",line="#c9d0d6")
y = lambda n: 150 + (n-1)*40
o=[]
a=o.append
a('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 860" font-family="Segoe UI,Roboto,Helvetica,Arial,sans-serif" font-size="15">')
a('<rect width="1200" height="860" fill="#ffffff"/>')
a(f'<text x="40" y="48" font-size="26" font-weight="700" fill="{C["ink"]}">FTDX10 ACC socket → ESP32-S3: scope / waterfall wiring</text>')
a(f'<text x="40" y="76" fill="{C["mute"]}">FTDX10 / FTX-1 Network Remote · each signal through a 470 Ω resistor, ground direct · all ESP32 pins are inputs only</text>')
# ACC block
a(f'<rect x="40" y="105" width="270" height="560" rx="10" fill="{C["panel"]}" stroke="{C["line"]}"/>')
a(f'<text x="58" y="132" font-weight="700" fill="{C["ink"]}">FTDX10  ACC  (rear panel)</text>')
for n,(name,k) in rows.items():
    yy=y(n); col={"nc":C["red"],"pwr":C["pwr"],"opt":C["opt"],"cnt":C["cnt"],"gnd":C["gnd"],"sig":C["sig"]}[k]
    a(f'<circle cx="74" cy="{yy}" r="14" fill="#fff" stroke="{col}" stroke-width="2"/>')
    a(f'<text x="74" y="{yy+5}" text-anchor="middle" font-weight="700" fill="{col}">{n}</text>')
    a(f'<text x="100" y="{yy+5}" fill="{C["ink"] if k!="nc" else C["red"]}" font-weight="{600 if k in ("sig","gnd","cnt") else 400}">{name}</text>')
    a(f'<circle cx="310" cy="{yy}" r="4" fill="{col}"/>')
    if k=="nc":
        a(f'<path d="M318 {yy-7}l14 14M332 {yy-7}l-14 14" stroke="{C["red"]}" stroke-width="2.5"/>')
        a(f'<text x="342" y="{yy+5}" fill="{C["red"]}" font-size="14">do not connect</text>')
    if k=="pwr":
        a(f'<line x1="310" y1="{yy}" x2="350" y2="{yy}" stroke="{C["pwr"]}" stroke-width="2.5"/>')
        a(f'<text x="358" y="{yy-3}" fill="{C["pwr"]}" font-size="14" font-weight="600">never to the board directly</text>')
        a(f'<text x="358" y="{yy+14}" fill="{C["pwr"]}" font-size="13">optional: fuse + 5 V switching converter → board 5V (docs/acc-power.md)</text>')
# ESP block
a(f'<rect x="850" y="105" width="310" height="560" rx="10" fill="#1d2733"/>')
a('<text x="870" y="132" font-weight="700" fill="#fff">ESP32-S3-DevKitC-1</text>')
a('<text x="870" y="151" fill="#a9b6c3" font-size="13">N16R8 recommended (Freenove FNK0099 OK)</text>')
for n,g in gpio.items():
    yy=y(n); k=rows[n][1]; col={"opt":C["opt"],"cnt":C["cnt"],"gnd":C["gnd"],"sig":C["sig"]}[k]
    dash=' stroke-dasharray="7 6"' if k=="opt" else ''
    if n==2:
        a(f'<line x1="310" y1="{yy}" x2="850" y2="{yy}" stroke="{C["gnd"]}" stroke-width="3"/>')
        a(f'<text x="580" y="{yy-8}" text-anchor="middle" fill="{C["ink"]}" font-size="13">direct, no resistor</text>')
    else:
        a(f'<line x1="310" y1="{yy}" x2="545" y2="{yy}" stroke="{col}" stroke-width="2.5"{dash}/>')
        a(f'<rect x="545" y="{yy-10}" width="70" height="20" rx="3" fill="#fff" stroke="{col}" stroke-width="2.5"{dash}/>')
        a(f'<text x="580" y="{yy-15}" text-anchor="middle" fill="{col}" font-size="13" font-weight="600">470 Ω</text>')
        a(f'<line x1="615" y1="{yy}" x2="850" y2="{yy}" stroke="{col}" stroke-width="2.5"{dash}/>')
    a(f'<circle cx="850" cy="{yy}" r="5" fill="{col if k!="gnd" else "#fff"}" stroke="#fff" stroke-width="1.5"/>')
    a(f'<text x="868" y="{yy+5}" fill="#fff" font-weight="700">{g}</text>')
    if role.get(n): a(f'<text x="952" y="{yy+5}" fill="#a9b6c3" font-size="13">{role[n]}</text>')
# jumper 38-39
y11,y12=y(11),y(12)
a(f'<circle cx="760" cy="{y11}" r="5" fill="{C["cnt"]}"/><circle cx="760" cy="{y12}" r="5" fill="{C["cnt"]}"/>')
a(f'<line x1="760" y1="{y11}" x2="760" y2="{y12}" stroke="{C["cnt"]}" stroke-width="4"/>')
a(f'<text x="770" y="{y11+26}" fill="{C["cnt"]}" font-size="13" font-weight="700">link</text>')
a(f'<text x="952" y="{y11+5}" fill="#a9b6c3" font-size="13">GPIO38–39 linked:</text>')
a(f'<text x="952" y="{y12+5}" fill="#a9b6c3" font-size="13">radio sees its "alive"</text>')
# USB ports at bottom of ESP
for i,(lab,sub) in enumerate([("USB-OTG","to radio USB: CAT + audio"),("USB-UART","5 V USB charger (power)")]):
    x=880+i*140
    a(f'<rect x="{x}" y="652" width="110" height="26" rx="5" fill="#cfd8e0" stroke="#1d2733" stroke-width="2"/>')
    a(f'<text x="{x+55}" y="670" text-anchor="middle" font-size="13" font-weight="700" fill="{C["ink"]}">{lab}</text>')
    a(f'<line x1="{x+55}" y1="678" x2="{x+55}" y2="712" stroke="{C["ink"]}" stroke-width="3"/>')
    a(f'<text x="{x+55}" y="730" text-anchor="middle" font-size="13" fill="{C["ink"]}">{sub.split(":")[0] if ":" in sub else sub}</text>')
    if ":" in sub: a(f'<text x="{x+55}" y="747" text-anchor="middle" font-size="13" fill="{C["mute"]}">{sub.split(": ")[1]}</text>')
# legend / notes
notes=[("sig","Scope SPI: radio clocks it out, 25 frames/s (SPI mode 2)"),
       ("cnt","CNT RX / TX looped back through 2 × 470 Ω"),
       ("opt","DATA1: wired as on mm5agm's board, optional"),
       ("red","Pins 1, 7, 9 (PTT), 10, 13: never to the board")]
for i,(k,t) in enumerate(notes):
    yy=712+i*24
    a(f'<line x1="40" y1="{yy}" x2="72" y2="{yy}" stroke="{C[k]}" stroke-width="3"{" stroke-dasharray=\"7 6\"" if k=="opt" else ""}/>')
    a(f'<text x="82" y="{yy+5}" fill="{C["ink"]}" font-size="14">{t}</text>')
a(f'<text x="40" y="828" fill="{C["mute"]}" font-size="13">Pin positions on the socket: check the ACC drawing in the FTDX10 manual. Plug / unplug only with the radio\'s power supply off.</text>')
a(f'<text x="40" y="848" fill="{C["mute"]}" font-size="13">github.com/Eugen68/FTDX10_FTX-1_Network_Remote · use at your own risk</text>')
a('</svg>')
open(__import__("os").path.join(__import__("os").path.dirname(__file__), "..", "docs", "acc-wiring.svg"),"w").write("\n".join(o))
