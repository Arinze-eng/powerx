"""Synchronous, transactional tools for persisted editor snapshots.

The embedded catalogue is a compact snapshot of frontend/public/components-metadata.json
and BOARD_KIND_LABELS; frontend-only injected custom chips/pro boards are intentionally
not supported. No JavaScript runtime or DOM is used. Pin geometry is deliberately
restricted to trusted, explicit sources; unknown pins fail instead of inventing positions.
"""
from __future__ import annotations

import copy
import json
import heapq
import math
import re
import uuid
from pathlib import Path
from typing import Any

_CATALOGUE = json.loads('[{"id":"diode-rectifier-10a","name":"10A Rectifier Diode","category":"analog","description":"High-current axial rectifier diode. The SPICE model uses a forward diode with a 1 V nominal drop and 10 A-class reverse-voltage behavior; it is suitable for power-rail rectification and flyback paths.","properties":[],"defaultValues":{},"pinCount":2,"ratings":{"kind":"diode","vMax":1000,"iMax":10,"source":"Fritzing Rectifier Diode 10A part; generic 10 A axial rectifier representation."},"tags":["diode","rectifier","power","10a","protection","flyback"]},{"id":"current-shunt-10m","name":"10m\\u03a9 Current Shunt","category":"analog","description":"Low-ohmic current-sense resistor for measuring power-rail current. The resistance is editable and defaults to 10 m\\u03a9.","properties":[{"name":"resistance","type":"string","defaultValue":"10m","control":"text","description":"Shunt resistance (ohm)"}],"defaultValues":{"resistance":"10m"},"pinCount":2,"tags":["shunt","current sense","current sensor","resistor","power","measurement","10m"]},{"id":"battery-12v-sla","name":"12 V lead-acid battery (SLA)","category":"analog","description":"12 V sealed lead-acid battery, 6 cells at 2 V. Holds 12 V on its + terminal behind 0.05 ohm of internal resistance; a plateau model, not a charge or discharge curve.","properties":[],"defaultValues":{},"pinCount":2,"tags":["battery","lead-acid","sla","power","analog","12v"]},{"id":"diode-1n4007","name":"1N4007 (1 kV Rectifier)","category":"analog","description":"1 A / 1000 V silicon rectifier diode. Mains bridge rectifiers, back-EMF protection.","properties":[],"defaultValues":{},"pinCount":2,"tags":["diode","1n4007","rectifier","power","analog"]},{"id":"diode-1n4148","name":"1N4148 (Small-Signal Diode)","category":"analog","description":"Small-signal silicon diode. Fast switching, low capacitance. Go-to for logic-level protection.","properties":[],"defaultValues":{},"pinCount":2,"tags":["diode","1n4148","small-signal","analog"]},{"id":"zener-1n4733","name":"1N4733 (5.1 V Zener)","category":"analog","description":"5.1 V Zener diode, 1 W. Voltage reference / regulator / ESD clamp.","properties":[],"defaultValues":{},"pinCount":2,"tags":["diode","zener","1n4733","5.1v","regulator","analog"]},{"id":"diode-1n5817","name":"1N5817 (Schottky 20V)","category":"analog","description":"Schottky diode, 1 A / 20 V. Vf \\u2264 0.45 V at 1 A (0.32 V at 0.1 A). Used in low-drop rectification and reverse-polarity protection.","properties":[],"defaultValues":{},"pinCount":2,"tags":["diode","schottky","1n5817","low-drop","analog"]},{"id":"diode-1n5819","name":"1N5819 (Schottky 40V)","category":"analog","description":"Schottky diode, 1 A / 40 V. Higher breakdown than 1N5817, same low Vf.","properties":[],"defaultValues":{},"pinCount":2,"tags":["diode","schottky","1n5819","low-drop","analog"]},{"id":"battery-24v-sla","name":"24 V lead-acid battery (SLA)","category":"analog","description":"24 V sealed lead-acid battery, 12 cells at 2 V. Holds 24 V on its + terminal behind 0.10 ohm of internal resistance; a plateau model, not a charge or discharge curve.","properties":[],"defaultValues":{},"pinCount":2,"tags":["battery","lead-acid","sla","power","analog","24v"]},{"id":"bjt-2n2222","name":"2N2222 (NPN BJT)","category":"analog","description":"General-purpose NPN bipolar transistor. The go-to part for low-power switching and small-signal amplification.","properties":[],"defaultValues":{},"pinCount":3,"ratings":{"kind":"npn","vMax":40,"iMax":0.6,"pMax":0.625,"source":"onsemi P2N2222A/D, Rev. 7 (January 2013), Maximum Ratings: VCEO 40 Vdc; IC 600 mAdc continuous; PD 625 mW at TA = 25 \\u00b0C (R\\u03b8JA 200 \\u00b0C/W)."},"tags":["transistor","bjt","npn","2n2222","analog"]},{"id":"bjt-2n3055","name":"2N3055 (NPN Power BJT)","category":"analog","description":"Power NPN bipolar transistor. 15A / 60V / 115W TO-3 package. Classic audio amp output stage.","properties":[{"name":"heatsink","type":"boolean","defaultValue":false,"control":"boolean","description":"Mounted on a heatsink: the power check holds the part to its P_D at a 25 \\u00b0C case instead of what it sheds in free air","label":"Heatsink"}],"defaultValues":{"heatsink":false},"pinCount":3,"ratings":{"kind":"npn","vMax":60,"iMax":15,"pMax":6,"pMaxHeatsink":115,"source":"onsemi 2N3055/D, Rev. 7 (October 2024), Maximum Ratings: VCEO 60 Vdc; IC 15 Adc continuous. PD in free air from TT Electronics 2N3055, Issue 3: 6 W at TA = 25 \\u00b0C (R\\u03b8JA 29.17 \\u00b0C/W); onsemi rates only 115 W at TC = 25 \\u00b0C, on an ideal heatsink."},"tags":["transistor","bjt","npn","power","2n3055","analog"]},{"id":"bjt-2n3906","name":"2N3906 (PNP BJT)","category":"analog","description":"General-purpose PNP bipolar transistor. Complement of the 2N3904/2N2222.","properties":[],"defaultValues":{},"pinCount":3,"ratings":{"kind":"pnp","vMax":40,"iMax":0.2,"pMax":0.625,"source":"onsemi 2N3906/D, Rev. 4 (February 2010), Maximum Ratings: VCEO 40 Vdc; IC 200 mAdc continuous; PD 625 mW at TA = 25 \\u00b0C (R\\u03b8JA 200 \\u00b0C/W)."},"tags":["transistor","bjt","pnp","2n3906","analog"]},{"id":"mosfet-2n7000","name":"2N7000 (N-MOSFET)","category":"analog","description":"Small-signal N-channel MOSFET, 60 V / 200 mA. VGS(th) 0.8-3 V, RDS(on) 1.8 \\u03a9 typ at VGS 4.5 V. Switches LEDs, buzzers and small relays from a 5 V pin; from a 3.3 V pin it is only partly on (about 4 \\u03a9, 0.2 A at most).","properties":[],"defaultValues":{},"pinCount":3,"ratings":{"kind":"nmos","vMax":60,"iMax":0.2,"iPulse":0.5,"pMax":0.4,"source":"onsemi NDS7002A/D (2N7000, 2N7002, NDS7002A), Rev. 11 (March 2025), Absolute Maximum Ratings: VDSS 60 V; ID 200 mA continuous, 500 mA pulsed; PD 400 mW at TA = 25 \\u00b0C (R\\u03b8JA 312.5 \\u00b0C/W)."},"tags":["transistor","mosfet","nmos","n-channel","logic-level","2n7000","analog"]},{"id":"battery-pack-4aaa","name":"4\\u00d7AAA Battery Pack (6V)","category":"analog","description":"Four AAA cells in series: about 6 V with 0.6 \\u03a9 of internal resistance. Wire + to the positive side of the load.","properties":[],"defaultValues":{},"pinCount":2,"tags":["battery","pack","bench","aaa","6v","power","source","cells"]},{"id":"battery-48v-sla","name":"48 V lead-acid battery (SLA)","category":"analog","description":"48 V sealed lead-acid battery, 24 cells at 2 V. Holds 48 V on its + terminal behind 0.20 ohm of internal resistance; a plateau model, not a charge or discharge curve.","properties":[],"defaultValues":{},"pinCount":2,"tags":["battery","lead-acid","sla","power","analog","48v"]},{"id":"opto-4n25","name":"4N25 (Optocoupler)","category":"analog","description":"Single-channel optocoupler with IR LED + phototransistor. CTR \\u2248 50%. Provides galvanic isolation between two circuits.","properties":[],"defaultValues":{},"pinCount":4,"tags":["optocoupler","optoisolator","4n25","isolation","analog"]},{"id":"zener-power-5v1","name":"5.1V Power Zener","category":"analog","description":"5.1 V shunt/reference Zener diode for rail clamps and simple over-voltage protection.","properties":[{"name":"voltage","type":"number","defaultValue":5.1,"control":"number","min":1,"max":100,"description":"Nominal breakdown voltage (V)"}],"defaultValues":{"voltage":5.1},"pinCount":2,"tags":["diode","zener","power","clamp","voltage reference","5.1v","protection"]},{"id":"fuse-5x20","name":"5\\u00d720 mm Fuse","category":"analog","description":"5\\u00d720 mm glass fuse. Modelled as a 50 m\\u03a9 conductor at its rating; the blow state is not modelled yet.","properties":[{"name":"rating","type":"string","defaultValue":"1","control":"select","options":["0.5","1","2","3","5","10"],"description":"Current rating (A)"}],"defaultValues":{"rating":"1"},"pinCount":2,"tags":["fuse","protection","overcurrent","glass","5x20","power"]},{"id":"reg-7805","name":"7805 (+5V Linear Regulator)","category":"analog","description":"Fixed +5V linear regulator, 1A, TO-220. Dropout \\u2248 2V. Classic MCU power supply.","properties":[],"defaultValues":{},"pinCount":3,"tags":["regulator","linear","78xx","7805","+5v","analog"]},{"id":"reg-7812","name":"7812 (+12V Linear Regulator)","category":"analog","description":"Fixed +12V linear regulator, 1A, TO-220. Dropout \\u2248 2V. Motor drivers, fan supplies.","properties":[],"defaultValues":{},"pinCount":3,"tags":["regulator","linear","78xx","7812","+12v","analog"]},{"id":"reg-7905","name":"7905 (\\u22125V Linear Regulator)","category":"analog","description":"Fixed \\u22125V linear regulator, 1A, TO-220. Negative-rail complement of the 7805.","properties":[],"defaultValues":{},"pinCount":3,"tags":["regulator","linear","79xx","7905","-5v","negative","analog"]},{"id":"battery-9v","name":"9V Battery","category":"analog","description":"PP3 / 6LR61 9V alkaline battery. Modelled as 9V DC with ~1.5\\u03a9 internal resistance.","properties":[],"defaultValues":{},"pinCount":2,"tags":["battery","source","9v","power","analog"]},{"id":"battery-aa","name":"AA Battery (1.5V)","category":"analog","description":"AA alkaline cell. 1.5V, low ESR (~0.15\\u03a9). Pair up for 3V/4.5V/6V packs.","properties":[],"defaultValues":{},"pinCount":2,"tags":["battery","source","aa","1.5v","analog"]},{"id":"current-sensor-acs712","name":"ACS712 Current Sensor","category":"analog","description":"Isolated Hall-effect current-sensor module primitive with IP+/IP\\u2212 power path, 5 V supply, and analog VOUT. The simulator uses a nominal 185 mV/A behavioural transfer and is not a substitute for isolation, bandwidth, or protection validation.","properties":[{"name":"sensitivity","type":"string","defaultValue":"185m","control":"text","description":"Sensitivity (V/A)"},{"name":"zeroCurrent","type":"string","defaultValue":"2.5","control":"text","description":"Output at zero current (V)"}],"defaultValues":{"sensitivity":"185m","zeroCurrent":"2.5"},"pinCount":5,"tags":["current sensor","acs712","hall","feedback","protection","inverter","power"]},{"id":"ic-acs714","name":"ACS714 Hall Current Sensor IC","category":"analog","description":"Hall-effect current sensor IC with isolated current path and analog voltage output. Educational model uses a 2.5 V zero-current output and 185 mV/A nominal sensitivity.","properties":[],"defaultValues":{},"pinCount":5,"tags":["ic","acs714","current-sensor","hall","analog","power"]},{"id":"ic-ams1117","name":"AMS1117 3.3V LDO IC","category":"analog","description":"Low-dropout 3.3 V linear regulator IC. Dedicated IC catalog entry for the AMS1117 SOT-223 convention; behavioral model includes approximately 1.2 V dropout.","properties":[],"defaultValues":{},"pinCount":3,"tags":["ic","ams1117","ldo","linear","regulator","3.3v","power","analog"]},{"id":"bjt-bc547","name":"BC547 (NPN BJT)","category":"analog","description":"Small-signal NPN bipolar transistor, European equivalent of 2N3904. High gain (~400).","properties":[],"defaultValues":{},"pinCount":3,"ratings":{"kind":"npn","vMax":45,"iMax":0.1,"pMax":0.625,"source":"onsemi BC546/D (BC546B, BC547A/B/C, BC548B/C), Rev. 8 (August 2021), Maximum Ratings: VCEO 45 Vdc (BC547); IC 100 mAdc continuous; PD 625 mW at TA = 25 \\u00b0C (R\\u03b8JA 200 \\u00b0C/W)."},"tags":["transistor","bjt","npn","bc547","analog"]},{"id":"bjt-bc557","name":"BC557 (PNP BJT)","category":"analog","description":"Small-signal PNP bipolar transistor. Complement of the BC547.","properties":[],"defaultValues":{},"pinCount":3,"ratings":{"kind":"pnp","vMax":45,"iMax":0.1,"iPulse":0.2,"pMax":0.625,"source":"onsemi BC556B/D (BC556B, BC557A/B/C, BC558B), Rev. 3 (March 2007), Maximum Ratings: VCEO -45 Vdc (BC557); IC -100 mAdc continuous, ICM -200 mA peak; PD 625 mW at TA = 25 \\u00b0C (R\\u03b8JA 200 \\u00b0C/W)."},"tags":["transistor","bjt","pnp","bc557","analog"]},{"id":"boost-ncp1400","name":"Boost Converter (NCP1400)","category":"analog","description":"Step-up switching converter. Sets its output to vout (V) and cannot output less than its input. About 85% efficient: the input supplies the output power divided by 0.85.","properties":[{"name":"vout","type":"string","defaultValue":"5","control":"text","description":"Output voltage setpoint (V)"}],"defaultValues":{"vout":"5"},"pinCount":3,"tags":["boost","step up","converter","dc-dc","switching","ncp1400","5v","power"]},{"id":"bridge-rectifier-1a","name":"Bridge Rectifier (1A)","category":"analog","description":"Four-diode full-wave bridge rectifier. AC1/AC2 are the alternating-current inputs; + and \\u2212 are the DC output rails.","properties":[],"defaultValues":{},"pinCount":4,"tags":["bridge rectifier","full wave","diode bridge","ac dc","power","rectifier","1a"]},{"id":"scr-bt151-800r","name":"BT151-800R SCR","category":"analog","description":"Silicon-controlled rectifier with anode (A), gate (G), and cathode (K); 800 V / 12 A RMS class. SPICE uses a gate-controlled switch approximation and does not model latching, holding current, commutation, or surge ratings.","properties":[],"defaultValues":{},"pinCount":3,"tags":["power","analog","scr","thyristor","silicon","controlled","rectifier","high","voltage","switch","800v","12a","bt151"]},{"id":"triac-bta16-600b","name":"BTA16-600B TRIAC","category":"analog","description":"Bidirectional AC thyristor with A1, A2, and gate (G); 600 V / 16 A RMS class. SPICE uses a gate-controlled bidirectional switch approximation and does not model latching, quadrant sensitivity, commutation, or thermal behavior.","properties":[],"defaultValues":{},"pinCount":3,"tags":["power","analog","triac","thyristor","ac","switch","mains","600v","16a","bta16"]},{"id":"buck-lm2596","name":"Buck Converter (LM2596)","category":"analog","description":"Step-down switching converter. Sets its output to vout (V), up to about 0.5 V below its input. About 90% efficient: the input supplies the output power divided by 0.9.","properties":[{"name":"vout","type":"string","defaultValue":"5","control":"text","description":"Output voltage setpoint (V)"}],"defaultValues":{"vout":"5"},"pinCount":4,"tags":["buck","step down","converter","dc-dc","switching","lm2596","power","regulator"]},{"id":"battery-coin-cell","name":"Coin Cell (CR2032, 3V)","category":"analog","description":"Lithium coin cell. 3V, high ESR (~10\\u03a9) \\u2014 limits peak current.","properties":[],"defaultValues":{},"pinCount":2,"tags":["battery","source","coin","cr2032","3v","analog"]},{"id":"dc-link-capacitor","name":"DC-Link Bulk Capacitor","category":"analog","description":"High-energy DC-link capacitor primitive for switched converters and inverter studies. The SPICE model is a lumped capacitor with ESR; choose voltage, ripple-current, and temperature ratings separately. This is not a safety-certified 4 kW design.","properties":[{"name":"capacitance","type":"string","defaultValue":"4700u","control":"text","description":"Capacitance (for example 4700u)"},{"name":"esr","type":"string","defaultValue":"20m","control":"text","description":"Equivalent series resistance (ohms)"},{"name":"voltageRating","type":"string","defaultValue":"100","control":"text","description":"Warning-only voltage rating (V)"}],"defaultValues":{"capacitance":"4700u","esr":"20m","voltageRating":"100"},"pinCount":2,"ratings":{"kind":"capacitor","vMax":100,"source":"Fritzing 22.5 mm polypropylene capacitor artwork; rating is a conservative simulation default and must be replaced for a real part."},"tags":["capacitor","dc link","bulk","inverter","power","energy storage"]},{"id":"diode","name":"Diode (generic)","category":"analog","description":"Generic silicon diode. Vf \\u2248 0.7 V. Use for textbook rectification examples.","properties":[],"defaultValues":{},"pinCount":2,"tags":["diode","rectifier","analog"]},{"id":"mosfet-fqp27p06","name":"FQP27P06 (P-MOSFET)","category":"analog","description":"P-channel power MOSFET, -60 V / -27 A, R_DS(on) 0.055 \\u03a9 typ at VGS -10 V. VGS(th) -2 to -4 V: a 5 V gate swing turns it well on (about 0.1 \\u03a9), 3.3 V barely. High-side load switching.","properties":[{"name":"heatsink","type":"boolean","defaultValue":false,"control":"boolean","description":"Mounted on a heatsink: the power check holds the part to its P_D at a 25 \\u00b0C case instead of what it sheds in free air","label":"Heatsink"}],"defaultValues":{"heatsink":false},"pinCount":3,"ratings":{"kind":"pmos","vMax":60,"iMax":27,"iPulse":108,"pMax":2.4,"pMaxHeatsink":120,"source":"onsemi FQP27P06/D, Rev. 4 (October 2024), Absolute Maximum Ratings: VDSS -60 V; ID -27 A continuous at TC = 25 \\u00b0C, IDM -108 A pulsed. PD in free air: (TJ 175 \\u00b0C - TA 25 \\u00b0C) / R\\u03b8JA 62.5 \\u00b0C/W = 2.4 W; its 120 W is at TC = 25 \\u00b0C, on an ideal heatsink."},"tags":["transistor","mosfet","pmos","p-channel","fqp27p06","logic-level","analog"]},{"id":"bridge-rectifier-12a","name":"GBPC12 12 A Bridge Rectifier","category":"analog","description":"Four-terminal full-wave bridge rectifier (AC1, AC2, +, \\u2212), 12 A class. Voltage grade varies across GBPC12 variants; this catalog entry is a generic 12 A family approximation, not a specific voltage suffix.","properties":[],"defaultValues":{},"pinCount":4,"tags":["power","analog","bridge","rectifier","full","wave","12a","gbpc12","ac","dc","converter"]},{"id":"ic-icl7660","name":"ICL7660 Charge-Pump Inverter","category":"analog","description":"Switched-capacitor inverter. Wire an external flying capacitor across CAP+ and CAP\\u2212 and a reservoir capacitor from ground to VOUT. Educational switching model.","properties":[],"defaultValues":{},"pinCount":8,"tags":["power","analog","charge pump","negative rail","switched capacitor","voltage inverter"]},{"id":"opamp-ideal","name":"Ideal Op-Amp","category":"analog","description":"Idealized operational amplifier: a gain of 10^6 (very high, not infinite), infinite input impedance, no supply and no saturation. Use for textbook circuits where real-chip limitations are irrelevant.","properties":[],"defaultValues":{},"pinCount":3,"tags":["opamp","amplifier","ideal","vcvs","analog"]},{"id":"diode-sic-idh10g65c5","name":"IDH10G65C5 650 V SiC Schottky","category":"analog","description":"650 V / 10 A silicon-carbide Schottky rectifier. The static model approximates forward conduction and breakdown; it omits temperature, capacitance, and switching-loss detail.","properties":[],"defaultValues":{},"pinCount":2,"tags":["power","analog","sic","silicon","carbide","schottky","rectifier","diode","650v","10a","idh10g65c5"]},{"id":"igbt-ikp15n60t","name":"IKP15N60T 600 V IGBT","category":"analog","description":"3-pin N-channel IGBT (C, G, E), commonly used in high-voltage switching. The educational switch model includes a simple antiparallel diode; it is not a datasheet transient, thermal, or safe-operating-area model.","properties":[],"defaultValues":{},"pinCount":3,"tags":["power","analog","igbt","transistor","high","voltage","switch","inverter","600v","15a","infineon"]},{"id":"igbt-ikw40n120h3","name":"IKW40N120H3 1200 V IGBT","category":"analog","description":"1200 V / 40 A-class IGBT (C, G, E). The simple educational switch model includes an antiparallel diode; it omits switching tail, thermal limits, and safe-operating-area behavior. Datasheet current is case-temperature dependent.","properties":[],"defaultValues":{},"pinCount":3,"tags":["power","analog","igbt","transistor","high","voltage","switch","inverter","1200v","40a","infineon"]},{"id":"ic-ina180a1","name":"INA180A1 Current-Sense Amplifier","category":"analog","description":"20 V/V current-sense amplifier for use across an external shunt. Its analog output depends on the differential input and supply rails. Educational DC model.","properties":[],"defaultValues":{},"pinCount":5,"tags":["power","analog","current sense","current sensor","shunt amplifier","high side","low side"]},{"id":"incandescent-lamp-230v","name":"Incandescent Lamp (220\\u2013240 V AC)","category":"analog","description":"Educational 230 V RMS nominal incandescent lamp for 220\\u2013240 V AC. Fixed hot resistance R = (230 V)\\u00b2 / rated watts; glow follows solved electrical power. No cold inrush, thermal lag, failure or real-world mains safety is modeled. Do not use for mains design or safety decisions.","properties":[{"name":"wattage","type":"string","defaultValue":"60","control":"select","options":["15","25","40","60","75","100"],"description":"Nominal power at 230 V RMS (W)"}],"defaultValues":{"wattage":"60"},"pinCount":2,"tags":["lamp","bulb","incandescent","filament","220v","230v","240v","ac","power"]},{"id":"ic-ir2110","name":"IR2110 Half-Bridge Gate Driver IC","category":"analog","description":"High- and low-side MOSFET gate-driver IC. Educational behavioral model exposes HIN/LIN/SD logic and HO/LO gate outputs; bootstrap and dead-time details are not switch-level modeled.","properties":[],"defaultValues":{},"pinCount":9,"tags":["ic","ir2110","gate-driver","half-bridge","mosfet","power","analog"]},{"id":"mosfet-irf540","name":"IRF540 (N-MOSFET Power)","category":"analog","description":"Power N-channel MOSFET, 100 V / 28 A, R_DS(on) \\u2264 77 m\\u03a9 at VGS 10 V. VGS(th) 2-4 V: it needs about 10 V on the gate to turn fully on; from a 5 V pin it carries a couple of amps at about 0.3 \\u03a9, and 3.3 V leaves it off. Classic motor / solenoid driver.","properties":[{"name":"heatsink","type":"boolean","defaultValue":false,"control":"boolean","description":"Mounted on a heatsink: the power check holds the part to its P_D at a 25 \\u00b0C case instead of what it sheds in free air","label":"Heatsink"}],"defaultValues":{"heatsink":false},"pinCount":3,"ratings":{"kind":"nmos","vMax":100,"iMax":28,"iPulse":110,"pMax":2.4,"pMaxHeatsink":150,"source":"Vishay IRF540 (document 91021), Rev. C (02-Aug-2021), Absolute Maximum Ratings: VDS 100 V; ID 28 A continuous at TC = 25 \\u00b0C, IDM 110 A pulsed. PD in free air: (TJ 175 \\u00b0C - TA 25 \\u00b0C) / RthJA 62 \\u00b0C/W = 2.4 W; its 150 W is at TC = 25 \\u00b0C, on an ideal heatsink."},"tags":["transistor","mosfet","nmos","n-channel","power","irf540","analog"]},{"id":"mosfet-irf9540","name":"IRF9540 (P-MOSFET)","category":"analog","description":"Power P-channel MOSFET. Used for high-side load switching with logic input.","properties":[{"name":"heatsink","type":"boolean","defaultValue":false,"control":"boolean","description":"Mounted on a heatsink: the power check holds the part to its P_D at a 25 \\u00b0C case instead of what it sheds in free air","label":"Heatsink"}],"defaultValues":{"heatsink":false},"pinCount":3,"ratings":{"kind":"pmos","vMax":100,"iMax":19,"iPulse":72,"pMax":2.4,"pMaxHeatsink":150,"source":"Vishay IRF9540 (document 91078), Rev. B (21-Mar-11), Absolute Maximum Ratings: VDS -100 V; ID -19 A continuous at TC = 25 \\u00b0C, IDM -72 A pulsed. PD in free air: (TJ 175 \\u00b0C - TA 25 \\u00b0C) / RthJA 62 \\u00b0C/W = 2.4 W; its 150 W is at TC = 25 \\u00b0C, on an ideal heatsink."},"tags":["transistor","mosfet","pmos","p-channel","irf9540","analog"]},{"id":"ldo-ka78r05","name":"KA78R05 5V LDO Regulator","category":"analog","description":"Low-dropout 5 V linear regulator: holds 5 V once the input is about 0.5 V above it. The voltage it drops is dissipated as heat.","properties":[],"defaultValues":{},"pinCount":3,"tags":["ldo","regulator","linear","5v","low dropout","ka78r05","power","voltage regulator"]},{"id":"ic-l7812","name":"L7812 +12V Linear Regulator IC","category":"analog","description":"Fixed +12 V three-terminal linear regulator IC. Dedicated IC catalog entry for the KiCad L78xx convention; behavioral model includes approximately 2 V dropout.","properties":[],"defaultValues":{},"pinCount":3,"tags":["ic","l7812","7812","78xx","linear","regulator","power","analog"]},{"id":"ldo-lm1117","name":"LDO (LM1117-3.3)","category":"analog","description":"3.3 V low-dropout regulator: holds vout (3.3 V by default) once the input is at least 1.2 V above it. The voltage it drops is dissipated as heat.","properties":[{"name":"vout","type":"string","defaultValue":"3.3","control":"text","description":"Output voltage setpoint (V)"}],"defaultValues":{"vout":"3.3"},"pinCount":3,"tags":["ldo","regulator","linear","3.3v","lm1117","low dropout","power","voltage regulator"]},{"id":"lipo-charger-mcp73831","name":"LiPo Charger (MCP73831)","category":"analog","description":"Single-cell LiPo charger. Holds the battery at 4.2 V while VIN is at least 0.3 V above it, and drops out below that. Charge current is not limited: the battery takes whatever its own resistance allows.","properties":[],"defaultValues":{},"pinCount":5,"tags":["lipo","charger","battery","li-ion","mcp73831","power"]},{"id":"reg-lm317","name":"LM317 (Adjustable Linear Regulator)","category":"analog","description":"Adjustable +1.25V to +37V linear regulator. V_out = 1.25\\u00b7(1 + R2/R1). Versatile workhorse.","properties":[],"defaultValues":{},"pinCount":3,"tags":["regulator","linear","lm317","adjustable","analog"]},{"id":"ic-lm317","name":"LM317 Adjustable Linear Regulator","category":"analog","description":"Adjustable positive regulator: an external resistor divider sets the output. Behavioral model includes input headroom and current limiting; not a thermal or stability model.","properties":[],"defaultValues":{},"pinCount":3,"tags":["power","analog","ldo","linear regulator","adjustable regulator","feedback"]},{"id":"opamp-lm324","name":"LM324 (Quad Op-Amp)","category":"analog","description":"Quad single-supply op-amp (one channel per part), the LM358\'s quad sibling: it runs the same model and swings like it, from near V- to about 1 V below V+ at light load. Power it through V+ and V-. Unwired, it runs from the board\'s logic rail and ground.","properties":[],"defaultValues":{},"pinCount":5,"tags":["opamp","amplifier","lm324","quad","single-supply","analog"]},{"id":"opamp-lm358","name":"LM358 (Dual Op-Amp)","category":"analog","description":"Dual single-supply op-amp (one channel per part). Power it through V+ and V-: the output swings from near V- to about 1 V below V+ at light load, so a 15 V supply gives 0..14 V (a real LM358 is only guaranteed to reach V+ - 1.5 V, and takes inputs only up to there). V+ and V- left unwired run it from the board\'s logic rail and ground (3.3 V on an ESP32: the output stops near 2.3 V).","properties":[],"defaultValues":{},"pinCount":5,"tags":["opamp","amplifier","lm358","single-supply","analog"]},{"id":"ic-lm4040-2v5","name":"LM4040-2.5 Shunt Reference","category":"analog","description":"Fixed 2.5 V shunt reference with a load-dependent knee. Connect a current-limiting resistor in series with the supply. Educational DC model.","properties":[],"defaultValues":{},"pinCount":2,"tags":["power","analog","shunt reference","voltage reference","2.5v","precision reference"]},{"id":"opamp-lm741","name":"LM741 (Op-Amp)","category":"analog","description":"Classic general-purpose op-amp. Power it through V+ and V- (for example +12 V and -12 V); the output stays about 1.5 V inside each rail. V+ and V- left unwired run it from the board\'s logic rail and ground. Used in didactic circuits.","properties":[],"defaultValues":{},"pinCount":5,"tags":["opamp","amplifier","lm741","classic","analog"]},{"id":"diode-dual-schottky-mbr20100ct","name":"MBR20100CT Dual Schottky","category":"analog","description":"Dual common-cathode Schottky rectifier: two 100 V / 10 A legs (A1, A2, K). Static educational diode models omit package thermal coupling and transient recovery.","properties":[],"defaultValues":{},"pinCount":3,"tags":["power","analog","dual","schottky","common","cathode","rectifier","100v","10a","mbr20100ct"]},{"id":"ic-mcp100-300","name":"MCP100-300 Voltage Supervisor","category":"analog","description":"Supply supervisor with an active-low reset near the nominal 2.93 V trip point. Educational model; models a nominal reset delay, not a precision timing reference.","properties":[],"defaultValues":{},"pinCount":3,"tags":["power","analog","voltage supervisor","brownout","reset","power on reset"]},{"id":"ic-mp1584","name":"MP1584 Buck Regulator IC","category":"analog","description":"Monolithic step-down switching regulator IC. VIN+/VIN- feed the converter and OUT+/OUT- provide the regulated rail. Educational behavioral model.","properties":[{"name":"vout","type":"number","defaultValue":5,"control":"number","min":0.8,"max":28,"description":"Regulated output voltage (V)"}],"defaultValues":{"vout":5},"pinCount":4,"tags":["ic","mp1584","buck","step-down","switching","regulator","power","dc-dc"]},{"id":"mppt-solar-charger","name":"MPPT Solar Charger Module","category":"analog","description":"Four-terminal PV-to-battery charge-controller module (PV+, PV-, BAT+, BAT-), inspired by MPPT charger architectures such as TI BQ24650. Educational model only: a bounded charge-current approximation, not the BQ24650 IC pinout or a perturb-and-observe control-loop model.","properties":[],"defaultValues":{},"pinCount":4,"tags":["power","analog","solar","mppt","maximum","point","tracker","photovoltaic","pv","battery","charger","bq24650"]},{"id":"mosfet-n-power","name":"N-Channel Power MOSFET","category":"analog","description":"Through-hole N-channel power MOSFET. VDMOS simulation includes gate threshold, on resistance, capacitances, body diode, and 55 V avalanche breakdown behavior.","properties":[{"name":"heatsink","type":"boolean","defaultValue":false,"control":"boolean","description":"Mounted on a heatsink for thermal checks","label":"Heatsink"}],"defaultValues":{"heatsink":false},"pinCount":3,"ratings":{"kind":"nmos","vMax":55,"iMax":30,"pMax":75,"pMaxHeatsink":150,"source":"Generic through-hole N-channel power MOSFET representation; ratings are conservative simulation defaults."},"tags":["mosfet","nmos","power","switch","transistor","through-hole"]},{"id":"bjt-bd237","name":"NPN Power Transistor (BD237)","category":"analog","description":"NPN power transistor, 80 V VCEO, 2 A. Gummel-Poon model from the ON Semiconductor standard set.","properties":[],"defaultValues":{},"pinCount":3,"tags":["bd237","npn","transistor","bjt","power transistor","2a","power"]},{"id":"mosfet-p-power","name":"P-Channel Power MOSFET","category":"analog","description":"P-channel high-side power MOSFET. Drain, gate, and source follow the standard KiCad transistor pin naming.","properties":[],"defaultValues":{},"pinCount":3,"ratings":{"kind":"pmos","vMax":60,"iMax":10,"iPulse":30,"pMax":2.5,"pMaxHeatsink":60,"source":"Educational 60 V / 10 A class P-channel power MOSFET simulation default."},"tags":["mosfet","pmos","p-channel","power","high side","switch","transistor"]},{"id":"opto-pc817","name":"PC817 (Optocoupler)","category":"analog","description":"Single-channel optocoupler. CTR 80\\u2013600% (typ. 100%). Higher drive than 4N25, commonly used for MCU-to-mains isolation.","properties":[],"defaultValues":{},"pinCount":4,"tags":["optocoupler","optoisolator","pc817","isolation","analog"]},{"id":"bjt-bd238","name":"PNP Power Transistor (BD238)","category":"analog","description":"PNP power transistor, 80 V VCEO, 2 A. Gummel-Poon model from the ON Semiconductor standard set.","properties":[],"defaultValues":{},"pinCount":3,"tags":["bd238","pnp","transistor","bjt","power transistor","2a","power"]},{"id":"h-bridge-power","name":"Power H-Bridge Module","category":"analog","description":"Four-channel high-load H-bridge interface primitive sourced from Fritzing h-bridge artwork. It exposes logic controls, high-load VPOWER, and four switched outputs for topology studies; the behavioural model is not a validated MOSFET/IGBT bridge, gate driver, dead-time, thermal, EMI, or 4 kW inverter model.","properties":[{"name":"deadTime","type":"string","defaultValue":"2u","control":"text","description":"Documentation-only dead-time target (seconds)"},{"name":"voltageRating","type":"string","defaultValue":"60","control":"text","description":"Warning-only high-load voltage rating (V)"},{"name":"currentRating","type":"string","defaultValue":"10","control":"text","description":"Warning-only continuous current rating (A)"}],"defaultValues":{"deadTime":"2u","voltageRating":"60","currentRating":"10"},"pinCount":13,"ratings":{"kind":"h-bridge","vMax":60,"iMax":10,"source":"Fritzing h-bridge module artwork; ratings are conservative simulation defaults, not a validated 4 kW assembly."},"tags":["h-bridge","bridge","inverter","motor","power","switching","dc-ac"]},{"id":"diode-schottky-power","name":"Power Schottky Diode","category":"analog","description":"Low-forward-drop power Schottky diode for rectification and reverse-polarity protection. Modelled as a 40 V, 1 A class device.","properties":[],"defaultValues":{},"pinCount":2,"tags":["diode","schottky","power","rectifier","low drop","protection","1a"]},{"id":"power-supply","name":"Regulated Power Supply","category":"analog","description":"Bench DC/AC power supply with a current limit. It holds its voltage (constant voltage, about 10 m\\u03a9 output resistance) until the load asks for more than the current limit, then holds the current and lets its voltage drop (constant current), like a real bench supply. DC mode for fixed rails (5V, 12V, etc.); AC mode for sine sources. Visually shares the signal-generator chassis so no new Web Component is needed. The circuit check reports a supply at its limit (\'source-overload\') before Run.","properties":[{"name":"mode","type":"string","defaultValue":"dc","control":"select","options":["dc","ac"],"description":"DC for fixed rails, AC for sine waveform output","label":"Mode"},{"name":"voltage","type":"number","defaultValue":5,"control":"text","description":"Output voltage in V (DC mode) or peak amplitude (AC mode)","label":"Voltage (V)"},{"name":"frequency","type":"number","defaultValue":50,"control":"text","description":"Frequency in Hz (AC mode only)"},{"name":"currentLimit","type":"number","defaultValue":1,"control":"text","description":"Current limit in A. Below it the supply holds its voltage; at it the supply holds the current and its voltage drops. The circuit check reports a load at the limit.","label":"Current limit (A)"}],"defaultValues":{"mode":"dc","voltage":5,"frequency":50,"currentLimit":1},"pinCount":2,"tags":["power-supply","regulated","source","psu","bench","lab","dc","ac","analog"]},{"id":"ptc-ruef090","name":"RUEF090 Resettable PTC Fuse","category":"analog","description":"Resettable polymer PTC fuse, 0.90 A hold / 1.80 A trip at 20 \\u00b0C, 30 V maximum. Simulation is a fixed small series resistance; temperature rise, trip time, and reset behavior are not modeled.","properties":[],"defaultValues":{},"pinCount":2,"tags":["power","analog","ptc","resettable","fuse","polyfuse","overcurrent","protection","ruef090","0.9a"]},{"id":"ic-sg3525","name":"SG3525 PWM Controller IC","category":"analog","description":"PWM switching power-supply controller IC. Pin-complete educational model exposes timing, feedback, shutdown, reference, and complementary output pins; oscillator/control-loop dynamics are simplified.","properties":[],"defaultValues":{},"pinCount":16,"tags":["ic","sg3525","pwm","controller","smps","power","analog"]},{"id":"signal-generator","name":"Signal Generator","category":"analog","description":"Benchtop AC/DC signal source. Sine, square, or DC output. Configurable frequency, amplitude, DC offset.","properties":[{"name":"waveform","type":"string","defaultValue":"sine","control":"select","options":["sine","square","dc"]},{"name":"frequency","type":"number","defaultValue":1000,"control":"text","description":"Frequency in Hz (ignored for DC)"},{"name":"amplitude","type":"number","defaultValue":1,"control":"text","description":"Peak amplitude in V (ignored for DC)"},{"name":"offset","type":"number","defaultValue":0,"control":"text","description":"DC offset in V"}],"defaultValues":{"waveform":"sine","frequency":1000,"amplitude":1,"offset":0},"pinCount":2,"tags":["signal-generator","source","ac","dc","function-generator","analog"]},{"id":"tvs-sma","name":"SMA TVS Protection Diode","category":"analog","description":"Bidirectional-style SMA transient-voltage suppressor footprint represented as a unidirectional clamp in the simulator. Use it across a power rail to absorb over-voltage transients.","properties":[{"name":"standoff","type":"string","defaultValue":"18","control":"text","description":"Nominal standoff voltage (V) before the clamp conducts"}],"defaultValues":{"standoff":"18"},"pinCount":2,"ratings":{"kind":"tvs","vMax":600,"iMax":10,"source":"SparkFun SMA TVS diode Fritzing part; exact clamp current depends on the selected device."},"tags":["tvs","transient","surge","protection","diode","sma","power"]},{"id":"solar-panel-6v","name":"Solar Panel (6V)","category":"analog","description":"Small 6 V solar panel: about 100 mA short-circuit at full sun, open-circuit near 6 V. Its current falls as the load pulls its voltage up toward open-circuit, so it acts like a current source feeding a diode.","properties":[{"name":"light","type":"string","defaultValue":"100","control":"text","description":"Sunlight, percent of full sun (0-100)"}],"defaultValues":{"light":"100"},"pinCount":2,"tags":["solar","panel","photovoltaic","pv","power","renewable","6v"]},{"id":"diode-ultrafast-stth8r06","name":"STTH8R06 Ultrafast Rectifier","category":"analog","description":"600 V / 8 A ultrafast recovery rectifier diode. The static SPICE diode is an educational approximation and does not reproduce reverse-recovery charge or thermal behavior.","properties":[],"defaultValues":{},"pinCount":2,"tags":["power","analog","ultrafast","fast","recovery","rectifier","diode","600v","8a","stth8r06"]},{"id":"opamp-tl072","name":"TL072 (JFET Op-Amp)","category":"analog","description":"JFET-input op-amp (one channel of the dual). Very high input impedance, low noise: audio and instrumentation. Power it through V+ and V-; the output stays about 2 V inside each rail. Unwired, it runs from the board\'s logic rail and ground.","properties":[],"defaultValues":{},"pinCount":5,"tags":["opamp","amplifier","tl072","jfet","audio","analog"]},{"id":"ic-tl431","name":"TL431 Adjustable Shunt Reference","category":"analog","description":"Programmable shunt reference: sinks cathode current in response to its REF-to-anode voltage. Use a series feed resistor. Educational DC model.","properties":[],"defaultValues":{},"pinCount":3,"tags":["power","analog","shunt reference","voltage reference","feedback","shunt regulator"]},{"id":"ic-tp4056","name":"TP4056 Li-Ion Charger IC","category":"analog","description":"Single-cell Li-Ion charger IC. VIN charges BAT to 4.2 V; PROG selects charge current and ST indicates charge status. Educational behavioral model.","properties":[{"name":"vout","type":"number","defaultValue":4.2,"control":"number","min":3.6,"max":4.2,"description":"Battery regulation voltage (V)"}],"defaultValues":{"vout":4.2},"pinCount":5,"tags":["ic","tp4056","li-ion","lithium","charger","battery","power","analog"]},{"id":"ic-tps22919","name":"TPS22919 Load Switch","category":"analog","description":"Active-high load switch that passes its input rail to the output when enabled. Educational steady-state model, not a fault or timing model.","properties":[],"defaultValues":{},"pinCount":4,"tags":["power","analog","load switch","power distribution","high side","enable"]},{"id":"transformer","name":"Transformer (PTH)","category":"analog","description":"Two-winding transformer, 10 mH primary, coupling k = 0.98. Secondary voltage is the primary times the turns ratio; it passes only AC, so use it with an AC source or a switching circuit.","properties":[{"name":"ratio","type":"string","defaultValue":"1","control":"text","description":"Secondary to primary turns ratio (N2/N1)"}],"defaultValues":{"ratio":"1"},"pinCount":4,"tags":["transformer","coil","isolation","step up","step down","ac","power","winding"]},{"id":"mov-v10e275p","name":"V10E275P 275 VAC MOV","category":"analog","description":"10 mm metal-oxide varistor for 275 VAC nominal circuits. Datasheet clamp is about 710 V at 25 A; the SPICE model uses a symmetric static knee and does not model surge energy, aging, or thermal failure.","properties":[],"defaultValues":{},"pinCount":2,"tags":["power","analog","mov","varistor","metal","oxide","surge","overvoltage","protection","275vac","v10e275p"]},{"id":"ic-xl6009","name":"XL6009 Boost Regulator IC","category":"analog","description":"Step-up switching regulator IC. VIN powers the converter and VOUT rises above the input to the configured setpoint. Educational behavioral model.","properties":[{"name":"vout","type":"number","defaultValue":12,"control":"number","min":5,"max":35,"description":"Regulated output voltage (V)"}],"defaultValues":{"vout":12},"pinCount":3,"tags":["ic","xl6009","boost","step-up","switching","regulator","power","dc-dc"]},{"id":"epaper-1in54-bw","name":"ePaper 1.54\\" (200\\u00d7200, B/W)","category":"displays","properties":[{"name":"panelKind","type":"string","defaultValue":"epaper-1in54-bw","control":"text"},{"name":"refreshMs","type":"number","defaultValue":50,"control":"number"}],"defaultValues":{"panelKind":"epaper-1in54-bw","refreshMs":50},"pinCount":8,"tags":["epaper","e-paper","e-ink","display","ssd1681","1.54","gxepd2","spi"]},{"id":"epaper-2in13-bw","name":"ePaper 2.13\\" (250\\u00d7122, B/W)","category":"displays","properties":[{"name":"panelKind","type":"string","defaultValue":"epaper-2in13-bw","control":"text"},{"name":"refreshMs","type":"number","defaultValue":50,"control":"number"}],"defaultValues":{"panelKind":"epaper-2in13-bw","refreshMs":50},"pinCount":8,"tags":["epaper","e-paper","e-ink","display","ssd1675","il3897","2.13","gxepd2","spi"]},{"id":"epaper-2in13-bwr","name":"ePaper 2.13\\" (250\\u00d7122, B/W/Red)","category":"displays","properties":[{"name":"panelKind","type":"string","defaultValue":"epaper-2in13-bwr","control":"text"},{"name":"refreshMs","type":"number","defaultValue":80,"control":"number"}],"defaultValues":{"panelKind":"epaper-2in13-bwr","refreshMs":80},"pinCount":8,"tags":["epaper","e-paper","e-ink","display","ssd1680","tri-color","red","2.13","gxepd2","spi"]},{"id":"epaper-2in9-bw","name":"ePaper 2.9\\" (296\\u00d7128, B/W)","category":"displays","properties":[{"name":"panelKind","type":"string","defaultValue":"epaper-2in9-bw","control":"text"},{"name":"refreshMs","type":"number","defaultValue":50,"control":"number"}],"defaultValues":{"panelKind":"epaper-2in9-bw","refreshMs":50},"pinCount":8,"tags":["epaper","e-paper","e-ink","display","ssd1680","2.9","gxepd2","spi"]},{"id":"epaper-2in9-bwr","name":"ePaper 2.9\\" (296\\u00d7128, B/W/Red)","category":"displays","properties":[{"name":"panelKind","type":"string","defaultValue":"epaper-2in9-bwr","control":"text"},{"name":"refreshMs","type":"number","defaultValue":80,"control":"number"}],"defaultValues":{"panelKind":"epaper-2in9-bwr","refreshMs":80},"pinCount":8,"tags":["epaper","e-paper","e-ink","display","ssd1680","tri-color","red","2.9","gxepd2","spi"]},{"id":"epaper-4in2-bw","name":"ePaper 4.2\\" (400\\u00d7300, B/W)","category":"displays","properties":[{"name":"panelKind","type":"string","defaultValue":"epaper-4in2-bw","control":"text"},{"name":"refreshMs","type":"number","defaultValue":80,"control":"number"}],"defaultValues":{"panelKind":"epaper-4in2-bw","refreshMs":80},"pinCount":8,"tags":["epaper","e-paper","e-ink","display","ssd1683","uc8176","4.2","gxepd2","spi"]},{"id":"epaper-5in65-7c","name":"ePaper 5.65\\" (600\\u00d7448, ACeP 7-colour)","category":"displays","properties":[{"name":"panelKind","type":"string","defaultValue":"epaper-5in65-7c","control":"text"},{"name":"refreshMs","type":"number","defaultValue":150,"control":"number"}],"defaultValues":{"panelKind":"epaper-5in65-7c","refreshMs":150},"pinCount":8,"tags":["epaper","e-paper","e-ink","display","uc8159c","acep","7-color","5.65","gxepd2","spi"]},{"id":"epaper-7in5-bw","name":"ePaper 7.5\\" (800\\u00d7480, B/W)","category":"displays","properties":[{"name":"panelKind","type":"string","defaultValue":"epaper-7in5-bw","control":"text"},{"name":"refreshMs","type":"number","defaultValue":100,"control":"number"}],"defaultValues":{"panelKind":"epaper-7in5-bw","refreshMs":100},"pinCount":8,"tags":["epaper","e-paper","e-ink","display","uc8179","gd7965","7.5","gxepd2","spi"]},{"id":"ili9341","name":"ILI9341","category":"displays","properties":[{"name":"flipHorizontal","type":"string","defaultValue":false,"control":"text"},{"name":"flipVertical","type":"string","defaultValue":false,"control":"text"}],"defaultValues":{"flipHorizontal":false,"flipVertical":false},"pinCount":0,"tags":["ili9341"]},{"id":"lcd1602-i2c","name":"LCD 16x2 (I2C)","category":"displays","properties":[{"name":"i2cAddress","type":"string","defaultValue":"0x27","control":"text","description":"I2C address of the PCF8574 backpack (typical: 0x27 or 0x3F)","label":"I2C address"},{"name":"background","type":"string","defaultValue":"green","control":"select","options":["green","blue"],"description":"LCD panel colour"},{"name":"color","type":"string","defaultValue":"black","control":"text","description":"Pixel colour"}],"defaultValues":{"i2cAddress":"0x27","pins":"i2c","background":"green","color":"black","backlight":true},"pinCount":4,"tags":["lcd","i2c","display","hd44780","pcf8574","1602","liquidcrystal"]},{"id":"lcd2004-i2c","name":"LCD 20x4 (I2C)","category":"displays","properties":[{"name":"i2cAddress","type":"string","defaultValue":"0x27","control":"text","description":"I2C address of the PCF8574 backpack"}],"defaultValues":{"i2cAddress":"0x27","pins":"i2c","background":"green","color":"black","backlight":true},"pinCount":4,"tags":["lcd","i2c","display","hd44780","pcf8574","2004","liquidcrystal"]},{"id":"lcd1602","name":"LCD1602","category":"displays","properties":[{"name":"color","type":"string","defaultValue":"black","control":"text"},{"name":"background","type":"string","defaultValue":"green","control":"text"},{"name":"characters","type":"number","defaultValue":{"0":0,"1":0,"2":0,"3":0,"4":0,"5":0,"6":0,"7":0,"8":0,"9":0,"10":0,"11":0,"12":0,"13":0,"14":0,"15":0,"16":0,"17":0,"18":0,"19":0,"20":0,"21":0,"22":0,"23":0,"24":0,"25":0,"26":0,"27":0,"28":0,"29":0,"30":0,"31":0},"control":"range"},{"name":"font","type":"string","control":"text"},{"name":"cursor","type":"string","defaultValue":false,"control":"text"},{"name":"blink","type":"string","defaultValue":false,"control":"text"},{"name":"cursorX","type":"string","defaultValue":0,"control":"text"},{"name":"cursorY","type":"string","defaultValue":0,"control":"text"},{"name":"backlight","type":"string","defaultValue":true,"control":"text"},{"name":"pins","type":"string","defaultValue":"full","control":"text"},{"name":"screenOnly","type":"string","defaultValue":false,"control":"text"}],"defaultValues":{"color":"black","background":"green","characters":{"0":0,"1":0,"2":0,"3":0,"4":0,"5":0,"6":0,"7":0,"8":0,"9":0,"10":0,"11":0,"12":0,"13":0,"14":0,"15":0,"16":0,"17":0,"18":0,"19":0,"20":0,"21":0,"22":0,"23":0,"24":0,"25":0,"26":0,"27":0,"28":0,"29":0,"30":0,"31":0},"cursor":false,"blink":false,"cursorX":0,"cursorY":0,"backlight":true,"pins":"full","screenOnly":false},"pinCount":21,"tags":["lcd1602"]},{"id":"lcd2004","name":"LCD2004","category":"displays","properties":[],"defaultValues":{},"pinCount":0,"tags":["lcd2004"]},{"id":"ssd1306","name":"SSD1306 OLED","category":"displays","properties":[{"name":"imageData","type":"string","control":"text"},{"name":"i2cAddress","type":"string","defaultValue":"0x3c","control":"text","description":"I2C address (I2C mode)"}],"defaultValues":{"i2cAddress":"0x3c"},"pinCount":8,"tags":["ssd1306","oled","display","i2c","spi","0x3c"]},{"id":"ssd1306-i2c-4pin","name":"SSD1306 OLED (I2C, 4-pin)","category":"displays","properties":[{"name":"i2cAddress","type":"string","defaultValue":"0x3c","control":"text","description":"I2C address"}],"defaultValues":{"i2cAddress":"0x3c"},"pinCount":4,"tags":["ssd1306","oled","display","i2c","4-pin","0x3c"]},{"id":"motor-driver-l293d","name":"L293D (Dual H-Bridge Motor Driver)","category":"electromech","description":"Dual H-bridge motor driver IC. Each channel: EN, IN1, IN2 drive OUT1/OUT2 with the motor supply voltage (VCC2). Rated 600 mA continuous / 1.2 A peak per channel.","properties":[],"defaultValues":{},"pinCount":16,"tags":["motor","driver","l293d","h-bridge","dc-motor","stepper","electromech"]},{"id":"motor-driver-tb6612fng","name":"Motor Driver (TB6612FNG)","category":"electromech","description":"Dual H-bridge motor driver. IN1/IN2 set each channel\'s direction and STBY low disables both. PWM low is a short brake, so tie PWM high for full speed. Modelled as a quasi-static logic gate, not an average.","properties":[],"defaultValues":{},"pinCount":14,"tags":["motor driver","h-bridge","tb6612","dual","dc motor","power"]},{"id":"relay","name":"Relay (SPDT)","category":"electromech","description":"5-pin single-pole double-throw electromechanical relay. Coil drives SPDT contacts with native switch hysteresis. Optional integrated flyback diode.","properties":[{"name":"coil_voltage","type":"number","defaultValue":5,"control":"select","options":["5","12","24"],"description":"Nominal coil voltage (V). Contacts pull in at 75% of it","label":"Coil voltage (V)"},{"name":"coil_resistance","type":"number","defaultValue":70,"control":"text","description":"Coil resistance (\\u03a9). Sets the coil current (coil voltage / R)","label":"Coil resistance (\\u03a9)"},{"name":"include_flyback","type":"boolean","defaultValue":true,"control":"boolean","description":"Integrated flyback diode across coil"}],"defaultValues":{"coil_voltage":5,"coil_resistance":70,"include_flyback":true},"pinCount":5,"tags":["relay","electromechanical","switch","spdt","coil","contact"]},{"id":"dip-switch-8","name":"DIP Switch 8","category":"input","properties":[{"name":"values","type":"string","defaultValue":[0,0,0,0,0,0,0,0],"control":"text"}],"defaultValues":{"values":[0,0,0,0,0,0,0,0]},"pinCount":0,"tags":["dip-switch-8","dip switch 8","dip","switch","8"]},{"id":"ky-040","name":"KY-040 Rotary Encoder","category":"input","description":"KY-040 incremental rotary encoder with push-button. Turning the knob outputs quadrature pulses on CLK and DT (direction = which leads); the shaft press drives an active-low SW. Reads from any board\'s GPIO.","properties":[{"name":"angle","type":"string","defaultValue":0,"control":"text"},{"name":"stepSize","type":"string","defaultValue":18,"control":"text"},{"name":"pressed","type":"string","defaultValue":false,"control":"text"}],"defaultValues":{"angle":0,"stepSize":18,"pressed":false},"pinCount":0,"tags":["rotary","encoder","rotary encoder","rotary-encoder","ky-040","ky040","knob","quadrature","dial","input"]},{"id":"membrane-keypad","name":"Membrane Keypad","category":"input","properties":[{"name":"columns","type":"string","defaultValue":"4","control":"text"},{"name":"connector","type":"string","defaultValue":false,"control":"text"},{"name":"keys","type":"string","defaultValue":["1","2","3","A","4","5","6","B","7","8","9","C","*","0","#","D"],"control":"text"}],"defaultValues":{"columns":"4","connector":false,"keys":["1","2","3","A","4","5","6","B","7","8","9","C","*","0","#","D"]},"pinCount":15,"tags":["membrane-keypad","membrane keypad","membrane","keypad"]},{"id":"potentiometer","name":"Potentiometer","category":"input","properties":[{"name":"min","type":"string","defaultValue":0,"control":"text"},{"name":"max","type":"string","defaultValue":1023,"control":"text"},{"name":"value","type":"string","defaultValue":0,"control":"text"},{"name":"step","type":"string","defaultValue":1,"control":"text"},{"name":"startDegree","type":"string","defaultValue":-135,"control":"text"},{"name":"endDegree","type":"string","defaultValue":135,"control":"text"}],"defaultValues":{"min":0,"max":1023,"value":0,"step":1,"startDegree":-135,"endDegree":135},"pinCount":0,"tags":["potentiometer"]},{"id":"pushbutton","name":"Pushbutton","category":"input","properties":[{"name":"color","type":"string","defaultValue":"red","control":"text"},{"name":"pressed","type":"string","defaultValue":false,"control":"text"},{"name":"label","type":"string","defaultValue":"","control":"text"},{"name":"xray","type":"string","defaultValue":false,"control":"text"}],"defaultValues":{"color":"red","pressed":false,"label":"","xray":false},"pinCount":0,"tags":["pushbutton"]},{"id":"slide-switch","name":"Slide Switch","category":"input","properties":[{"name":"value","type":"string","defaultValue":0,"control":"text"}],"defaultValues":{"value":0},"pinCount":0,"tags":["slide-switch","slide switch","slide","switch"]},{"id":"ic-74hc00","name":"74HC00 (Quad 2-input NAND)","category":"logic","description":"Four 2-input NAND gates in one 14-pin DIP package. 74HC family (high-speed CMOS).","properties":[],"defaultValues":{},"pinCount":14,"tags":["ic","74hc","74hc00","nand","quad","dip14","logic"]},{"id":"ic-74hc02","name":"74HC02 (Quad 2-input NOR)","category":"logic","description":"Four 2-input NOR gates in one 14-pin DIP package.","properties":[],"defaultValues":{},"pinCount":14,"tags":["ic","74hc","74hc02","nor","quad","dip14","logic"]},{"id":"ic-74hc04","name":"74HC04 (Hex Inverter)","category":"logic","description":"Six NOT gates (inverters) in one 14-pin DIP package.","properties":[],"defaultValues":{},"pinCount":14,"tags":["ic","74hc","74hc04","inverter","hex","dip14","logic"]},{"id":"ic-74hc08","name":"74HC08 (Quad 2-input AND)","category":"logic","description":"Four 2-input AND gates in one 14-pin DIP package.","properties":[],"defaultValues":{},"pinCount":14,"tags":["ic","74hc","74hc08","and","quad","dip14","logic"]},{"id":"ic-74hc14","name":"74HC14 (Hex Schmitt Inverter)","category":"logic","description":"Six Schmitt-trigger inverters in one 14-pin DIP package. Provides input hysteresis \\u2014 essential for debouncing noisy signals.","properties":[],"defaultValues":{},"pinCount":14,"tags":["ic","74hc","74hc14","schmitt","inverter","hex","hysteresis","dip14","logic"]},{"id":"ic-74hc32","name":"74HC32 (Quad 2-input OR)","category":"logic","description":"Four 2-input OR gates in one 14-pin DIP package.","properties":[],"defaultValues":{},"pinCount":14,"tags":["ic","74hc","74hc32","or","quad","dip14","logic"]},{"id":"74hc595","name":"74HC595 Shift Register","category":"logic","description":"8-bit serial-in, parallel-out shift register with output latches (SN74HC595), for driving 8 LEDs or a 7-segment display from 3 pins. shiftOut() or SPI clocks bits in on SHCP with the data on DS; a rising edge on STCP copies them to Q0-Q7. Q7S is the serial out: wire it to the next chip\'s DS to chain several. OE high turns Q0-Q7 off (wire it to GND to keep them on); MR low clears the register (wire it to VCC). Power from VCC and GND.","properties":[],"defaultValues":{},"pinCount":16,"tags":["74hc595","595","shift register","serial to parallel","sipo","output expander","shiftout","ic","74hc","dip16","logic"]},{"id":"ic-74hc86","name":"74HC86 (Quad 2-input XOR)","category":"logic","description":"Four 2-input XOR gates in one 14-pin DIP package.","properties":[],"defaultValues":{},"pinCount":14,"tags":["ic","74hc","74hc86","xor","quad","dip14","logic"]},{"id":"logic-gate-and","name":"AND Gate","category":"logic","description":"2-input AND logic gate. Output Y = A \\u00b7 B.","properties":[],"defaultValues":{},"pinCount":3,"tags":["logic","gate","and","digital"]},{"id":"logic-gate-and-3","name":"AND Gate (3-input)","category":"logic","description":"3-input AND gate. Output Y = A \\u00b7 B \\u00b7 C.","properties":[],"defaultValues":{},"pinCount":4,"tags":["logic","gate","and","3-input","digital"]},{"id":"logic-gate-and-4","name":"AND Gate (4-input)","category":"logic","description":"4-input AND gate.","properties":[],"defaultValues":{},"pinCount":5,"tags":["logic","gate","and","4-input","digital"]},{"id":"flip-flop-d","name":"D Flip-Flop","category":"logic","description":"Edge-triggered D-type flip-flop. On rising edge of CLK, Q \\u2190 D. Digital simulation only (SPICE cannot do edge detection in .op analysis).","properties":[],"defaultValues":{},"pinCount":4,"tags":["flip-flop","ff","d","register","sequential","digital","logic"]},{"id":"flip-flop-jk","name":"JK Flip-Flop","category":"logic","description":"JK flip-flop. On rising CLK: J=0/K=0 hold, J=1/K=0 set, J=0/K=1 reset, J=1/K=1 toggle.","properties":[],"defaultValues":{},"pinCount":5,"tags":["flip-flop","ff","jk","sequential","digital","logic"]},{"id":"logic-gate-nand","name":"NAND Gate","category":"logic","description":"2-input NAND logic gate. Output Y = NOT(A \\u00b7 B).","properties":[],"defaultValues":{},"pinCount":3,"tags":["logic","gate","nand","digital"]},{"id":"logic-gate-nand-3","name":"NAND Gate (3-input)","category":"logic","description":"3-input NAND gate.","properties":[],"defaultValues":{},"pinCount":4,"tags":["logic","gate","nand","3-input","digital"]},{"id":"logic-gate-nand-4","name":"NAND Gate (4-input)","category":"logic","description":"4-input NAND gate.","properties":[],"defaultValues":{},"pinCount":5,"tags":["logic","gate","nand","4-input","digital"]},{"id":"logic-gate-nor","name":"NOR Gate","category":"logic","description":"2-input NOR logic gate. Output Y = NOT(A + B).","properties":[],"defaultValues":{},"pinCount":3,"tags":["logic","gate","nor","digital"]},{"id":"logic-gate-nor-3","name":"NOR Gate (3-input)","category":"logic","description":"3-input NOR gate.","properties":[],"defaultValues":{},"pinCount":4,"tags":["logic","gate","nor","3-input","digital"]},{"id":"logic-gate-nor-4","name":"NOR Gate (4-input)","category":"logic","description":"4-input NOR gate.","properties":[],"defaultValues":{},"pinCount":5,"tags":["logic","gate","nor","4-input","digital"]},{"id":"logic-gate-not","name":"NOT Gate (Inverter)","category":"logic","description":"1-input inverter. Output Y = NOT(A).","properties":[],"defaultValues":{},"pinCount":2,"tags":["logic","gate","not","inverter","digital"]},{"id":"logic-gate-or","name":"OR Gate","category":"logic","description":"2-input OR logic gate. Output Y = A + B.","properties":[],"defaultValues":{},"pinCount":3,"tags":["logic","gate","or","digital"]},{"id":"logic-gate-or-3","name":"OR Gate (3-input)","category":"logic","description":"3-input OR gate. Output Y = A + B + C.","properties":[],"defaultValues":{},"pinCount":4,"tags":["logic","gate","or","3-input","digital"]},{"id":"logic-gate-or-4","name":"OR Gate (4-input)","category":"logic","description":"4-input OR gate.","properties":[],"defaultValues":{},"pinCount":5,"tags":["logic","gate","or","4-input","digital"]},{"id":"flip-flop-t","name":"T Flip-Flop","category":"logic","description":"Toggle flip-flop. On rising CLK, Q \\u2190 Q \\u2295 T (toggles when T=1). Useful for frequency dividers and counters.","properties":[],"defaultValues":{},"pinCount":4,"tags":["flip-flop","ff","t","toggle","sequential","digital","logic"]},{"id":"logic-gate-xnor","name":"XNOR Gate","category":"logic","description":"2-input XNOR logic gate. Output Y = NOT(A \\u2295 B).","properties":[],"defaultValues":{},"pinCount":3,"tags":["logic","gate","xnor","digital"]},{"id":"logic-gate-xor","name":"XOR Gate","category":"logic","description":"2-input XOR logic gate. Output Y = A \\u2295 B.","properties":[],"defaultValues":{},"pinCount":3,"tags":["logic","gate","xor","digital"]},{"id":"dc-fan","name":"5V DC Fan","category":"motors","description":"Two-terminal 5 V DC fan. The simplified electrical model draws about 80 mA at 5 V and animates the rotor from solved current; it does not model airflow.","properties":[],"defaultValues":{},"pinCount":2,"tags":["fan","dc fan","motor","5v","cooling","rotating"]},{"id":"a4988","name":"A4988 Stepper Driver","category":"motors","description":"A4988 bipolar stepper motor driver (STEP/DIR). Pulse STEP to advance one step; DIR sets the direction; MS1-MS3 select microstepping. Outputs 1A/1B (coil A) and 2A/2B (coil B) to a stepper\'s A+/A-/B+/B- terminals.","properties":[],"defaultValues":{},"pinCount":16,"tags":["a4988","stepper","driver","motor","step","dir","pololu","motors"]},{"id":"biaxial-stepper","name":"Biaxial Stepper","category":"motors","properties":[{"name":"outerHandLength","type":"string","defaultValue":30,"control":"text"},{"name":"outerHandAngle","type":"string","defaultValue":0,"control":"text"},{"name":"outerHandColor","type":"string","defaultValue":"gold","control":"text"},{"name":"outerHandShape","type":"string","defaultValue":"plain","control":"text"},{"name":"innerHandLength","type":"string","defaultValue":30,"control":"text"},{"name":"innerHandAngle","type":"string","defaultValue":0,"control":"text"},{"name":"innerHandColor","type":"string","defaultValue":"silver","control":"text"},{"name":"innerHandShape","type":"string","defaultValue":"plain","control":"text"}],"defaultValues":{"outerHandLength":30,"outerHandAngle":0,"outerHandColor":"gold","outerHandShape":"plain","innerHandLength":30,"innerHandAngle":0,"innerHandColor":"silver","innerHandShape":"plain"},"pinCount":9,"tags":["biaxial-stepper","biaxial stepper","biaxial","stepper"]},{"id":"servo","name":"Servo","category":"motors","description":"The angle of the servo (0-180 degrees)","properties":[{"name":"angle","type":"string","defaultValue":0,"control":"text"},{"name":"horn","type":"string","defaultValue":"single","control":"text"},{"name":"hornColor","type":"string","defaultValue":"#ccc","control":"text"}],"defaultValues":{"angle":0,"horn":"single","hornColor":"#ccc"},"pinCount":0,"tags":["servo"]},{"id":"stepper-motor","name":"Stepper Motor","category":"motors","properties":[{"name":"angle","type":"string","defaultValue":0,"control":"text"},{"name":"arrow","type":"string","defaultValue":"","control":"text"},{"name":"value","type":"string","defaultValue":"","control":"text"},{"name":"units","type":"string","defaultValue":"","control":"text"},{"name":"size","type":"string","control":"text"}],"defaultValues":{"angle":0,"arrow":"","value":"","units":""},"pinCount":4,"tags":["stepper-motor","stepper motor","stepper","motor"]},{"id":"7segment","name":"7 Segment","category":"other","properties":[{"name":"color","type":"string","defaultValue":"red","control":"text"},{"name":"offColor","type":"string","defaultValue":"#444","control":"text"},{"name":"background","type":"string","defaultValue":"black","control":"text"},{"name":"digits","type":"string","defaultValue":1,"control":"text"},{"name":"colon","type":"string","defaultValue":false,"control":"text"},{"name":"colonValue","type":"string","defaultValue":false,"control":"text"},{"name":"pins","type":"string","defaultValue":"top","control":"text"},{"name":"values","type":"number","defaultValue":[0,0,0,0,0,0,0,0],"control":"range"},{"name":"common","type":"string","defaultValue":"cathode","control":"select","options":["cathode","anode"],"description":"Which end of the segment LEDs the common pins are. cathode: a segment lights while its pin is HIGH. anode: the common pins go to the supply and a segment lights while its pin is LOW, as a 74LS47 or a pin that sinks it drives one.","label":"Common pin"}],"defaultValues":{"color":"red","offColor":"#444","background":"black","digits":1,"colon":false,"colonValue":false,"pins":"top","values":[0,0,0,0,0,0,0,0],"common":"cathode"},"pinCount":47,"tags":["7segment","7 segment","7","segment"]},{"id":"analog-joystick","name":"Analog Joystick","category":"other","properties":[{"name":"xValue","type":"string","defaultValue":0,"control":"text"},{"name":"yValue","type":"string","defaultValue":0,"control":"text"},{"name":"pressed","type":"string","defaultValue":false,"control":"text"}],"defaultValues":{"xValue":0,"yValue":0,"pressed":false},"pinCount":0,"tags":["analog-joystick","analog joystick","analog","joystick"]},{"id":"big-sound-sensor","name":"Big Sound Sensor","category":"other","properties":[{"name":"led1","type":"string","defaultValue":false,"control":"text"},{"name":"led2","type":"string","defaultValue":false,"control":"text"}],"defaultValues":{"led1":false,"led2":false},"pinCount":0,"tags":["big-sound-sensor","big sound sensor","big","sound","sensor"]},{"id":"ds1307","name":"DS1307","category":"other","properties":[],"defaultValues":{},"pinCount":0,"tags":["ds1307"]},{"id":"ds3231","name":"DS3231 RTC","category":"other","properties":[{"name":"temperature","type":"number","defaultValue":25,"control":"number","description":"On-chip temperature sensor (\\u00b0C), readable at registers 0x11/0x12","label":"Temperature (\\u00b0C)"}],"defaultValues":{"temperature":25},"pinCount":4,"tags":["ds3231","rtc","clock","i2c","0x68","temperature","rtclib"]},{"id":"flame-sensor","name":"Flame Sensor","category":"other","properties":[{"name":"ledPower","type":"string","defaultValue":false,"control":"text"},{"name":"ledSignal","type":"string","defaultValue":false,"control":"text"}],"defaultValues":{"ledPower":false,"ledSignal":false},"pinCount":0,"tags":["flame-sensor","flame sensor","flame","sensor"]},{"id":"gas-sensor","name":"Gas Sensor","category":"other","properties":[{"name":"ledPower","type":"string","defaultValue":false,"control":"text"},{"name":"ledD0","type":"string","defaultValue":false,"control":"text"}],"defaultValues":{"ledPower":false,"ledD0":false},"pinCount":0,"tags":["gas-sensor","gas sensor","gas","sensor"]},{"id":"hx711","name":"HX711","category":"other","properties":[{"name":"type","type":"string","control":"text"}],"defaultValues":{},"pinCount":0,"tags":["hx711"]},{"id":"ks2e-m-dc5","name":"KS2E-M-DC5","category":"other","properties":[],"defaultValues":{},"pinCount":0,"tags":["ks2e-m-dc5","ks2e","m","dc5"]},{"id":"led-ring","name":"LED Ring","category":"other","properties":[{"name":"pixels","type":"string","defaultValue":16,"control":"text"},{"name":"pixelSpacing","type":"string","defaultValue":0,"control":"text"},{"name":"background","type":"string","defaultValue":"#363","control":"text"},{"name":"animation","type":"string","defaultValue":false,"control":"text"}],"defaultValues":{"pixels":16,"pixelSpacing":0,"background":"#363","animation":false},"pinCount":5,"tags":["led-ring","led ring","led","ring"]},{"id":"microsd-card","name":"microSD Card","category":"other","properties":[],"defaultValues":{},"pinCount":0,"tags":["microsd-card","microsd card","microsd","card"]},{"id":"nano-rp2040-connect","name":"Nano RP2040 Connect","category":"other","properties":[{"name":"ledRed","type":"string","defaultValue":0,"control":"text"},{"name":"ledGreen","type":"string","defaultValue":0,"control":"text"},{"name":"ledBlue","type":"string","defaultValue":0,"control":"text"},{"name":"ledBuiltIn","type":"string","defaultValue":false,"control":"text"},{"name":"ledPower","type":"string","defaultValue":false,"control":"text"}],"defaultValues":{"ledRed":0,"ledGreen":0,"ledBlue":0,"ledBuiltIn":false,"ledPower":false},"pinCount":0,"tags":["nano-rp2040-connect","nano rp2040 connect","nano","rp2040","connect"]},{"id":"neopixel-matrix","name":"NeoPixel Matrix","category":"other","properties":[{"name":"rows","type":"string","defaultValue":8,"control":"text"},{"name":"cols","type":"string","defaultValue":8,"control":"text"},{"name":"rowSpacing","type":"string","defaultValue":1,"control":"text"},{"name":"colSpacing","type":"string","defaultValue":1,"control":"text"},{"name":"blurLight","type":"string","defaultValue":false,"control":"text"},{"name":"animation","type":"string","defaultValue":false,"control":"text"}],"defaultValues":{"rows":8,"cols":8,"rowSpacing":1,"colSpacing":1,"blurLight":false,"animation":false},"pinCount":5,"tags":["neopixel-matrix","neopixel matrix","neopixel","matrix"]},{"id":"pushbutton-6mm","name":"Pushbutton 6mm","category":"other","properties":[{"name":"color","type":"string","defaultValue":"red","control":"text"},{"name":"pressed","type":"string","defaultValue":false,"control":"text"},{"name":"label","type":"string","defaultValue":"","control":"text"},{"name":"xray","type":"string","defaultValue":false,"control":"text"}],"defaultValues":{"color":"red","pressed":false,"label":"","xray":false},"pinCount":0,"tags":["pushbutton-6mm","pushbutton 6mm","pushbutton","6mm"]},{"id":"rotary-dialer","name":"Rotary Dialer","category":"other","properties":[],"defaultValues":{},"pinCount":0,"tags":["rotary-dialer","","rotary","dialer"]},{"id":"slide-potentiometer","name":"Slide Potentiometer","category":"other","properties":[{"name":"travelLength","type":"string","defaultValue":30,"control":"text"},{"name":"value","type":"string","defaultValue":0,"control":"text"},{"name":"min","type":"string","defaultValue":0,"control":"text"},{"name":"max","type":"string","defaultValue":100,"control":"text"},{"name":"step","type":"string","defaultValue":2,"control":"text"}],"defaultValues":{"travelLength":30,"value":0,"min":0,"max":100,"step":2},"pinCount":3,"tags":["slide-potentiometer","slide potentiometer","slide","potentiometer"]},{"id":"small-sound-sensor","name":"Small Sound Sensor","category":"other","properties":[{"name":"ledPower","type":"string","defaultValue":false,"control":"text"},{"name":"ledSignal","type":"string","defaultValue":false,"control":"text"}],"defaultValues":{"ledPower":false,"ledSignal":false},"pinCount":0,"tags":["small-sound-sensor","small sound sensor","small","sound","sensor"]},{"id":"tilt-switch","name":"Tilt Switch","category":"other","properties":[],"defaultValues":{},"pinCount":0,"tags":["tilt-switch","tilt switch","tilt","switch"]},{"id":"buzzer","name":"Buzzer","category":"output","description":"Whether the buzzer is currently emitting a signal","properties":[{"name":"hasSignal","type":"string","defaultValue":false,"control":"text"}],"defaultValues":{"hasSignal":false},"pinCount":0,"tags":["buzzer"]},{"id":"led","name":"LED","category":"output","properties":[{"name":"value","type":"string","defaultValue":false,"control":"text"},{"name":"brightness","type":"string","defaultValue":1,"control":"text"},{"name":"color","type":"string","defaultValue":"red","control":"select","options":["red","green","blue","yellow","orange","white","purple"]},{"name":"lightColor","type":"string","defaultValue":null,"control":"text"},{"name":"label","type":"string","defaultValue":"","control":"text"},{"name":"flip","type":"string","defaultValue":false,"control":"text"}],"defaultValues":{"value":false,"brightness":1,"color":"red","lightColor":null,"label":"","flip":false},"pinCount":2,"tags":["led"]},{"id":"led-bar-graph","name":"Led Bar Graph","category":"output","properties":[{"name":"color","type":"string","defaultValue":"red","control":"text"},{"name":"offColor","type":"string","defaultValue":"#444","control":"text"},{"name":"values","type":"number","defaultValue":[0,0,0,0,0,0,0,0,0,0],"control":"range"}],"defaultValues":{"color":"red","offColor":"#444","values":[0,0,0,0,0,0,0,0,0,0]},"pinCount":0,"tags":["led-bar-graph","led bar graph","led","bar","graph"]},{"id":"neopixel","name":"Neopixel","category":"output","properties":[{"name":"r","type":"string","defaultValue":0,"control":"text"},{"name":"g","type":"string","defaultValue":0,"control":"text"},{"name":"b","type":"string","defaultValue":0,"control":"text"}],"defaultValues":{"r":0,"g":0,"b":0},"pinCount":0,"tags":["neopixel"]},{"id":"rgb-led","name":"RGB Led","category":"output","properties":[{"name":"ledRed","type":"string","defaultValue":0,"control":"text"},{"name":"ledGreen","type":"string","defaultValue":0,"control":"text"},{"name":"ledBlue","type":"string","defaultValue":0,"control":"text"},{"name":"common","type":"string","defaultValue":"auto","control":"select","options":["auto","cathode","anode"],"description":"Which end of the three LEDs COM is. auto reads the wiring: COM on a supply rail is a common anode, anywhere else (ground) a common cathode.","label":"Common pin"}],"defaultValues":{"ledRed":0,"ledGreen":0,"ledBlue":0,"common":"auto"},"pinCount":0,"tags":["rgb-led","rgb led","rgb","led"]},{"id":"breadboard","name":"Breadboard (full)","category":"passive","description":"830-point solderless breadboard: 63 columns x two 5-hole banks (a-e / f-j) plus four full-length power rails. Holes in the same column strip or rail are electrically connected.","properties":[],"defaultValues":{},"pinCount":830,"tags":["breadboard","protoboard","prototype","passive","wokwi-breadboard"]},{"id":"breadboard-mini","name":"Breadboard Mini","category":"passive","description":"170-point mini solderless breadboard: 17 columns x two 5-hole banks (a-e / f-j), no power rails. Holes in the same column strip are electrically connected.","properties":[],"defaultValues":{},"pinCount":170,"tags":["breadboard","mini","protoboard","passive","wokwi-breadboard-mini"]},{"id":"cap-1n","name":"Cap. 1 nF","category":"passive","properties":[{"name":"value","type":"string","defaultValue":"1n","control":"text"}],"defaultValues":{"value":"1n"},"pinCount":0,"tags":["capacitor","ceramic","preset","1nf"]},{"id":"cap-1u","name":"Cap. 1 \\u00b5F","category":"passive","properties":[{"name":"value","type":"string","defaultValue":"1u","control":"text"}],"defaultValues":{"value":"1u"},"pinCount":0,"tags":["capacitor","ceramic","preset","1\\u00b5f"]},{"id":"cap-10n","name":"Cap. 10 nF","category":"passive","properties":[{"name":"value","type":"string","defaultValue":"10n","control":"text"}],"defaultValues":{"value":"10n"},"pinCount":0,"tags":["capacitor","ceramic","preset","10nf"]},{"id":"cap-10p","name":"Cap. 10 pF","category":"passive","properties":[{"name":"value","type":"string","defaultValue":"10p","control":"text"}],"defaultValues":{"value":"10p"},"pinCount":0,"tags":["capacitor","ceramic","preset","10pf"]},{"id":"cap-100n","name":"Cap. 100 nF","category":"passive","properties":[{"name":"value","type":"string","defaultValue":"100n","control":"text"}],"defaultValues":{"value":"100n"},"pinCount":0,"tags":["capacitor","ceramic","preset","100nf"]},{"id":"cap-100p","name":"Cap. 100 pF","category":"passive","properties":[{"name":"value","type":"string","defaultValue":"100p","control":"text"}],"defaultValues":{"value":"100p"},"pinCount":0,"tags":["capacitor","ceramic","preset","100pf"]},{"id":"cap-22p","name":"Cap. 22 pF","category":"passive","properties":[{"name":"value","type":"string","defaultValue":"22p","control":"text"}],"defaultValues":{"value":"22p"},"pinCount":0,"tags":["capacitor","ceramic","preset","22pf"]},{"id":"capacitor","name":"Cap. ceramic (custom)","category":"passive","properties":[{"name":"value","type":"string","defaultValue":"1u","control":"text"}],"defaultValues":{"value":"1u"},"pinCount":0,"tags":["capacitor","ceramic","custom"]},{"id":"cap-elec-1u","name":"Electrolytic 1 \\u00b5F","category":"passive","properties":[{"name":"value","type":"string","defaultValue":"1u","control":"text"},{"name":"voltage","type":"string","control":"select","options":["6.3","10","16","25","35","50","63","100","200","400"],"defaultValue":"25"}],"defaultValues":{"value":"1u","voltage":"25"},"pinCount":0,"tags":["capacitor","electrolytic","polarized","preset","1\\u00b5f"]},{"id":"cap-elec-10u","name":"Electrolytic 10 \\u00b5F","category":"passive","properties":[{"name":"value","type":"string","defaultValue":"10u","control":"text"},{"name":"voltage","type":"string","control":"select","options":["6.3","10","16","25","35","50","63","100","200","400"],"defaultValue":"25"}],"defaultValues":{"value":"10u","voltage":"25"},"pinCount":0,"tags":["capacitor","electrolytic","polarized","preset","10\\u00b5f"]},{"id":"cap-elec-100u","name":"Electrolytic 100 \\u00b5F","category":"passive","properties":[{"name":"value","type":"string","defaultValue":"100u","control":"text"},{"name":"voltage","type":"string","control":"select","options":["6.3","10","16","25","35","50","63","100","200","400"],"defaultValue":"25"}],"defaultValues":{"value":"100u","voltage":"25"},"pinCount":0,"tags":["capacitor","electrolytic","polarized","preset","100\\u00b5f"]},{"id":"cap-elec-1000u","name":"Electrolytic 1000 \\u00b5F","category":"passive","properties":[{"name":"value","type":"string","defaultValue":"1000u","control":"text"},{"name":"voltage","type":"string","control":"select","options":["6.3","10","16","25","35","50","63","100","200","400"],"defaultValue":"25"}],"defaultValues":{"value":"1000u","voltage":"25"},"pinCount":0,"tags":["capacitor","electrolytic","polarized","preset","1000\\u00b5f"]},{"id":"cap-elec-47u","name":"Electrolytic 47 \\u00b5F","category":"passive","properties":[{"name":"value","type":"string","defaultValue":"47u","control":"text"},{"name":"voltage","type":"string","control":"select","options":["6.3","10","16","25","35","50","63","100","200","400"],"defaultValue":"25"}],"defaultValues":{"value":"47u","voltage":"25"},"pinCount":0,"tags":["capacitor","electrolytic","polarized","preset","47\\u00b5f"]},{"id":"cap-elec-470u","name":"Electrolytic 470 \\u00b5F","category":"passive","properties":[{"name":"value","type":"string","defaultValue":"470u","control":"text"},{"name":"voltage","type":"string","control":"select","options":["6.3","10","16","25","35","50","63","100","200","400"],"defaultValue":"25"}],"defaultValues":{"value":"470u","voltage":"25"},"pinCount":0,"tags":["capacitor","electrolytic","polarized","preset","470\\u00b5f"]},{"id":"capacitor-electrolytic","name":"Electrolytic Cap. (custom)","category":"passive","properties":[{"name":"value","type":"string","defaultValue":"10u","control":"text"},{"name":"voltage","type":"string","control":"select","options":["6.3","10","16","25","35","50","63","100","200","400"],"defaultValue":"25"}],"defaultValues":{"value":"10u","voltage":"25"},"pinCount":0,"tags":["capacitor","electrolytic","polarized","custom"]},{"id":"franzininho","name":"Franzininho","category":"passive","properties":[{"name":"led1","type":"string","defaultValue":false,"control":"text"},{"name":"ledPower","type":"string","defaultValue":false,"control":"text"},{"name":"resetPressed","type":"string","defaultValue":false,"control":"text"}],"defaultValues":{"led1":false,"ledPower":false,"resetPressed":false},"pinCount":0,"tags":["franzininho"]},{"id":"inductor","name":"Inductor (custom)","category":"passive","properties":[{"name":"value","type":"string","defaultValue":"1m","control":"text"}],"defaultValues":{"value":"1m"},"pinCount":0,"tags":["inductor","custom"]},{"id":"ind-1m","name":"Inductor 1 mH","category":"passive","properties":[{"name":"value","type":"string","defaultValue":"1m","control":"text"}],"defaultValues":{"value":"1m"},"pinCount":0,"tags":["inductor","preset","1mh"]},{"id":"ind-10m","name":"Inductor 10 mH","category":"passive","properties":[{"name":"value","type":"string","defaultValue":"10m","control":"text"}],"defaultValues":{"value":"10m"},"pinCount":0,"tags":["inductor","preset","10mh"]},{"id":"ind-100u","name":"Inductor 100 \\u00b5H","category":"passive","properties":[{"name":"value","type":"string","defaultValue":"100u","control":"text"}],"defaultValues":{"value":"100u"},"pinCount":0,"tags":["inductor","preset","100\\u00b5h"]},{"id":"ir-receiver","name":"IR Receiver","category":"passive","properties":[{"name":"irAddress","type":"string","defaultValue":"0x00","control":"text","description":"NEC address this receiver transmits when clicked"},{"name":"irCommand","type":"string","defaultValue":"0x45","control":"text","description":"NEC command this receiver transmits when clicked"},{"name":"channel","type":"string","defaultValue":"","control":"text","description":"Leave empty to hear every IR emitter. Set a name to hear only emitters carrying the same one.","label":"Channel"}],"defaultValues":{"irAddress":"0x00","irCommand":"0x45","channel":""},"pinCount":3,"tags":["ir-receiver","ir receiver","ir","receiver","infrared","nec","remote","demodulator","vs1838b","tsop","38khz"]},{"id":"ir-remote","name":"IR Remote","category":"passive","properties":[{"name":"irAddress","type":"string","defaultValue":"0x00","control":"text","description":"NEC address of this handset"},{"name":"channel","type":"string","defaultValue":"","control":"text","description":"Leave empty to transmit into the room. Set a name to reach only receivers carrying the same one.","label":"Channel"}],"defaultValues":{"irAddress":"0x00","channel":""},"pinCount":0,"tags":["ir-remote","ir remote","ir","remote","infrared","nec","remote control","handset","transmitter"]},{"id":"junction","name":"Junction","category":"passive","description":"Wire junction node - connects a wire to another wire so a shared rail (GND, VCC) can be one wire with taps. Created by dropping a wire end onto an existing wire or with the node tool; hidden from the picker.","properties":[],"defaultValues":{},"pinCount":1,"tags":["junction","node","wire","net","solder"]},{"id":"resistor","name":"Resistor (custom)","category":"passive","properties":[{"name":"value","type":"string","defaultValue":"1000","control":"text"},{"name":"power","type":"string","defaultValue":"0.25","control":"select","options":["0.125","0.25","0.5","1","2","5","10","25"],"description":"Power rating (W)"}],"defaultValues":{"value":"1000","power":"0.25"},"pinCount":0,"tags":["resistor"]},{"id":"resistor-1k","name":"Resistor 1 k\\u03a9","category":"passive","properties":[{"name":"value","type":"string","defaultValue":"1000","control":"text"},{"name":"power","type":"string","defaultValue":"0.25","control":"select","options":["0.125","0.25","0.5","1","2","5","10","25"],"description":"Power rating (W)"}],"defaultValues":{"value":"1000","power":"0.25"},"pinCount":0,"tags":["resistor","preset","1k\\u03c9"]},{"id":"resistor-1m","name":"Resistor 1 M\\u03a9","category":"passive","properties":[{"name":"value","type":"string","defaultValue":"1000000","control":"text"},{"name":"power","type":"string","defaultValue":"0.25","control":"select","options":["0.125","0.25","0.5","1","2","5","10","25"],"description":"Power rating (W)"}],"defaultValues":{"value":"1000000","power":"0.25"},"pinCount":0,"tags":["resistor","preset","1m\\u03c9"]},{"id":"resistor-10k","name":"Resistor 10 k\\u03a9","category":"passive","properties":[{"name":"value","type":"string","defaultValue":"10000","control":"text"},{"name":"power","type":"string","defaultValue":"0.25","control":"select","options":["0.125","0.25","0.5","1","2","5","10","25"],"description":"Power rating (W)"}],"defaultValues":{"value":"10000","power":"0.25"},"pinCount":0,"tags":["resistor","preset","10k\\u03c9"]},{"id":"resistor-100k","name":"Resistor 100 k\\u03a9","category":"passive","properties":[{"name":"value","type":"string","defaultValue":"100000","control":"text"},{"name":"power","type":"string","defaultValue":"0.25","control":"select","options":["0.125","0.25","0.5","1","2","5","10","25"],"description":"Power rating (W)"}],"defaultValues":{"value":"100000","power":"0.25"},"pinCount":0,"tags":["resistor","preset","100k\\u03c9"]},{"id":"resistor-2k2","name":"Resistor 2.2 k\\u03a9","category":"passive","properties":[{"name":"value","type":"string","defaultValue":"2200","control":"text"},{"name":"power","type":"string","defaultValue":"0.25","control":"select","options":["0.125","0.25","0.5","1","2","5","10","25"],"description":"Power rating (W)"}],"defaultValues":{"value":"2200","power":"0.25"},"pinCount":0,"tags":["resistor","preset","2.2k\\u03c9"]},{"id":"resistor-22k","name":"Resistor 22 k\\u03a9","category":"passive","properties":[{"name":"value","type":"string","defaultValue":"22000","control":"text"},{"name":"power","type":"string","defaultValue":"0.25","control":"select","options":["0.125","0.25","0.5","1","2","5","10","25"],"description":"Power rating (W)"}],"defaultValues":{"value":"22000","power":"0.25"},"pinCount":0,"tags":["resistor","preset","22k\\u03c9"]},{"id":"resistor-220","name":"Resistor 220 \\u03a9","category":"passive","properties":[{"name":"value","type":"string","defaultValue":"220","control":"text"},{"name":"power","type":"string","defaultValue":"0.25","control":"select","options":["0.125","0.25","0.5","1","2","5","10","25"],"description":"Power rating (W)"}],"defaultValues":{"value":"220","power":"0.25"},"pinCount":0,"tags":["resistor","preset","220\\u03c9"]},{"id":"resistor-330","name":"Resistor 330 \\u03a9","category":"passive","properties":[{"name":"value","type":"string","defaultValue":"330","control":"text"},{"name":"power","type":"string","defaultValue":"0.25","control":"select","options":["0.125","0.25","0.5","1","2","5","10","25"],"description":"Power rating (W)"}],"defaultValues":{"value":"330","power":"0.25"},"pinCount":0,"tags":["resistor","preset","330\\u03c9"]},{"id":"resistor-4k7","name":"Resistor 4.7 k\\u03a9","category":"passive","properties":[{"name":"value","type":"string","defaultValue":"4700","control":"text"},{"name":"power","type":"string","defaultValue":"0.25","control":"select","options":["0.125","0.25","0.5","1","2","5","10","25"],"description":"Power rating (W)"}],"defaultValues":{"value":"4700","power":"0.25"},"pinCount":0,"tags":["resistor","preset","4.7k\\u03c9"]},{"id":"resistor-47k","name":"Resistor 47 k\\u03a9","category":"passive","properties":[{"name":"value","type":"string","defaultValue":"47000","control":"text"},{"name":"power","type":"string","defaultValue":"0.25","control":"select","options":["0.125","0.25","0.5","1","2","5","10","25"],"description":"Power rating (W)"}],"defaultValues":{"value":"47000","power":"0.25"},"pinCount":0,"tags":["resistor","preset","47k\\u03c9"]},{"id":"resistor-470","name":"Resistor 470 \\u03a9","category":"passive","properties":[{"name":"value","type":"string","defaultValue":"470","control":"text"},{"name":"power","type":"string","defaultValue":"0.25","control":"select","options":["0.125","0.25","0.5","1","2","5","10","25"],"description":"Power rating (W)"}],"defaultValues":{"value":"470","power":"0.25"},"pinCount":0,"tags":["resistor","preset","470\\u03c9"]},{"id":"bmp280","name":"BMP280 (Pressure + Temp)","category":"sensor","properties":[{"name":"i2cAddress","type":"string","defaultValue":"0x76","control":"select","options":["0x76","0x77"],"description":"I2C address. On the real board SDO picks it: 0x76 with SDO to GND, 0x77 with SDO to VDDIO. Give a second BMP280 on the bus the other one.","label":"I2C address"}],"defaultValues":{"i2cAddress":"0x76"},"pinCount":4,"tags":["sensor","i2c","pressure","temperature","bmp280","weather","barometer"]},{"id":"dht22","name":"DHT22","category":"sensors","properties":[],"defaultValues":{},"pinCount":0,"tags":["dht22"]},{"id":"gps-neo6m","name":"GPS NEO-6M","category":"sensors","properties":[{"name":"lat","type":"number","defaultValue":40.4168,"control":"number","description":"Latitude in decimal degrees (negative = south)"},{"name":"lng","type":"number","defaultValue":-3.7038,"control":"number","description":"Longitude in decimal degrees (negative = west)"},{"name":"altitude","type":"number","defaultValue":667,"control":"number","description":"Altitude above mean sea level (m)"},{"name":"speed","type":"number","defaultValue":0,"control":"number","description":"Speed over ground (knots)"}],"defaultValues":{"lat":40.4168,"lng":-3.7038,"altitude":667,"speed":0},"pinCount":4,"tags":["gps","neo-6m","neo6m","u-blox","nmea","uart","serial","position","tinygps"]},{"id":"hc-sr04","name":"HC-SR04","category":"sensors","properties":[],"defaultValues":{},"pinCount":0,"tags":["hc-sr04","hc","sr04"]},{"id":"heart-beat-sensor","name":"Heart Beat Sensor","category":"sensors","description":"Optical heart-rate (pulse) sensor module. OUT carries a photoplethysmogram: read it with analogRead for the waveform, or with digitalRead for one pulse per beat. Set the rate with the bpm property or the sensor panel.","properties":[{"name":"bpm","type":"number","defaultValue":72,"control":"number","min":30,"max":220,"description":"Simulated heart rate in beats per minute"}],"defaultValues":{"bpm":72},"pinCount":0,"tags":["heart-beat-sensor","heart rate","heart","beat","pulse","bpm","ppg","ky-039","pulse sensor","sensor"]},{"id":"mpu6050","name":"MPU6050","category":"sensors","properties":[{"name":"led1","type":"string","defaultValue":false,"control":"text"}],"defaultValues":{"led1":false},"pinCount":0,"tags":["mpu6050"]},{"id":"ntc-temperature-sensor","name":"NTC Temperature Sensor","category":"sensors","description":"NTC thermistor module: the NTC from OUT to GND under a fixed pull-up from VCC, so OUT = VCC x R_ntc / (R_ntc + pull-up) and falls as it warms. R_ntc = R0 x exp(beta x (1/T - 1/298.15 K)). Set the temperature in the sensor panel.","properties":[{"name":"R0","type":"number","defaultValue":10000,"control":"number","min":1,"description":"NTC resistance at 25 \\u00b0C, ohm"},{"name":"beta","type":"number","defaultValue":3950,"control":"number","min":1,"description":"NTC beta constant, K (3950 is the common 10k module)","label":"Beta (K)"},{"name":"pullup","type":"number","defaultValue":10000,"control":"number","min":1,"description":"The module\'s fixed resistor from VCC to OUT, ohm","label":"Fixed resistor (\\u03a9)"}],"defaultValues":{"R0":10000,"beta":3950,"pullup":10000},"pinCount":3,"tags":["ntc-temperature-sensor","ntc temperature sensor","ntc","temperature","sensor"]},{"id":"photodiode","name":"Photodiode","category":"sensors","description":"Light-sensitive diode. Reverse current proportional to illumination. Property: lux (ambient light intensity).","properties":[{"name":"lux","type":"number","defaultValue":500,"control":"number","min":0,"max":100000,"description":"Illumination in lux"}],"defaultValues":{"lux":500},"pinCount":2,"tags":["photodiode","sensor","light","optical","analog"]},{"id":"photoresistor-sensor","name":"Photoresistor Sensor","category":"sensors","properties":[{"name":"ledDO","type":"string","defaultValue":false,"control":"text"},{"name":"ledPower","type":"string","defaultValue":false,"control":"text"},{"name":"rl10","type":"number","defaultValue":15,"control":"number","min":0.1,"description":"LDR resistance at 10 lux, kOhm (GL5528: 10-20; Wokwi default: 50)","label":"RL10 (k\\u03a9)"},{"name":"gamma","type":"number","defaultValue":0.6,"control":"number","min":0.1,"description":"LDR slope: log(R) per log(lux) (GL5528: 0.6; Wokwi default: 0.7)","label":"Gamma"},{"name":"threshold","type":"number","defaultValue":2.5,"control":"number","min":0,"description":"Digital output threshold, V: DO is HIGH while AO is above it, in the dark (Wokwi default: 2.5)","label":"DO threshold (V)"}],"defaultValues":{"ledDO":false,"ledPower":false,"rl10":15,"gamma":0.6,"threshold":2.5},"pinCount":0,"tags":["photoresistor-sensor","photoresistor sensor","photoresistor","sensor"]},{"id":"pir-motion-sensor","name":"PIR Motion Sensor","category":"sensors","properties":[],"defaultValues":{},"pinCount":0,"tags":["pir-motion-sensor","pir motion sensor","pir","motion","sensor"]},{"id":"instr-voltmeter","name":"Voltmeter","category":"analog","pinCount":2,"properties":[],"defaultValues":{},"tags":["instrument"]},{"id":"instr-ammeter","name":"Ammeter","category":"analog","pinCount":2,"properties":[],"defaultValues":{},"tags":["instrument"]}]')
# Locally modelled actuator parts (pads match the frontend elements).
_CATALOGUE.extend([{'id': 'dc-motor-5v', 'name': '5V DC Motor', 'category': 'motors', 'description': 'Generic illustrative 5 V two-terminal dc motor. Electrical equivalent: 62.5 Ω and 20 mH in series (80 mA DC at 5 V). Animation indicates solved electrical power only; no speed, torque, back-EMF, startup/stall behavior, flow or pressure is modeled. Use an appropriate driver, shared ground, and external flyback diode; never drive directly from GPIO. Check real motor startup/stall current and MOSFET ratings.', 'properties': [], 'defaultValues': {}, 'pinCount': 2, 'tags': ['motor', '5v', 'dc motor', 'electromechanical']}, {'id': 'water-pump-5v', 'name': '5V Water Pump', 'category': 'motors', 'description': 'Generic illustrative 5 V two-terminal water pump. Electrical equivalent: 100 Ω and 50 mH in series (50 mA DC at 5 V). Animation indicates solved electrical power only; no speed, torque, back-EMF, startup/stall behavior, flow or pressure is modeled. Use an appropriate driver, shared ground, and external flyback diode; never drive directly from GPIO. Check real motor startup/stall current and MOSFET ratings.', 'properties': [], 'defaultValues': {}, 'pinCount': 2, 'tags': ['motor', '5v', 'pump', 'electromechanical']}])
_CATALOGUE.extend([{'id': 'solenoid-valve-5v', 'name': '5V Solenoid Valve', 'category': 'electromech', 'description': 'Generic normally-closed 5 V DC solenoid valve, 50 Ω and 50 mH (100 mA nominal). Animated from solved coil current, not flow or pressure. Requires a transistor driver and an external flyback diode across the coil; do not drive directly from a GPIO.', 'properties': [], 'defaultValues': {}, 'pinCount': 2, 'tags': ['solenoid', 'valve', 'coil', '5v', 'electromechanical', 'water valve']}, {'id': 'mosfet-driver-2n7000', 'name': '2N7000 Low-Side Driver', 'category': 'electromech', 'description': 'Small low-side 2N7000 driver: SIG through 100 Ω to gate, 100 kΩ gate pull-down, OUT is drain, GND is source. For 5 V GPIO and small loads up to 200 mA; 3.3 V drive is only partly on. Wire load between supply+ and OUT, common grounds, and add a flyback diode across inductive loads. No built-in flyback, current or thermal protection.', 'properties': [], 'defaultValues': {}, 'pinCount': 3, 'tags': ['mosfet', 'driver', 'low side', '2n7000', 'switch', 'solenoid']}])

_BOARDS = {'arduino-uno': 'Arduino Uno', 'arduino-nano': 'Arduino Nano', 'arduino-mega': 'Arduino Mega 2560', 'raspberry-pi-pico': 'Raspberry Pi Pico', 'pi-pico-w': 'Raspberry Pi Pico W', 'raspberry-pi-zero': 'Raspberry Pi Zero', 'raspberry-pi-1': 'Raspberry Pi 1B+', 'raspberry-pi-2': 'Raspberry Pi 2B', 'raspberry-pi-3': 'Raspberry Pi 3B', 'raspberry-pi-4': 'Raspberry Pi 4B', 'raspberry-pi-5': 'Raspberry Pi 5', 'esp32': 'ESP32 DevKit V1', 'esp32-devkit-c-v4': 'ESP32 DevKit C V4', 'esp32-cam': 'ESP32-CAM', 'wemos-lolin32-lite': 'Wemos Lolin32 Lite', 'esp32-s3': 'ESP32-S3 DevKit', 'xiao-esp32-s3': 'XIAO ESP32-S3', 'arduino-nano-esp32': 'Arduino Nano ESP32', 'esp32-c3': 'ESP32-C3 DevKit', 'xiao-esp32-c3': 'XIAO ESP32-C3', 'aitewinrobot-esp32c3-supermini': 'ESP32-C3 SuperMini', 'stm32-bluepill': 'STM32 Blue Pill', 'stm32-blackpill': 'STM32 Black Pill', 'stm32-bluepill-f103cb': 'STM32 Blue Pill (F103CB)', 'stm32-blackpill-f401': 'STM32 Black Pill (F401)', 'stm32-f4-discovery': 'STM32F4 Discovery', 'stm32-olimex-h405': 'Olimex STM32-H405', 'stm32-netduino-plus2': 'Netduino Plus 2', 'stm32-netduino2': 'Netduino 2', 'attiny85': 'ATtiny85'}

# Local strip entry is kept in sync with the public catalogue (see parity test).
_CATALOGUE.insert(0, {
    'id': 'neopixel-strip', 'name': 'WS2812B NeoPixel LED Strip (8 pixels)',
    'category': 'output',
    'description': 'Eight individually addressable WS2812B RGB LEDs in a linear strip. Connect VCC, GND and DIN; send GRB data at 800 kHz. Firmware controls each pixel. Power and data-out propagation are not electrically modeled.',
    'properties': [], 'defaultValues': {}, 'pinCount': 3,
    'tags': ['neopixel', 'strip', 'led strip', 'ws2812b', 'ws2812', 'addressable', 'rgb', '8 pixels'],
})

# BH1750's embedded entry mirrors the public metadata. Illumination is a
# sensor-panel control, not a component property.
_CATALOGUE.append({
    'id': 'bh1750', 'tagName': 'velxio-bh1750', 'name': 'BH1750 (Digital Light Sensor)',
    'category': 'sensors', 'thumbnail': '',
    'properties': [{
        'name': 'i2cAddress', 'type': 'string', 'defaultValue': '0x23',
        'control': 'select', 'options': ['0x23', '0x5c'],
        'label': 'I2C address (restart simulation to apply)',
        'description': 'Address strap: 0x23 low, 0x5c high. Stop and restart the simulation after changing it.',
    }],
    'defaultValues': {'i2cAddress': '0x23'}, 'pinCount': 4,
    'tags': ['sensor', 'i2c', 'light', 'ambient', 'illuminance', 'lux', 'bh1750'],
})

# BME280 metadata mirrors the public catalogue.
_CATALOGUE.append(json.loads('{"thumbnail": "<svg width=\\"64\\" height=\\"64\\" xmlns=\\"http://www.w3.org/2000/svg\\"><rect width=\\"64\\" height=\\"64\\" rx=\\"4\\" fill=\\"#0d1730\\"/><rect x=\\"10\\" y=\\"8\\" width=\\"44\\" height=\\"48\\" rx=\\"2\\" fill=\\"#172952\\"/><circle cx=\\"16\\" cy=\\"15\\" r=\\"3\\" fill=\\"#9a916c\\"/><circle cx=\\"26\\" cy=\\"15\\" r=\\"3\\" fill=\\"#9a916c\\"/><circle cx=\\"36\\" cy=\\"15\\" r=\\"3\\" fill=\\"#9a916c\\"/><circle cx=\\"46\\" cy=\\"15\\" r=\\"3\\" fill=\\"#9a916c\\"/><rect x=\\"22\\" y=\\"24\\" width=\\"14\\" height=\\"10\\" fill=\\"#303030\\"/><rect x=\\"14\\" y=\\"38\\" width=\\"18\\" height=\\"14\\" fill=\\"#e0e0e0\\"/><text x=\\"23\\" y=\\"48\\" text-anchor=\\"middle\\" font-size=\\"5\\" fill=\\"#222\\" font-family=\\"monospace\\" font-weight=\\"bold\\">BME280</text><circle cx=\\"44\\" cy=\\"45\\" r=\\"5\\" fill=\\"#999\\"/></svg>", "tags": ["sensor", "i2c", "temperature", "pressure", "humidity", "bme280", "weather", "barometer"], "properties": [{"name": "i2cAddress", "type": "string", "defaultValue": "0x76", "control": "select", "options": ["0x76", "0x77"], "description": "I2C address. On the real board SDO picks it: 0x76 with SDO to GND, 0x77 with SDO to VDDIO. Give a second BME280 on the bus the other one.", "label": "I2C address"}], "defaultValues": {"i2cAddress": "0x76"}, "pinCount": 4, "id": "bme280", "tagName": "velxio-bme280", "name": "BME280 (Temperature + Pressure + Humidity)", "category": "sensors", "description": "I2C environmental sensor with temperature, pressure and relative humidity. Addresses 0x76 and 0x77."}') )

# The generated registry reports pinCount=0 for the ordinary resistor family,
# although the shared Wokwi resistor element has two pins. Correct that known
# metadata defect here rather than presenting it as a pinless component.
for _part in _CATALOGUE:
    if _part['id'] == 'resistor' or _part['id'].startswith('resistor-'):
        _part['pinCount'] = 2
    if _part['id'] == 'instr-voltmeter':
        _part.update(description='SPICE probe: measures voltage between V+ and V-.',
                     tags=['voltmeter', 'meter', 'probe', 'instrument', 'spice', 'multimeter', 'dmm'])
    if _part['id'] == 'instr-ammeter':
        _part.update(description='SPICE probe: measures current through its body; connect in series.',
                     tags=['ammeter', 'meter', 'probe', 'instrument', 'spice', 'current', 'multimeter', 'dmm'])
# Locally implemented passive magnetic contact, also in the public catalogue.
_CATALOGUE.append(json.loads('{"id": "reed-switch", "tagName": "velxio-reed-switch", "name": "Reed Switch (Magnetic Door Contact)", "category": "input", "description": "Normally-open two-terminal magnetic contact. Click the magnet to close the contact; click again to open it. The contact is passive and non-polar; wire an appropriate pull-up or pull-down. The model does not simulate magnet distance, bounce, hysteresis or contact ratings. GPIO input requires a board using SPICE-driven digital inputs; Linux Raspberry Pi guest GPIO is not supported by this contact model.", "properties": [{"name": "closed", "type": "boolean", "defaultValue": false, "control": "boolean", "description": "Magnet near: contact closed"}], "defaultValues": {"closed": false}, "pinCount": 2, "tags": ["reed", "switch", "magnetic", "door", "contact", "sensor", "magnet", "normally open"], "thumbnail": ""}'))
# Local UID-only MFRC522 model for backend-only deployments.
_CATALOGUE.append(json.loads('{"id": "mfrc522", "tagName": "velxio-mfrc522", "name": "MFRC522 RFID Reader (SPI UID)", "category": "communication", "description": "SPI MFRC522 single virtual ISO14443-A card with 4-byte UID; click to present/remove. UID reading only, no authentication or card memory. Tab-local boards only; power and RF not modeled.", "properties": [{"name": "uid", "type": "string", "defaultValue": "DE AD BE EF", "control": "text", "description": "Four hexadecimal UID bytes (e.g. DE AD BE EF)"}, {"name": "present", "type": "boolean", "defaultValue": true, "control": "boolean", "description": "Virtual card in field"}], "defaultValues": {"uid": "DE AD BE EF", "present": true}, "pinCount": 8, "tags": ["rfid", "nfc", "rc522", "mfrc522", "spi", "uid", "mifare"], "thumbnail": ""}'))

# Local SIM800L model: match the public metadata in backend-only deployments.
_CATALOGUE.append(json.loads('{"id":"sim800l","tagName":"velxio-sim800l","name":"SIM800L (virtual local SMS)","category":"communication","description":"Virtual 9600 baud UART AT modem. Local text SMS between uniquely numbered SIM800L instances; default +15550000001 self-loops. No real GSM or network traffic.","properties":[{"name":"phoneNumber","type":"string","defaultValue":"+15550000001"}],"defaultValues":{"phoneNumber":"+15550000001"},"pinCount":4,"tags":["sim800l","gsm","uart","serial","at","sms","virtual","local"]}'))
_CATALOGUE.append(json.loads('{"id": "sx1276", "tagName": "velxio-sx1276", "name": "SX1276/78 (virtual local LoRa)", "category": "communication", "description": "LoRa-only SX1276-style SPI radio: local in-memory packets between compatible running components; no real RF or network. SPI mode 0. See simulation limits.", "properties": [], "defaultValues": {}, "pinCount": 8, "tags": ["sx1276", "sx1278", "lora", "radio", "spi", "virtual", "local"], "thumbnail": "<svg xmlns=\\"http://www.w3.org/2000/svg\\" width=\\"64\\" height=\\"64\\"><rect x=\\"4\\" y=\\"4\\" width=\\"56\\" height=\\"56\\" rx=\\"4\\" fill=\\"#174c75\\"/><rect x=\\"15\\" y=\\"16\\" width=\\"38\\" height=\\"29\\" fill=\\"#c2c9c8\\"/><text x=\\"34\\" y=\\"33\\" text-anchor=\\"middle\\" font-size=\\"7\\">SX1276</text></svg>"}'))
_CATALOGUE.append(json.loads("{\"id\": \"ble-uart-virtual\", \"tagName\": \"velxio-ble-uart-virtual\", \"name\": \"BLE-like UART (virtual local)\", \"category\": \"communication\", \"description\": \"Virtual local BLE-like UART link between simulated modules; no real Bluetooth or network. 9600 baud 8N1 AT commands, see docs/simulation/ble-uart.md.\", \"thumbnail\": \"<svg xmlns=\\\"http://www.w3.org/2000/svg\\\" width=\\\"64\\\" height=\\\"64\\\"><rect x=\\\"4\\\" y=\\\"8\\\" width=\\\"56\\\" height=\\\"48\\\" rx=\\\"4\\\" fill=\\\"#195c91\\\"/><rect x=\\\"21\\\" y=\\\"17\\\" width=\\\"32\\\" height=\\\"23\\\" fill=\\\"#c6c8c4\\\"/><text x=\\\"37\\\" y=\\\"31\\\" text-anchor=\\\"middle\\\" font-family=\\\"monospace\\\" font-size=\\\"7\\\">BLE UART</text><text x=\\\"32\\\" y=\\\"50\\\" text-anchor=\\\"middle\\\" font-family=\\\"monospace\\\" font-size=\\\"6\\\" fill=\\\"white\\\">VIRTUAL</text></svg>\", \"properties\": [], \"defaultValues\": {}, \"pinCount\": 4, \"tags\": [\"ble\", \"bluetooth\", \"uart\", \"serial\", \"virtual\", \"wireless\", \"at\"]}"))
# Presentation fields also match the checked-in frontend registry.

_LOCAL_CATALOGUE_PRESENTATION = {'dc-motor-5v': {'tagName': 'velxio-dc-motor-5v', 'thumbnail': '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="90" viewBox="0 0 100 90" role="img" aria-label="5V DC MOTOR"><path d="M0 45h16M84 45h16" stroke="#64748b" stroke-width="2"/><rect x="16" y="10" width="68" height="65" rx="12" fill="#cbd5e1" stroke="#334155"/><circle cx="50" cy="42" r="24" fill="#f8fafc" stroke="#475569"/><g fill="#2563eb"><path d="M50 42V22Q63 25 53 42M50 42H70Q67 55 50 45M50 42v20Q37 59 47 42M50 42H30Q33 29 50 39"/><circle cx="50" cy="42" r="4" fill="#0f172a"/></g><text x="2" y="38" fill="#0f172a" font-size="9">+</text><text x="92" y="38" fill="#0f172a" font-size="9">−</text><text x="50" y="85" text-anchor="middle" font-size="8" fill="#0f172a">5V DC MOTOR</text></svg>'}, 'water-pump-5v': {'tagName': 'velxio-water-pump-5v', 'thumbnail': '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="90" viewBox="0 0 100 90" role="img" aria-label="5V WATER PUMP"><path d="M0 45h16M84 45h16" stroke="#64748b" stroke-width="2"/><rect x="16" y="10" width="68" height="65" rx="12" fill="#cbd5e1" stroke="#334155"/><circle cx="50" cy="42" r="24" fill="#f8fafc" stroke="#475569"/><g fill="#2563eb"><path d="M50 42V22Q63 25 53 42M50 42H70Q67 55 50 45M50 42v20Q37 59 47 42M50 42H30Q33 29 50 39"/><circle cx="50" cy="42" r="4" fill="#0f172a"/></g><text x="2" y="38" fill="#0f172a" font-size="9">+</text><text x="92" y="38" fill="#0f172a" font-size="9">−</text><text x="50" y="85" text-anchor="middle" font-size="8" fill="#0f172a">5V WATER PUMP</text></svg>'}, 'solenoid-valve-5v': {'tagName': 'velxio-solenoid-valve-5v', 'thumbnail': '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" rx="4" fill="#1a2332"/><path d="M3 31h10m38 0h10" stroke="#cbd5e1" stroke-width="2"/><rect x="13" y="13" width="38" height="35" rx="3" fill="#a16207"/><path d="M20 15v31m8-31v31m8-31v31m8-31v31" stroke="#fbbf24"/><rect x="19" y="49" width="26" height="8" fill="#94a3b8"/></svg>'}, 'mosfet-driver-2n7000': {'tagName': 'velxio-mosfet-driver-2n7000', 'thumbnail': '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" rx="4" fill="#1a2332"/><rect x="10" y="8" width="44" height="48" rx="4" fill="#166534"/><rect x="23" y="20" width="18" height="23" fill="#111827"/><text x="32" y="34" text-anchor="middle" fill="white" font-size="6">2N7000</text><path d="M0 20h10M0 44h10m44-12h10" stroke="#cbd5e1" stroke-width="2"/></svg>'}, 'neopixel-strip': {'tagName': 'velxio-neopixel-strip', 'thumbnail': ''}, 'sim800l': {'thumbnail': '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect x="4" y="8" width="56" height="48" rx="4" fill="#9b2028"/><rect x="21" y="17" width="32" height="23" rx="2" fill="#c6c8c4"/><text x="37" y="31" text-anchor="middle" font-family="monospace" font-size="7" fill="#333">SIM800L</text><text x="32" y="50" text-anchor="middle" font-family="monospace" font-size="6" fill="white">LOCAL SMS</text></svg>'}}
for _part in _CATALOGUE:
    _part.update(_LOCAL_CATALOGUE_PRESENTATION.get(_part['id'], {}))
_PARTS = {p['id']: p for p in _CATALOGUE}
# The generated public registry reports zero for these real pinInfo arrays.
# Correct the offline tool's view without changing the embedded source copy.
for _id, _count in (('hc-sr04', 4), ('servo', 3), ('pushbutton', 4), ('pushbutton-6mm', 4)):
    _PARTS[_id] = {**_PARTS[_id], 'pinCount': _count}
# pinInfo from @wokwi/elements 1.9.2, as pinned by frontend/package.json.
# Only component wrappers with source-verified static layout are transformed.
# Board rotation/scale use the editor footprint-centre transform.
_UNO_PINS = dict(zip(
    ['A5.2','A4.2','AREF','GND.1','13','12','11','10','9','8','7','6','5','4','3','2','1','0'],
    [(x,9) for x in [87,97,106,115.5,125,134.5,144,153.5,163,173,189,198.5,208,217.5,227,236.5,246,255.5]]))
_UNO_PINS.update(dict(zip(['IOREF','RESET','3.3V','5V','GND.2','GND.3','VIN','A0','A1','A2','A3','A4','A5'],
    [(x,191.5) for x in [131,140.5,150,160,169.5,179,188.5,208,217.5,227,236.5,246,255.5]])))
# Static pinInfo copied from native frontend Pico/ESP32 and STM32 elements, and
# footprints from utils/boardGeometry.ts. Kept embedded for backend-only
# deployments; tests compare against those authoritative source definitions.
_BOARD_GEOMETRY = {'raspberry-pi-pico': ((105, 264),
                       {'GP0': (8, 17),
                        'GP1': (8, 30),
                        'GND.1': (8, 42),
                        'GP2': (8, 55),
                        'GP3': (8, 68),
                        'GP4': (8, 81),
                        'GP5': (8, 93),
                        'GND.2': (8, 106),
                        'GP6': (8, 119),
                        'GP7': (8, 131),
                        'GP8': (8, 144),
                        'GP9': (8, 157),
                        'GND.3': (8, 169),
                        'GP10': (8, 182),
                        'GP11': (8, 195),
                        'GP12': (8, 207),
                        'GP13': (8, 220),
                        'GND.4': (8, 233),
                        'GP14': (8, 246),
                        'GP15': (8, 258),
                        'GP16': (97, 258),
                        'GP17': (97, 246),
                        'GND.5': (97, 233),
                        'GP18': (97, 220),
                        'GP19': (97, 207),
                        'GP20': (97, 195),
                        'GP21': (97, 182),
                        'GND.6': (97, 169),
                        'GP22': (97, 157),
                        'RUN': (97, 144),
                        'GP26': (97, 131),
                        'A0': (97, 131),
                        'GP27': (97, 119),
                        'A1': (97, 119),
                        'GND.7': (97, 106),
                        'GP28': (97, 93),
                        'A2': (97, 93),
                        'ADC_VREF': (97, 81),
                        '3V3': (97, 68),
                        '3V3_EN': (97, 55),
                        'GND.8': (97, 42),
                        'VSYS': (97, 30),
                        'VBUS': (97, 17),
                        'GP25': (40, 14)}),
 'pi-pico-w': ((105, 264),
               {'GP0': (8, 17),
                'GP1': (8, 30),
                'GND.1': (8, 42),
                'GP2': (8, 55),
                'GP3': (8, 68),
                'GP4': (8, 81),
                'GP5': (8, 93),
                'GND.2': (8, 106),
                'GP6': (8, 119),
                'GP7': (8, 131),
                'GP8': (8, 144),
                'GP9': (8, 157),
                'GND.3': (8, 169),
                'GP10': (8, 182),
                'GP11': (8, 195),
                'GP12': (8, 207),
                'GP13': (8, 220),
                'GND.4': (8, 233),
                'GP14': (8, 246),
                'GP15': (8, 258),
                'GP16': (97, 258),
                'GP17': (97, 246),
                'GND.5': (97, 233),
                'GP18': (97, 220),
                'GP19': (97, 207),
                'GP20': (97, 195),
                'GP21': (97, 182),
                'GND.6': (97, 169),
                'GP22': (97, 157),
                'RUN': (97, 144),
                'GP26': (97, 131),
                'A0': (97, 131),
                'GP27': (97, 119),
                'A1': (97, 119),
                'GND.7': (97, 106),
                'GP28': (97, 93),
                'A2': (97, 93),
                'ADC_VREF': (97, 81),
                '3V3': (97, 68),
                '3V3_EN': (97, 55),
                'GND.8': (97, 42),
                'VSYS': (97, 30),
                'VBUS': (97, 17),
                'GP25': (40, 14)}),
 'esp32': ((141, 265),
           {'EN': (6, 29),
            'VP': (6, 42),
            'VN': (6, 54),
            '34': (6, 67),
            '35': (6, 80),
            '32': (6, 93),
            '33': (6, 105),
            '25': (6, 118),
            '26': (6, 131),
            '27': (6, 143),
            '14': (6, 156),
            '12': (6, 169),
            '13': (6, 181),
            'GND': (6, 194),
            'VIN': (6, 207),
            '3V3': (134, 207),
            'GND2': (134, 194),
            '15': (134, 181),
            '2': (134, 169),
            '4': (134, 156),
            'RX2': (134, 143),
            '16': (134, 143),
            'TX2': (134, 131),
            '17': (134, 131),
            '5': (134, 118),
            '18': (134, 105),
            '19': (134, 93),
            '21': (134, 80),
            'RX0': (134, 67),
            'TX0': (134, 54),
            '22': (134, 42),
            '23': (134, 29)}),
 'esp32-s3': ((128, 350),
              {'3V3.1': (7, 38),
               '3V3.2': (7, 51),
               'RST': (7, 64),
               '4': (7, 76),
               '5': (7, 89),
               '6': (7, 102),
               '7': (7, 115),
               '15': (7, 127),
               '16': (7, 140),
               '17': (7, 153),
               '18': (7, 166),
               '8': (7, 178),
               '3': (7, 191),
               '46': (7, 203),
               '9': (7, 216),
               '10': (7, 229),
               '11': (7, 242),
               '12': (7, 254),
               '13': (7, 267),
               '14': (7, 280),
               '5V': (7, 292),
               'GND.1': (7, 305),
               'GND.2': (121, 38),
               'TX': (121, 51),
               'RX': (121, 64),
               '1': (121, 76),
               '2': (121, 89),
               '42': (121, 102),
               '41': (121, 115),
               '40': (121, 127),
               '39': (121, 140),
               '38': (121, 153),
               '37': (121, 166),
               '36': (121, 178),
               '35': (121, 191),
               '0': (121, 203),
               '45': (121, 216),
               '48': (121, 229),
               '47': (121, 242),
               '21': (121, 254),
               '20': (121, 267),
               '19': (121, 280),
               'GND.3': (121, 292),
               'GND.4': (121, 305)}),
 'esp32-c3': ((127, 215),
              {'GND.1': (5, 26),
               '3V3.1': (5, 39),
               '3V3.2': (5, 51),
               '2': (5, 64),
               '3': (5, 77),
               'GND.2': (5, 89),
               'RST': (5, 102),
               'GND.3': (5, 115),
               '0': (5, 127),
               '1': (5, 140),
               '10': (5, 153),
               'GND.4': (5, 166),
               '5V.1': (5, 178),
               '5V.2': (5, 191),
               'GND.5': (5, 204),
               'GND.6': (121, 204),
               '19': (121, 191),
               '18': (121, 178),
               'GND.7': (121, 166),
               '4': (121, 153),
               '5': (121, 140),
               '6': (121, 127),
               '7': (121, 115),
               'GND.8': (121, 102),
               '8': (121, 89),
               '9': (121, 77),
               'GND.9': (121, 64),
               'RX': (121, 51),
               'TX': (121, 39),
               'GND.10': (121, 26)}),
 'esp32-devkit-c-v4': ((140, 283),
                       {'3V3': (6, 38),
                        'EN': (6, 51),
                        'VP': (6, 64),
                        'VN': (6, 76),
                        '34': (6, 89),
                        '35': (6, 102),
                        '32': (6, 114),
                        '33': (6, 127),
                        '25': (6, 140),
                        '26': (6, 152),
                        '27': (6, 165),
                        '14': (6, 178),
                        '12': (6, 191),
                        'GND.1': (6, 203),
                        '13': (6, 216),
                        'D2': (6, 229),
                        'D3': (6, 241),
                        'CMD': (6, 254),
                        '5V': (6, 267),
                        'GND.2': (133, 38),
                        '23': (133, 51),
                        '22': (133, 64),
                        'TX': (133, 76),
                        'RX': (133, 89),
                        '21': (133, 102),
                        'GND.3': (133, 114),
                        '19': (133, 127),
                        '18': (133, 140),
                        '5': (133, 152),
                        '17': (133, 165),
                        '16': (133, 178),
                        '4': (133, 191),
                        '0': (133, 203),
                        '2': (133, 216),
                        '15': (133, 229),
                        'D1': (133, 241),
                        'D0': (133, 254),
                        'CLK': (133, 267)}),
 'esp32-cam': ((136, 202),
               {'5V.1': (10, 25),
                'GND.1': (10, 37),
                '12': (10, 50),
                '13': (10, 63),
                '15': (10, 76),
                '14': (10, 88),
                '2': (10, 101),
                '4': (10, 114),
                '3V3': (124, 25),
                '16': (124, 37),
                '0': (124, 50),
                'GND.2': (124, 63),
                'VCC': (124, 76),
                'RX': (124, 88),
                'TX': (124, 101),
                'GND.3': (124, 114)}),
 'wemos-lolin32-lite': ((128, 250),
                        {'VP': (7, 37),
                         'VN': (7, 50),
                         'EN': (7, 62),
                         'GPIO34': (7, 75),
                         'GPIO35': (7, 88),
                         'GPIO32': (7, 100),
                         'GPIO33': (7, 113),
                         'GPIO25': (7, 126),
                         'GPIO26': (7, 139),
                         'GPIO27': (7, 151),
                         'GPIO14': (7, 164),
                         'GPIO12': (7, 177),
                         'GND': (7, 189),
                         'GPIO13': (121, 189),
                         'GPIO15': (121, 177),
                         'GPIO2': (121, 164),
                         'GPIO0': (121, 151),
                         'GPIO4': (121, 139),
                         'GPIO16': (121, 126),
                         'GPIO17': (121, 113),
                         'GPIO5': (121, 100),
                         'GPIO18': (121, 88),
                         'GPIO23': (121, 75),
                         'GPIO19': (121, 62),
                         'GPIO22': (121, 50),
                         '3V': (121, 37)}),
 'arduino-nano-esp32': ((217, 90),
                        {'D12': (24, 8),
                         'D11': (37, 8),
                         'D10': (49, 8),
                         'D9': (62, 8),
                         'D8': (75, 8),
                         'D7': (88, 8),
                         'D6': (100, 8),
                         'D5': (113, 8),
                         'D4': (126, 8),
                         'D3': (138, 8),
                         'D2': (151, 8),
                         'GND.1': (164, 8),
                         'RST': (176, 8),
                         'RX0': (189, 8),
                         'TX1': (202, 8),
                         'D13': (24, 84),
                         '3V3': (37, 84),
                         'B0': (49, 84),
                         'A0': (62, 84),
                         'A1': (75, 84),
                         'A2': (88, 84),
                         'A3': (100, 84),
                         'A4': (113, 84),
                         'A5': (126, 84),
                         'A6': (138, 84),
                         'A7': (151, 84),
                         'VBUS': (164, 84),
                         'B1': (176, 84),
                         'GND.2': (189, 84),
                         'VIN': (202, 84)}),
 'aitewinrobot-esp32c3-supermini': ((90, 123),
                                    {'5': (7, 16),
                                     '6': (7, 29),
                                     '7': (7, 42),
                                     '8': (7, 54),
                                     '9': (7, 67),
                                     '10': (7, 80),
                                     'RX': (7, 92),
                                     'TX': (7, 105),
                                     '5V': (84, 16),
                                     'GND': (84, 29),
                                     '3V3': (84, 42),
                                     '4': (84, 54),
                                     '3': (84, 67),
                                     '2': (84, 80),
                                     '1': (84, 92),
                                     '0': (84, 105)}),
 'xiao-esp32-c3': ((91, 117),
                   {'D0': (7, 25),
                    'D1': (7, 37),
                    'D2': (7, 50),
                    'D3': (7, 63),
                    'D4': (7, 75),
                    'D5': (7, 88),
                    'D6': (7, 101),
                    'D7': (83, 101),
                    'D8': (83, 88),
                    'D9': (83, 75),
                    'D10': (83, 63),
                    '3V3': (83, 50),
                    'GND': (83, 37),
                    '5V': (83, 25)}),
 'xiao-esp32-s3': ((91, 117),
                   {'D0': (7, 25),
                    'D1': (7, 37),
                    'D2': (7, 50),
                    'D3': (7, 63),
                    'D4': (7, 75),
                    'D5': (7, 88),
                    'D6': (7, 101),
                    'D7': (83, 101),
                    'D8': (83, 88),
                    'D9': (83, 75),
                    'D10': (83, 63),
                    '3V3': (83, 50),
                    'GND': (83, 37),
                    '5V': (83, 25),
                    'MTMS': (27, 111),
                    'MTDI': (39, 111),
                    'MTCK': (51, 111),
                    'MTDO': (63, 111)})}
# STM32 pinInfo uses first-match resolution for repeated ground/power labels.
_BOARD_GEOMETRY.update({'stm32-bluepill': ((114, 271),
                    {'PB12': (18, 14),
                     'PB13': (18, 27),
                     'PB14': (18, 40),
                     'PB15': (18, 53),
                     'PA8': (18, 65),
                     'PA9': (18, 78),
                     'PA10': (18, 91),
                     'PA11': (18, 103),
                     'PA12': (18, 116),
                     'PA15': (18, 129),
                     'PB3': (18, 142),
                     'PB4': (18, 154),
                     'PB5': (18, 167),
                     'PB6': (18, 180),
                     'PB7': (18, 192),
                     'PB8': (18, 205),
                     'PB9': (18, 218),
                     '5V': (18, 230),
                     'GND': (18, 243),
                     '3V3': (18, 256),
                     'NRST': (96, 53),
                     'PB11': (96, 65),
                     'PB10': (96, 78),
                     'PB1': (96, 91),
                     'PB0': (96, 103),
                     'PA7': (96, 116),
                     'PA6': (96, 129),
                     'PA5': (96, 142),
                     'PA4': (96, 154),
                     'PA3': (96, 167),
                     'PA2': (96, 180),
                     'PA1': (96, 192),
                     'PA0': (96, 205),
                     'PC15': (96, 218),
                     'PC14': (96, 230),
                     'PC13': (96, 243),
                     'VBAT': (96, 256)}),
 'stm32-bluepill-f103cb': ((114, 271),
                           {'PB12': (18, 14),
                            'PB13': (18, 27),
                            'PB14': (18, 40),
                            'PB15': (18, 53),
                            'PA8': (18, 65),
                            'PA9': (18, 78),
                            'PA10': (18, 91),
                            'PA11': (18, 103),
                            'PA12': (18, 116),
                            'PA15': (18, 129),
                            'PB3': (18, 142),
                            'PB4': (18, 154),
                            'PB5': (18, 167),
                            'PB6': (18, 180),
                            'PB7': (18, 192),
                            'PB8': (18, 205),
                            'PB9': (18, 218),
                            '5V': (18, 230),
                            'GND': (18, 243),
                            '3V3': (18, 256),
                            'NRST': (96, 53),
                            'PB11': (96, 65),
                            'PB10': (96, 78),
                            'PB1': (96, 91),
                            'PB0': (96, 103),
                            'PA7': (96, 116),
                            'PA6': (96, 129),
                            'PA5': (96, 142),
                            'PA4': (96, 154),
                            'PA3': (96, 167),
                            'PA2': (96, 180),
                            'PA1': (96, 192),
                            'PA0': (96, 205),
                            'PC15': (96, 218),
                            'PC14': (96, 230),
                            'PC13': (96, 243),
                            'VBAT': (96, 256)}),
 'stm32-blackpill': ((103, 266),
                     {'VBAT': (13, 16),
                      'PC13': (13, 28),
                      'PC14': (13, 41),
                      'PC15': (13, 54),
                      'NRST': (13, 67),
                      'PA0': (13, 79),
                      'PA1': (13, 92),
                      'PA2': (13, 105),
                      'PA3': (13, 117),
                      'PA4': (13, 130),
                      'PA5': (13, 143),
                      'PA6': (13, 155),
                      'PA7': (13, 168),
                      'PB0': (13, 181),
                      'PB1': (13, 194),
                      'PB2': (13, 206),
                      'PB10': (13, 219),
                      '3V3': (13, 232),
                      'GND': (13, 244),
                      '5V': (13, 257),
                      'PB9': (89, 53),
                      'PB8': (89, 65),
                      'PB7': (89, 78),
                      'PB6': (89, 91),
                      'PB5': (89, 103),
                      'PB4': (89, 116),
                      'PB3': (89, 129),
                      'PA15': (89, 142),
                      'PA12': (89, 154),
                      'PA11': (89, 167),
                      'PA10': (89, 180),
                      'PA9': (89, 192),
                      'PA8': (89, 205),
                      'PB15': (89, 218),
                      'PB14': (89, 230),
                      'PB13': (89, 243),
                      'PB12': (89, 256)}),
 'stm32-blackpill-f401': ((103, 266),
                          {'VBAT': (13, 16),
                           'PC13': (13, 28),
                           'PC14': (13, 41),
                           'PC15': (13, 54),
                           'NRST': (13, 67),
                           'PA0': (13, 79),
                           'PA1': (13, 92),
                           'PA2': (13, 105),
                           'PA3': (13, 117),
                           'PA4': (13, 130),
                           'PA5': (13, 143),
                           'PA6': (13, 155),
                           'PA7': (13, 168),
                           'PB0': (13, 181),
                           'PB1': (13, 194),
                           'PB2': (13, 206),
                           'PB10': (13, 219),
                           '3V3': (13, 232),
                           'GND': (13, 244),
                           '5V': (13, 257),
                           'PB9': (89, 53),
                           'PB8': (89, 65),
                           'PB7': (89, 78),
                           'PB6': (89, 91),
                           'PB5': (89, 103),
                           'PB4': (89, 116),
                           'PB3': (89, 129),
                           'PA15': (89, 142),
                           'PA12': (89, 154),
                           'PA11': (89, 167),
                           'PA10': (89, 180),
                           'PA9': (89, 192),
                           'PA8': (89, 205),
                           'PB15': (89, 218),
                           'PB14': (89, 230),
                           'PB13': (89, 243),
                           'PB12': (89, 256)}),
 'stm32-f4-discovery': ((158, 235),
                        {'3V3': (9, 30.5),
                         'GND': (9, 43.5),
                         'PA0': (9, 56.5),
                         'PA1': (9, 69.5),
                         'PA2': (9, 82.5),
                         'PA3': (9, 95.5),
                         'PA4': (9, 108.5),
                         'PA5': (9, 121.5),
                         'PA6': (9, 134.5),
                         'PA7': (9, 147.5),
                         'PB0': (9, 160.5),
                         'PB1': (9, 173.5),
                         'PB2': (9, 186.5),
                         'PE0': (9, 199.5),
                         'PE1': (9, 212.5),
                         '5V': (149, 30.5),
                         'PD12': (149, 56.5),
                         'PD13': (149, 69.5),
                         'PD14': (149, 82.5),
                         'PD15': (149, 95.5),
                         'PC0': (149, 108.5),
                         'PC1': (149, 121.5),
                         'PC2': (149, 134.5),
                         'PC3': (149, 147.5),
                         'PB6': (149, 160.5),
                         'PB7': (149, 173.5),
                         'PB8': (149, 186.5),
                         'PB9': (149, 199.5),
                         'PE2': (149, 212.5)}),
 'stm32-olimex-h405': ((158, 196),
                       {'3V3': (9, 30.5),
                        'GND': (9, 43.5),
                        'PA0': (9, 56.5),
                        'PA1': (9, 69.5),
                        'PA2': (9, 82.5),
                        'PA3': (9, 95.5),
                        'PB6': (9, 108.5),
                        'PB7': (9, 121.5),
                        'PB8': (9, 134.5),
                        'PB9': (9, 147.5),
                        'PC0': (9, 160.5),
                        'PC1': (9, 173.5),
                        '5V': (149, 30.5),
                        'PC12': (149, 56.5),
                        'PC10': (149, 69.5),
                        'PC11': (149, 82.5),
                        'PA4': (149, 95.5),
                        'PA5': (149, 108.5),
                        'PA6': (149, 121.5),
                        'PA7': (149, 134.5),
                        'PB0': (149, 147.5),
                        'PB1': (149, 160.5),
                        'PB10': (149, 173.5)}),
 'stm32-netduino-plus2': ((158, 196),
                          {'3V3': (9, 30.5),
                           'GND': (9, 43.5),
                           'PA0': (9, 56.5),
                           'PA1': (9, 69.5),
                           'PA2': (9, 82.5),
                           'PA3': (9, 95.5),
                           'PA4': (9, 108.5),
                           'PA5': (9, 121.5),
                           'PB6': (9, 134.5),
                           'PB7': (9, 147.5),
                           'PB8': (9, 160.5),
                           'PB9': (9, 173.5),
                           '5V': (149, 30.5),
                           'PA10': (149, 56.5),
                           'PB11': (149, 69.5),
                           'PC0': (149, 82.5),
                           'PC1': (149, 95.5),
                           'PC2': (149, 108.5),
                           'PC3': (149, 121.5),
                           'PA6': (149, 134.5),
                           'PA7': (149, 147.5),
                           'PB0': (149, 160.5),
                           'PB1': (149, 173.5)}),
 'stm32-netduino2': ((158, 196),
                     {'3V3': (9, 30.5),
                      'GND': (9, 43.5),
                      'PA0': (9, 56.5),
                      'PA1': (9, 69.5),
                      'PA2': (9, 82.5),
                      'PA3': (9, 95.5),
                      'PA4': (9, 108.5),
                      'PA5': (9, 121.5),
                      'PB6': (9, 134.5),
                      'PB7': (9, 147.5),
                      'PB8': (9, 160.5),
                      'PB9': (9, 173.5),
                      '5V': (149, 30.5),
                      'PA10': (149, 56.5),
                      'PB11': (149, 69.5),
                      'PC0': (149, 82.5),
                      'PC1': (149, 95.5),
                      'PC2': (149, 108.5),
                      'PC3': (149, 121.5),
                      'PA6': (149, 134.5),
                      'PA7': (149, 147.5),
                      'PB0': (149, 160.5),
                      'PB1': (149, 173.5)})})
_BOARD_GEOMETRY['arduino-uno'] = ((274, 202), _UNO_PINS)

# Exact header names and coordinates from pi40PinHeader.ts and each board's
# wrapper. Repeated power/ground names resolve to the first pad, matching the
# editor's .find() lookup. Do not invent physical-number or GPIO aliases.
_PI40_NAMES = (
    '3V3', '5V', 'GPIO2', '5V', 'GPIO3', 'GND', 'GPIO4', 'GPIO14',
    'GND', 'GPIO15', 'GPIO17', 'GPIO18', 'GPIO27', 'GND', 'GPIO22', 'GPIO23',
    '3V3', 'GPIO24', 'GPIO10', 'GND', 'GPIO9', 'GPIO25', 'GPIO11', 'GPIO8',
    'GND', 'GPIO7', 'ID_SD', 'ID_SC', 'GPIO5', 'GND', 'GPIO6', 'GPIO12',
    'GPIO13', 'GND', 'GPIO19', 'GPIO16', 'GPIO26', 'GPIO20', 'GND', 'GPIO21')

def _pi_header(x, step, edge, inner, scale=1):
    pins = {}
    for index, name in enumerate(_PI40_NAMES):
        pins.setdefault(name, ((x + (index // 2) * step) * scale,
                               (inner if index % 2 == 0 else edge) * scale))
    return pins

_BOARD_GEOMETRY.update({
    'raspberry-pi-zero': ((250, 121), _pi_header(82, 25.4, 31, 56.4, 250/650)),
    'raspberry-pi-1': ((330, 216), _pi_header(72, 25.4, 42, 67.4, 330/884)),
    'raspberry-pi-2': ((330, 216), _pi_header(72, 25.4, 42, 67.4, 330/884)),
    'raspberry-pi-3': ((320, 205), _pi_header(35.8, 8.89, 6.3, 15.2)),
    'raspberry-pi-4': ((330, 215), _pi_header(108, 25.8, 26, 51, 330/925)),
    'raspberry-pi-5': ((330, 219), _pi_header(97.7, 29.6, 28.8, 58.3, 330/1024)),
})


# pinInfo for local Velxio elements (not part of @wokwi/elements).
_LOCAL_STATIC_PINS = {
}

# Constructor-assigned literal pinInfo in @wokwi/elements 1.9.2. The
# component ID maps to the same-named wokwi tag in components-metadata.json;
# tests compare every pad with the installed source and check that mapping.
# These tables deliberately cover only unrotated wrappers: offsetWidth/Height
# are browser layout results, not provided by the public metadata. Do not
# infer a rotation pivot or use these tables if pinInfo was overridden.
_WOKWI_STATIC_PINS = {'analog-joystick': {'VCC': (33.0, 115.8),
                     'VERT': (42.6012, 115.8),
                     'HORZ': (52.2024, 115.8),
                     'SEL': (61.8036, 115.8),
                     'GND': (71.4048, 115.8)},
 'buzzer': {'1': (27.0, 84.0), '2': (37.0, 84.0)},
 'dht22': {'VCC': (15.0, 114.9), 'SDA': (24.5, 114.9), 'NC': (34.1, 114.9), 'GND': (43.8, 114.9)},
 'franzininho': {'GND.1': (218.5, 23.3),
                 'VCC.1': (218.5, 32.9),
                 'PB4': (218.5, 42.5),
                 'PB5': (218.5, 52.2),
                 'PB3': (218.5, 61.7),
                 'PB2': (218.5, 71.2),
                 'PB1': (218.5, 80.9),
                 'PB0': (218.5, 90.5),
                 'VIN': (132.7, 8.1),
                 'GND.2': (142.9, 8.1),
                 'VCC.2': (153.0, 8.1)},
 'hc-sr04': {'VCC': (71.3, 94.5), 'TRIG': (81.3, 94.5), 'ECHO': (91.3, 94.5), 'GND': (101.3, 94.5)},
 'ili9341': {'VCC': (48.3, 287.2),
             'GND': (57.9012, 287.2),
             'CS': (67.5024, 287.2),
             'RST': (77.1036, 287.2),
             'D/C': (86.7048, 287.2),
             'MOSI': (96.306, 287.2),
             'SCK': (105.9072, 287.2),
             'LED': (115.5084, 287.2),
             'MISO': (125.1096, 287.2)},
 'microsd-card': {'CD': (76.734, 9.3744),
                  'DO': (76.734, 18.8622),
                  'GND': (76.734, 28.4634),
                  'SCK': (76.734, 38.178),
                  'VCC': (76.734, 47.628),
                  'DI': (76.734, 57.456),
                  'CS': (76.734, 66.906)},
 'mpu6050': {'INT': (7.28, 5.78),
             'AD0': (16.9, 5.78),
             'XCL': (26.4, 5.78),
             'XDA': (36.0, 5.78),
             'SDA': (45.6, 5.78),
             'SCL': (55.2, 5.78),
             'GND': (64.8, 5.78),
             'VCC': (74.4, 5.78)},
 'nano-rp2040-connect': {'D12': (20.1, 1.0),
                         'D11': (29.8, 1.0),
                         'D10': (39.3, 1.0),
                         'D9': (48.9, 1.0),
                         'D8': (58.5, 1.0),
                         'D7': (68.1, 1.0),
                         'D6': (77.7, 1.0),
                         'D5': (87.3, 1.0),
                         'D4': (96.9, 1.0),
                         'D3': (106.5, 1.0),
                         'D2': (116.1, 1.0),
                         'GND.1': (125.2, 1.0),
                         'RESET': (135.3, 1.0),
                         'RX': (153.9, 1.0),
                         'TX': (144.5, 1.0),
                         'D13': (20.1, 67.5),
                         '3.3V': (29.7, 67.5),
                         'AREF': (39.3, 67.5),
                         'A0': (48.8, 67.5),
                         'A1': (58.5, 67.5),
                         'A2': (68.0, 67.5),
                         'A3': (77.6, 67.5),
                         'A4': (87.3, 67.5),
                         'A5': (96.9, 67.5),
                         'A6': (106.5, 67.5),
                         'A7': (116.1, 67.5),
                         '5V': (125.5, 67.5),
                         'RESET.2': (134.9, 67.5),
                         'GND.2': (145.3, 67.5),
                         'VIN': (154.1, 67.5)},
 'photoresistor-sensor': {'VCC': (172.0, 16.0),
                          'GND': (172.0, 26.0),
                          'DO': (172.0, 35.8),
                          'AO': (172.0, 45.5)},
 'potentiometer': {'GND': (29.0, 68.5), 'SIG': (39.0, 68.5), 'VCC': (49.0, 68.5)},
 'pushbutton-6mm': {'1.l': (0.0, 2.2), '2.l': (0.0, 21.0), '1.r': (28.0, 2.2), '2.r': (28.0, 21.0)},
 'pushbutton': {'1.l': (0.0, 13.0), '2.l': (0.0, 32.0), '1.r': (67.0, 13.0), '2.r': (67.0, 32.0)},
 'rgb-led': {'R': (8.5, 44.0), 'COM': (18.0, 54.0), 'G': (26.4, 44.0), 'B': (35.7, 44.0)},
 'rotary-dialer': {'GND': (122.0, 286.0), 'DIAL': (131.6, 286.0), 'PULSE': (141.2, 286.0)},
 'servo': {'GND': (0.0, 50.0), 'V+': (0.0, 59.5), 'PWM': (0.0, 69.0)},
 'ssd1306': {'DATA': (36.5, 12.5),
             'CLK': (45.5, 12.5),
             'DC': (54.5, 12.5),
             'RST': (64.5, 12.5),
             'CS': (74.5, 12.5),
             '3V3': (83.5, 12.5),
             'VIN': (93.5, 12.5),
             'GND': (103.5, 12.0)}}

_LIMIT = 10000
_MAX_ENTRIES = 5000

class ToolError(Exception):
    pass

class OfflineUnsupported(ToolError):
    """A read-only operation was rejected before any effect."""
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code

def _need(args: dict, key: str) -> str:
    value = args.get(key)
    if not isinstance(value, str) or not value.strip() or len(value) > 1024:
        raise ToolError(f'{key} must be a non-empty string (max 1024 characters).')
    return value.strip()

def _number(v: Any, name: str) -> float:
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) or abs(v) > _LIMIT:
        raise ToolError(f'{name} must be finite and between -{_LIMIT} and {_LIMIT}.')
    return v

def _coords(args: dict) -> tuple[float, float]:
    return _number(args.get('x'), 'x'), _number(args.get('y'), 'y')

def _array(ws: dict, key: str) -> list:
    value = ws.get(key)
    if not isinstance(value, str):
        raise ToolError(f'{key} must be a JSON array string.')
    try:
        result = json.loads(value, parse_constant=lambda _: (_ for _ in ()).throw(ValueError()))
    except (ValueError, TypeError, RecursionError):
        raise ToolError(f'{key} is not valid JSON.')
    if not isinstance(result, list) or len(result) > _MAX_ENTRIES or any(not isinstance(i, dict) for i in result):
        raise ToolError(f'{key} must be an array of objects (at most {_MAX_ENTRIES}).')
    return result

def _put(ws: dict, key: str, value: list) -> None:
    ws[key] = json.dumps(value, ensure_ascii=False, separators=(',', ':'), allow_nan=False)

def _find(items: list, item_id: str, kind: str) -> dict:
    found = [x for x in items if x.get('id') == item_id]
    if len(found) != 1:
        raise ToolError(f'{kind} id "{item_id}" not found or ambiguous.')
    return found[0]

def _wires(ws: dict) -> list:
    wires = _array(ws, 'wires_json')
    for wire in wires:
        if not isinstance(wire.get('id'), str):
            raise ToolError('Malformed wire id.')
        for side in ('start', 'end'):
            ep = wire.get(side)
            if not isinstance(ep, dict) or not isinstance(ep.get('componentId'), str) or not isinstance(ep.get('pinName'), str):
                raise ToolError('Malformed wire endpoint.')
            _number(ep.get('x'), 'wire x'); _number(ep.get('y'), 'wire y')
    return wires

def _attached(wires: list, item_id: str) -> list:
    return [w for w in wires if any(w[s]['componentId'] == item_id for s in ('start','end'))]

def _groups(ws: dict) -> list:
    groups = ws.get('file_groups', [])
    if not isinstance(groups, list) or len(groups) > _MAX_ENTRIES:
        raise ToolError('file_groups must be an array.')
    for g in groups:
        if not isinstance(g, dict) or not isinstance(g.get('groupId'), str) or not isinstance(g.get('files'), list):
            raise ToolError('Malformed file group.')
        if len(g['files']) > _MAX_ENTRIES or any(not isinstance(f, dict) or not isinstance(f.get('name'), str) or not isinstance(f.get('content'), str) for f in g['files']):
            raise ToolError('Malformed file group files.')
    return groups

def _active_files(ws: dict, boards: list, create: bool = False) -> list:
    board_id = ws.get('active_board_id')
    files = ws.get('files', [])
    if not isinstance(files, list) or any(not isinstance(f, dict) or not isinstance(f.get('name'), str) or not isinstance(f.get('content'), str) for f in files):
        raise ToolError('Malformed files.')
    if not board_id:
        if boards:
            raise ToolError('active_board_id is missing; select an active board first.')
        if create: ws['files'] = files
        return files
    b = _find(boards, board_id, 'Board')
    gid = b.get('activeFileGroupId')
    if not isinstance(gid, str) or not gid:
        raise ToolError('Active board has no file group.')
    groups = _groups(ws)
    matches = [g for g in groups if g['groupId'] == gid]
    if len(matches) > 1: raise ToolError('Ambiguous active file group.')
    if not matches:
        if not create: return files
        group = {'groupId': gid, 'files': copy.deepcopy(files)}
        groups.append(group); ws['file_groups'] = groups
        return group['files']
    if not matches[0]['files'] and files:
        # buildSavePayload uses the active editor files for an empty group.
        if create: matches[0]['files'] = copy.deepcopy(files)
        else: return files
    if create: ws['file_groups'] = groups
    return matches[0]['files']

def _mirror(ws: dict, files: list, board: dict | None) -> None:
    ws['files'] = copy.deepcopy(files)
    ws['code'] = next((f['content'] for f in files if f['name'].endswith('.ino')), files[0]['content'] if files else '')
    if board: ws['board_type'] = board.get('boardKind', ws.get('board_type', 'arduino-uno'))

def _select(ws: dict, board: dict, groups: list) -> None:
    gid = board.get('activeFileGroupId')
    matches = [g for g in groups if g['groupId'] == gid]
    if len(matches) != 1: raise ToolError('Board file group is missing or ambiguous.')
    ws['active_board_id'] = board['id']
    _mirror(ws, matches[0]['files'], board)

def _property_type(entry: dict) -> str:
    """Describe the types actually accepted by _property, not UI control types."""
    default = entry.get('defaultValue')
    if isinstance(default, bool):
        return 'boolean'
    if isinstance(default, (int, float)):
        return 'number'
    # Other properties accept finite JSON scalars unless options restrict them.
    options = entry.get('options')
    if options and all(isinstance(option, str) for option in options):
        return 'string'
    return 'scalar'


def _normalize_property(meta: dict, key: str, value: Any) -> Any:
    # Compatibility for callers relying on the old LED value metadata, which
    # incorrectly described this boolean as a string. Do not coerce flip or
    # similarly named properties on other parts.
    if meta['id'] == 'led' and key == 'value' and isinstance(value, str):
        if value == 'true': return True
        if value == 'false': return False
    return value


def _property(meta: dict, key: str, value: Any) -> None:
    if key == 'rotation':
        if isinstance(value, bool) or not isinstance(value, (int, float)) or value not in (0, 90, 180, 270):
            raise ToolError('rotation must be 0, 90, 180 or 270.')
        return
    entry = next((p for p in meta.get('properties', []) if p.get('name') == key), None)
    if not entry: raise ToolError(f'Unknown property "{key}" for {meta["id"]}.')
    if isinstance(value, (dict, list)) or isinstance(value, float) and not math.isfinite(value):
        raise ToolError('Property value must be a finite scalar.')
    default = entry.get('defaultValue')
    if isinstance(default, bool) and not isinstance(value, bool):
        raise ToolError(f'{key} must be a boolean.')
    if isinstance(default, (int, float)) and not isinstance(default, bool) and (isinstance(value, bool) or not isinstance(value, (int, float))):
        raise ToolError(f'{key} must be a number.')
    if meta['id'] == 'mfrc522' and key == 'uid':
        # Match the virtual reader's parseUid: four hex bytes, with optional
        # whitespace, colons or hyphens, but not the ISO14443 cascade tag.
        uid = re.sub(r'[\s:-]', '', value) if isinstance(value, str) else ''
        if not re.fullmatch(r'[0-9a-fA-F]{8}', uid) or uid[:2] == '88':
            raise ToolError('uid must be four hexadecimal bytes and cannot start with 88.')
    if 'options' in entry and value not in entry['options']:
        raise ToolError(f'Invalid value for {key}; allowed: {entry["options"]}.')
    for field, op in (('min', lambda a,b: a < b), ('max', lambda a,b: a > b)):
        if field in entry and isinstance(value, (int,float)) and not isinstance(value,bool) and op(value, entry[field]):
            raise ToolError(f'{key} is outside its allowed range.')

def _board_pad_name(kind: str | None, pin: str) -> str:
    # The editor assistant checks exact names first, then accepts GND for
    # GND.1. The covered board elements don't describe GPIO aliases; do not
    # copy drawing-only fallbacks (e.g. D13 -> GP13 or 5V -> VIN).
    if pin == 'GND':
        _, pins = _BOARD_GEOMETRY.get(kind, (None, {}))
        if pin not in pins and 'GND.1' in pins:
            return 'GND.1'
    return pin


def _board_pin(obj: dict, pin: str):
    geometry = _BOARD_GEOMETRY.get(obj.get('boardKind'))
    if not geometry: return None
    size, pins = geometry
    pos = pins.get(pin)
    if pos is None: return None
    rotation = obj.get('rotation', 0)
    if isinstance(rotation, bool) or not isinstance(rotation, (int, float)) or not math.isfinite(rotation):
        raise ToolError('Invalid board rotation.')
    # Frontend normalizeRotation rounds to nearest quarter turn.
    angle = math.floor(rotation / 90 + .5) % 4
    scale = obj.get('scale', 1)
    if scale is None: scale = 1
    if isinstance(scale, bool) or not isinstance(scale, (int, float)) or not math.isfinite(scale):
        raise ToolError('Invalid board scale.')
    scale = min(2, max(.2, scale)) if scale > 0 else 1
    cx, cy = size[0] / 2, size[1] / 2
    dx, dy = (pos[0] - cx) * scale, (pos[1] - cy) * scale
    dx, dy = ((dx,dy),(-dy,dx),(-dx,-dy),(dy,-dx))[angle]
    return cx + dx, cy + dy


def _breadboard_pin(kind: str, pin: str):
    # Formula and names copied from velxio-elements/breadboard[-mini]-element.ts.
    mini = kind == 'breadboard-mini'
    if kind not in ('breadboard', 'breadboard-mini'): return None
    rows = {'a':19.86, 'b':27.06, 'c':34.26, 'd':41.46, 'e':48.66,
            'f':70.26, 'g':77.46, 'h':84.66, 'i':91.86, 'j':99.06} if mini else {
            'a':36, 'b':43.2, 'c':50.4, 'd':57.6, 'e':64.8,
            'f':86.4, 'g':93.6, 'h':100.8, 'i':108, 'j':115.2}
    m = re.fullmatch(r'([1-9][0-9]*)([tb])\.([a-j])', pin)
    if m:
        col, bank, row = int(m[1]), m[2], m[3]
        if col <= (17 if mini else 63) and ((bank == 't' and row in 'abcde') or (bank == 'b' and row in 'fghij')):
            return ((11.82 if mini else 10.92) + (col-1)*7.2) * 4/3, rows[row] * 4/3
    m = re.fullmatch(r'(tp|tn|bp|bn)\.([1-9][0-9]*)', pin)
    if not mini and m and int(m[2]) <= 50:
        i = int(m[2])-1
        return (25.33+(i+i//5)*7.2)*4/3, {'tn':7.2,'tp':14.4,'bn':136.8,'bp':144}[m[1]]*4/3
    return None


# DynamicComponent has a 2px border and 4px padding; calculatePinPosition
# rotates around offsetWidth/offsetHeight (integer CSSOM sizes), not the SVG
# size or pin span. Source: resistor-element.js, capacitor/inductor/
# capacitor-electrolytic/junction-element.ts and DynamicComponent.tsx.
# Chromium offsetWidth/offsetHeight for these flex hosts: SVG mm * 96/25.4,
# plus 12px wrapper, rounded to integer (71x23, 46x65, 22x22).
def _is_resistor(kind: Any) -> bool:
    # Only catalogue resistor variants actually use wokwi-resistor.
    return isinstance(kind, str) and kind in _PARTS and (kind == 'resistor' or kind.startswith('resistor-'))

def _component_box(kind: str):
    if _is_resistor(kind):
        return (71, 23)
    return {'capacitor': (71, 23), 'inductor': (71, 23),
            'capacitor-electrolytic': (46, 65), 'junction': (22, 22)}.get(kind)


def _fixed_wokwi_properties(kind: str, props: dict) -> bool:
    # Unknown saved properties are assigned directly to the web element by
    # DynamicComponent and may override DOM/pinInfo or alter the label. Never
    # infer geometry for such snapshots. distance occurs in imported examples.
    allowed = {'hc-sr04': {'rotation', 'distance'},
               'servo': {'rotation', 'angle', 'horn', 'hornColor'},
               'pushbutton': {'rotation', 'color', 'pressed', 'label', 'xray', 'key'},
               'pushbutton-6mm': {'rotation', 'color', 'pressed', 'label', 'xray', 'key'},
               'led': {'rotation', 'value', 'brightness', 'color', 'lightColor', 'label', 'flip'}}.get(kind)
    if allowed is None or not set(props) <= allowed:
        return False
    return all(v is None or isinstance(v, (str, bool, int, float)) and
               (not isinstance(v, float) or math.isfinite(v))
               for v in props.values())

# SVG dimensions from local elements. DynamicComponent includes a
# 6px inset and an in-flow, nowrap metadata-name label. The conservative label
# allowance covers 11px glyphs, padding, border and line height. Rotation needs
# the actual DOM pivot, not the centre of this deliberately oversized box.
_LOCAL_PART_GEOMETRY = {
    'dc-motor-5v': (100, 90, {'rotation'}),
    'water-pump-5v': (100, 90, {'rotation'}),
    'solenoid-valve-5v': (112, 84, {'rotation'}),
    'mosfet-driver-2n7000': (100, 70, {'rotation'}),
    'neopixel-strip': (232, 60, {'rotation'}),
    'reed-switch': (140, 62, {'rotation', 'closed'}),
    'bh1750': (78, 82, {'rotation', 'i2cAddress', 'illumination'}),
    'bme280': (80, 100, {'rotation', 'i2cAddress', 'temperature', 'pressure', 'humidity'}),
    'sim800l': (150, 100, {'rotation', 'phoneNumber'}),
    'mfrc522': (108, 120, {'rotation', 'uid', 'present'}),
    'sx1276': (150, 154, {'rotation'}),
    'ble-uart-virtual': (150, 100, {'rotation'}),
}


def _local_geometry_safe(kind: str, props: dict) -> bool:
    return not _rotation(props) and set(props) <= _LOCAL_PART_GEOMETRY[kind][2]


def _routing_box(kind: str, props: dict):
    """Conservative unrotated obstacle geometry, separate from pin rotation.

    Dimensions include DynamicComponent's metadata-name label. Labeled
    LED/button bounds are expanded separately by _routing_rect, below.
    """
    if kind in _LOCAL_PART_GEOMETRY:
        if not _local_geometry_safe(kind, props):
            return None
        width, height, _ = _LOCAL_PART_GEOMETRY[kind]
        return (max(width + 12, len(_PARTS[kind]['name']) * 11 + 28), height + 45)
    if kind == 'led':
        if not _fixed_wokwi_properties(kind, props) or _rotation(props):
            return None
        # Chromium measures 52 x 89.5 with the editor label and 1.5 line-height.
        return (52, 90)
    if kind == 'pushbutton-6mm':
        if not _fixed_wokwi_properties(kind, props):
            return None
        # Chromium with DynamicComponent, SimulatorCanvas.css and Inter:
        # 116.453125 x 67.171875; measured Arial fallback: 111.15625 x 68.171875.
        # The metadata-name label is wider than the 28px button itself.
        return (117, 69)
    if kind == 'pushbutton':
        if not _fixed_wokwi_properties(kind, props):
            return None
        # Chromium + Wokwi 1.9.2 + editor wrapper: 79.28125 x 84.84375.
        return (80, 85)
    if kind in ('hc-sr04', 'servo'):
        if not _fixed_wokwi_properties(kind, props):
            return None
        # Chromium, Wokwi 1.9.2, DynamicComponent + 1.5 line-height:
        # 182.078x133.984 (HC-SR04), 182.078x159.031 (servo). Ceil
        # dimensions; _route adds 9px clearance for CSSOM centre rounding.
        return {'hc-sr04': (183, 135), 'servo': (183, 160)}[kind]
    return _component_box(kind)


def _routing_rect(kind: str, props: dict, x: float, y: float):
    box = _routing_box(kind, props)
    if box is None:
        return None
    angle = _rotation(props)
    label = props.get('label') if kind in ('led', 'pushbutton', 'pushbutton-6mm') else None
    if label not in (None, ''):
        # Wokwi places the text in normal flow under the SVG. Its wrapper is
        # narrow and a long unbreakable word can PAINT OUTSIDE it. CSS rotates
        # around the *actual* wrapper centre, which varies with wrapping, not
        # around an enlarged AABB; do not guess that pivot for rotated labels.
        if (angle or not isinstance(label, str) or len(label) > 128 or
                any(ord(ch) < 32 or ord(ch) > 126 for ch in label)):
            return None
        # Wokwi 1.9.2: fixed inner widths 40px / 17.802mm / 7.413mm; line heights
        # 10px / 12px. ASCII glyphs conservatively budgeted at 16px each;
        # every character may occupy its own 12px line. Expand both sides
        # for overflowing text and below for wrapping. This is deliberately
        # much larger than the measured DOM for ordinary labels.
        inner_width = {'led': 40, 'pushbutton': 67, 'pushbutton-6mm': 28}[kind]
        overflow = max(0, 16 * len(label) - inner_width)
        return (x - overflow, y, x + box[0] + overflow,
                y + box[1] + 12 * len(label))
    c, s = abs(math.cos(math.radians(angle))), abs(math.sin(math.radians(angle)))
    w, h = box
    rw, rh = c*w+s*h, s*w+c*h
    cx, cy = x+w/2, y+h/2
    return (cx-rw/2, cy-rh/2, cx+rw/2, cy+rh/2)


def _rotation(props: dict) -> float:
    value = props.get('rotation', 0)
    if value is None: return 0
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise ToolError('Invalid component rotation.')
    return value % 360

def _component_rotate(pos: tuple, box: tuple, angle: float) -> tuple:
    cx, cy = box[0] / 2, box[1] / 2
    dx, dy = pos[0] + 6 - cx, pos[1] + 6 - cy
    if angle in (0, 90, 180, 270):
        dx, dy = {0: (dx,dy), 90: (-dy,dx), 180: (-dx,-dy), 270: (dy,-dx)}[angle]
    else:
        theta = math.radians(angle)
        dx, dy = dx * math.cos(theta) - dy * math.sin(theta), dx * math.sin(theta) + dy * math.cos(theta)
    return cx + dx, cy + dy

def _route(start: dict, end: dict, components: list, exclude: set) -> list:
    # Routing is deliberately narrower than the editor: DOM sizes for arbitrary
    # parts, board bodies, escape corridors and existing-wire costs are unavailable.
    # Unknown obstacle geometry fails closed rather than silently crossing it.
    rects = []
    for obj in components:
        if obj.get('id') in exclude: continue
        kind = obj.get('metadataId')
        props = obj.get('properties', {})
        if not isinstance(props, dict): raise ToolError('Malformed component properties.')
        x = _number(obj.get('x'), 'obstacle x'); y = _number(obj.get('y'), 'obstacle y')
        rect = _routing_rect(kind, props, x, y)
        if rect is None:
            raise ToolError(f'Obstacle geometry for component "{obj.get("id")}" ({kind}) is unavailable offline; use the editor to route this wire.')
        # Nine pixels of clearance also cover fractional CSSOM rounding.
        l, t, r, b = rect
        rects.append((l-9, t-9, r+9, b+9))
    if len(rects) > 30: raise ToolError('Too many obstacles for offline routing; use the editor.')
    a, b = (start['x'], start['y']), (end['x'], end['y'])
    def inside(p, r): return r[0] < p[0] < r[2] and r[1] < p[1] < r[3]
    if any(inside(a, r) or inside(b, r) for r in rects):
        raise ToolError('A wire endpoint is inside another component obstacle; offline escape routing is unavailable.')
    def clear(p, q):
        for l,t,r,bt in rects:
            if p[1] == q[1] and t < p[1] < bt and max(min(p[0],q[0]),l) < min(max(p[0],q[0]),r): return False
            if p[0] == q[0] and l < p[0] < r and max(min(p[1],q[1]),t) < min(max(p[1],q[1]),bt): return False
        return True
    # Empty waypoint path expands horizontally then vertically in wireUtils.ts.
    corner = (b[0], a[1])
    if clear(a,corner) and clear(corner,b): return []
    other = (a[0],b[1])
    if clear(a,other) and clear(other,b): return [{'x':other[0],'y':other[1]}]
    xs = sorted({a[0],b[0], *(v for r in rects for v in (r[0],r[2]))})
    ys = sorted({a[1],b[1], *(v for r in rects for v in (r[1],r[3]))})
    ix, iy = {v:i for i,v in enumerate(xs)}, {v:i for i,v in enumerate(ys)}
    origin = (ix[a[0]],iy[a[1]],0); target = (ix[b[0]],iy[b[1]])
    dist, prev, heap = {origin:0}, {}, [(0,origin)]
    goal = None
    while heap:
        d, state = heapq.heappop(heap)
        if d != dist[state]: continue
        x,y,direction = state
        if (x,y) == target: goal = state; break
        for nx,ny,nd in ((x-1,y,1),(x+1,y,1),(x,y-1,2),(x,y+1,2)):
            if not (0 <= nx < len(xs) and 0 <= ny < len(ys)): continue
            p,q = (xs[x],ys[y]), (xs[nx],ys[ny])
            if not clear(p,q): continue
            cost = d + abs(p[0]-q[0]) + abs(p[1]-q[1]) + (40 if direction and direction != nd else 0)
            nxt = (nx,ny,nd)
            if cost < dist.get(nxt, float('inf')):
                dist[nxt] = cost; prev[nxt] = state; heapq.heappush(heap,(cost,nxt))
    if goal is None: raise ToolError('No offline obstacle-clear route; use the editor.')
    points = []
    while goal != origin:
        points.append((xs[goal[0]],ys[goal[1]])); goal = prev[goal]
    points.append(a); points.reverse()
    corners = [points[i] for i in range(1,len(points)-1)
               if (points[i-1][0] == points[i][0]) != (points[i][0] == points[i+1][0])]
    for x,y in corners: _number(x,'waypoint x'); _number(y,'waypoint y')
    return [{'x':x,'y':y} for x,y in corners]

def _pin(ws: dict, item_id: str, pin: str, components: list, boards: list, wires: list) -> tuple[dict, bool]:
    items = [x for x in components + boards if x.get('id') == item_id]
    if len(items) != 1: raise ToolError(f'Component or board "{item_id}" not found or ambiguous.')
    obj = items[0]
    x, y = _number(obj.get('x'), 'component x'), _number(obj.get('y'), 'component y')
    pos = None
    if 'boardKind' in obj:
        pad = _board_pad_name(obj.get('boardKind'), pin)
        pos = _board_pin(obj, pad)
        if pos is not None:
            return {'componentId':item_id, 'pinName':pad, 'x':x+pos[0], 'y':y+pos[1]}, False
        if obj.get('boardKind') in _BOARD_GEOMETRY:
            raise ToolError(f'Pin "{pin}" is not an exact pad name for {obj.get("boardKind")}; use the editor to inspect its pins. Visual aliases can map to a different electrical pin.')
    else:
        props = obj.get('properties', {})
        if not isinstance(props, dict): raise ToolError('Malformed component properties.')
        angle = _rotation(props)
        kind = obj.get('metadataId')
        if kind in _LOCAL_PART_GEOMETRY and not _local_geometry_safe(kind, props):
            raise ToolError(f'Rotated or overridden {kind} geometry is unavailable offline; use the editor.')
        if kind == 'mfrc522':
            pads = {name: (12 + i * 12, 116) for i, name in enumerate(('SDA', 'SCK', 'MOSI', 'MISO', 'IRQ', 'GND', 'RST', '3.3V'))}
            if pin not in pads:
                raise ToolError(f'Pin "{pin}" is not a supported exact pad name for {kind}.')
            px, py = pads[pin]
            return {'componentId': item_id, 'pinName': pin, 'x': x + 6 + px, 'y': y + 6 + py}, False
        if kind == 'sx1276':
            if angle or set(props) - {'rotation'}:
                raise ToolError('SX1276 rotated geometry unavailable offline; use the editor.')
            pads = {name: (10, 14 + i * 18) for i, name in enumerate(('VCC', 'GND', 'SCK', 'MOSI', 'MISO', 'NSS', 'RESET', 'DIO0'))}
            if pin not in pads: raise ToolError(f'Pin "{pin}" is not supported for {kind}.')
            px, py = pads[pin]
            return {'componentId': item_id, 'pinName': pin, 'x': x + 6 + px, 'y': y + 6 + py}, False
        if kind in ('sim800l', 'ble-uart-virtual'):
            # Sim800lElement SVG pinInfo and DynamicComponent's 6px inset.
            if angle or set(props) - ({'rotation', 'phoneNumber'} if kind == 'sim800l' else {'rotation'}):
                raise ToolError(f'{kind} pin geometry with rotation or overrides is unavailable offline; use the editor.')
            pads = {'VCC': (10, 22), 'GND': (10, 42), 'TX': (10, 62), 'RX': (10, 82)}
            if pin not in pads:
                raise ToolError(f'Pin "{pin}" is not a supported exact pad name for {kind}.')
            px, py = pads[pin]
            return {'componentId': item_id, 'pinName': pin, 'x': x + 6 + px, 'y': y + 6 + py}, False
        if kind == 'bme280':
            if angle or set(props) - {'rotation', 'i2cAddress', 'temperature', 'pressure', 'humidity'}:
                raise ToolError('Rotated or overridden BME280 geometry is unavailable offline; use the editor.')
            pads = {'SDA': (9.5, 13.6), 'SCL': (29.8, 13.6), 'GND': (50.2, 13.6), 'VCC': (70.5, 13.6)}
            if pin not in pads:
                raise ToolError(f'Pin "{pin}" is not a supported exact pad name for {kind}.')
            px, py = pads[pin]
            return {'componentId': item_id, 'pinName': pin, 'x': x + 6 + px, 'y': y + 6 + py}, False
        if kind == 'bh1750':
            # Local element's SVG pinInfo, in DynamicComponent's 6px inset.
            # A rotated wrapper's label/pivot is not established offline.
            if angle or not set(props) <= {'rotation', 'i2cAddress', 'illumination'}:
                raise ToolError('Rotated or overridden BH1750 geometry is unavailable offline; use the editor.')
            pads = {'VCC': (12, 11), 'GND': (30, 11), 'SCL': (48, 11), 'SDA': (66, 11)}
            if pin not in pads:
                raise ToolError(f'Pin "{pin}" is not a supported exact pad name for {kind}.')
            px, py = pads[pin]
            return {'componentId': item_id, 'pinName': pin, 'x': x + 6 + px, 'y': y + 6 + py}, False
        if kind == 'neopixel-strip':
            # Fixed local element; its unrotated SVG pads are 10px from the
            # left edge. Never guess geometry after arbitrary DOM overrides.
            if angle or set(props) - {'rotation'}:
                raise ToolError('Strip pin geometry with rotation or overrides is unavailable offline; use the editor.')
            pads = {'VCC': (10, 13), 'DIN': (10, 30), 'GND': (10, 47)}
            if pin not in pads:
                raise ToolError(f'Pin "{pin}" is not a supported exact pad name for {kind}.')
            px, py = pads[pin]
            return {'componentId': item_id, 'pinName': pin, 'x': x + 6 + px, 'y': y + 6 + py}, False
        static_pins = _LOCAL_STATIC_PINS.get(kind) or _WOKWI_STATIC_PINS.get(kind)
        if static_pins is not None:
            # DynamicComponent assigns snapshot properties directly to the
            # element. An overridden pinInfo invalidates our source table.
            if 'pinInfo' in props:
                raise ToolError(f'Pin geometry for {kind} is overridden; use the editor.')
            if pin not in static_pins:
                raise ToolError(f'Pin "{pin}" is not a supported exact pad name for {kind}.')
            px, py = static_pins[pin]
            if kind in ('hc-sr04', 'servo', 'pushbutton', 'pushbutton-6mm') and not _fixed_wokwi_properties(kind, props):
                raise ToolError(f'Pin geometry for {kind} has unsupported properties; use the editor.')
            if angle:
                raise ToolError(f'Rotated pin geometry for {kind} is unavailable offline; use the editor.')
            return {'componentId':item_id, 'pinName':pin, 'x':x+6+px, 'y':y+6+py}, False
        if kind == 'reed-switch' and (angle or not set(props) <= {'closed', 'rotation'}):
            raise ToolError('Rotated or overridden reed switch geometry is unavailable offline; use the editor.')
        box = _component_box(kind)
        if not angle or box is not None:
            kind = obj.get('metadataId')
            if kind == 'led' and not _fixed_wokwi_properties(kind, props):
                raise ToolError('Pin geometry for led has unsupported properties; use the editor.')
            if kind == 'led' and isinstance(props.get('flip', False), bool):
                flip = props.get('flip', False)
                pos = {'A': (15 if flip else 25,42), 'C': (25 if flip else 15,42)}.get(pin)
            elif _is_resistor(kind):
                pos = {'1': (0,5.65), '2': (58.8,5.65)}.get(pin)
            elif kind == 'instr-voltmeter': pos = {'V+':(4,24),'V-':(4,48)}.get(pin)
            elif kind == 'instr-ammeter': pos = {'A+':(4,36),'A-':(118,36)}.get(pin)
            elif kind in ('breadboard','breadboard-mini'): pos = _breadboard_pin(kind,pin)
            elif kind in ('capacitor','inductor'): pos = {'1':(0,5.65),'2':(58.8,5.65)}.get(pin)
            elif kind == 'capacitor-electrolytic': pos = {'+':(8.6,53),'−':(25.5,53)}.get(pin)
            elif kind in ('dc-motor-5v', 'water-pump-5v'): pos = {'+':(0,45), '-':(100,45)}.get(pin)
            elif kind == 'solenoid-valve-5v': pos = {'+':(0,42), '-':(112,42)}.get(pin)
            elif kind == 'mosfet-driver-2n7000': pos = {'SIG':(0,20), 'GND':(0,50), 'OUT':(100,35)}.get(pin)
            elif kind == 'dc-fan': pos = {'VCC':(0,48),'GND':(96,48)}.get(pin)
            elif kind == 'reed-switch' and set(props) <= {'closed', 'rotation'}: pos = {'1':(0,40),'2':(140,40)}.get(pin)
            elif kind == 'incandescent-lamp-230v': pos = {'1':(0,90),'2':(100,90)}.get(pin)
            elif kind == 'junction': pos = {'J':(5,5)}.get(pin)
            if pos is not None:
                px, py = _component_rotate(pos, box, angle) if angle else (6+pos[0], 6+pos[1])
                return {'componentId':item_id, 'pinName':pin, 'x':x+px, 'y':y+py}, False
            if (kind in ('led', 'instr-voltmeter', 'instr-ammeter', 'breadboard', 'breadboard-mini',
                         'capacitor', 'inductor', 'capacitor-electrolytic', 'dc-fan', 'dc-motor-5v', 'water-pump-5v', 'solenoid-valve-5v', 'mosfet-driver-2n7000',
                         'incandescent-lamp-230v', 'reed-switch', 'junction') or
                    _is_resistor(kind)):
                raise ToolError(f'Pin "{pin}" is not a supported exact pad name for {kind}.')
    # Only unambiguous non-seat endpoints may be reused when no table applies.
    matches = [w[s] for w in wires for s in ('start','end') if w[s]['componentId'] == item_id and w[s]['pinName'] == pin and not w.get('bb')]
    if matches and all((e['x'],e['y']) == (matches[0]['x'],matches[0]['y']) for e in matches):
        return copy.deepcopy(matches[0]), True
    raise ToolError(f'Pin geometry for "{item_id}.{pin}" is unavailable or ambiguous in this snapshot; use the editor. Offline supports selected board and component geometries, or an existing unambiguous saved endpoint; electrical safety checks are unavailable.')

def _audit_saved_wiring(boards: list, components: list, wires: list) -> dict:
    """Read-only structural check; a saved endpoint is not a verified connection."""
    from collections import Counter

    item_counts = Counter(i['id'] for i in boards + components if isinstance(i.get('id'), str))
    connected = set()
    seen_links = set()
    issues = []
    issue_count = 0

    def issue(code, **details):
        nonlocal issue_count
        issue_count += 1
        if len(issues) < 50:
            issues.append({'code': code, **details})

    for index, wire in enumerate(wires):
        ends = []
        for side in ('start', 'end'):
            endpoint = wire.get(side)
            item = endpoint.get('componentId') if isinstance(endpoint, dict) else None
            pin = endpoint.get('pinName') if isinstance(endpoint, dict) else None
            if not isinstance(item, str) or not item or not isinstance(pin, str) or not pin:
                issue('malformed_endpoint', wire_index=index, side=side)
            elif item_counts[item] != 1:
                issue('missing_or_ambiguous_part', wire_index=index, side=side, item_id=item[:120])
            else:
                ends.append((item, pin))
        if len(ends) != 2:
            continue
        if ends[0] == ends[1]:
            issue('same_endpoint', wire_index=index)
            continue
        link = tuple(sorted(ends))
        if link in seen_links:
            issue('duplicate_wire', wire_index=index)
        seen_links.add(link)
        connected.update(ends)

    for component in components:
        item, kind = component.get('id'), component.get('metadataId')
        if not isinstance(item, str) or item_counts[item] != 1:
            continue
        expected = ('A', 'C') if kind == 'led' else ('1', '2') if _is_resistor(kind) else ()
        missing = [pin for pin in expected if (item, pin) not in connected]
        if missing:
            issue('unwired_pins', item_id=item[:120], pins=missing)

    return {'scope': 'saved wire endpoints only; no electrical connectivity or safety verification',
            'wires_checked': len(wires), 'issue_count': issue_count, 'issues': issues,
            'truncated': issue_count > len(issues)}


def _execute(name: str, a: dict, ws: dict) -> dict:
    if name == 'read_component_skill':
        from app.ai.routes import _skill_text
        content = _skill_text()
        if content is None: raise ToolError('Component skill is unavailable.')
        return {'loaded': True, 'chars': len(content), 'content': content,
                'snapshot_limits': 'Offline wiring supports exact pad names on selected Uno, Pico, Raspberry Pi Linux, STM32 and native ESP32 boards (including rotation/scale and GND for GND.1 when no exact GND exists), unrotated breadboards and selected components, and rotation for static axial, electrolytic and junction elements. Unknown geometry may reuse an unambiguous saved endpoint without verifying it. Routing requires known component obstacle geometry; boards and existing wires are not obstacles. Simulation and electrical checks are unavailable.'}
    if name == 'list_parts':
        query = a.get('query', '')
        category = a.get('category', '')
        limit = a.get('limit', 25)
        if not isinstance(query, str) or not isinstance(category, str) or isinstance(limit,bool) or not isinstance(limit,int) or not 1 <= limit <= 60:
            raise ToolError('query/category must be strings and limit must be an integer from 1 to 60.')
        categories = {'boards', 'sensors', 'displays', 'input', 'output', 'motors',
                      'communication', 'connectivity', 'passive', 'logic', 'analog',
                      'electromech', 'other'}
        if category and category.lower() not in categories:
            raise ToolError(f'Unknown part category "{category}".')
        # Never silently ignore rating constraints, which could mislead a power design.
        if re.search(r'(?<![\w.])\d+(?:\.\d+)?\s*(?:[km]?[vaw]|volts?|amps?|watts?)\b', query, re.I):
            raise OfflineUnsupported('rating_filter_unavailable', 'Rating-filtered catalogue search is unavailable offline; inspect part ratings and verify datasheets.')
        words = query.lower().split()
        parts = [p for p in _PARTS.values() if (not category or p.get('category') == category.lower()) and all(word in ' '.join([p.get('id',''),p.get('name',''),p.get('description',''), *p.get('tags',[])]).lower() for word in words)]
        return {'query': query, 'total':len(parts), 'shown': min(limit,len(parts)), 'parts': [dict(id=p['id'],name=p['name'],category=p['category'],pins=p.get('pinCount') or None,**({'ratings':p['ratings']} if p.get('ratings') else {})) for p in parts[:limit]], 'note':'Offline catalogue search uses exact substring matching; editor-injected custom/pro parts and fuzzy matches are unavailable.'}
    if name == 'describe_part':
        kind = _need(a,'type'); p = _PARTS.get(kind)
        if not p: raise OfflineUnsupported('part_unknown', f'Unknown or unsupported part type "{kind}".')
        props = []
        for entry in p.get('properties',[]):
            prop = {'name':entry['name'], 'type':_property_type(entry), 'default':entry.get('defaultValue')}
            prop.update({key:entry[key] for key in ('options','min','max','description') if key in entry})
            props.append(prop)
        return {'id':kind,'name':p['name'],'category':p['category'],'pins':p.get('pinCount') or None,'properties':props, **({'pin_count_note':'Registry pin count is unavailable; do not assume this part has no pins.'} if not p.get('pinCount') else {}), **{k:p[k] for k in ('description','ratings') if k in p},
                **({'simulation_limits': 'LoRa SPI mode 0 only; local in-memory peer delivery, no real RF or outbound network. Subset of SX1276 registers, instant lossless TX and one pending RX; see docs/simulation/sx1276.md. QEMU remote boards unsupported.'} if kind == 'sx1276' else {}),
                **({'simulation_limits': 'One 4-byte ISO14443-A UID and REQA/WUPA, anticollision, select, halt only. No Crypto1, card memory, multiple cards, general NFC, RF, supply, logic levels, or IRQ output. SPI mode 0; SDA is chip select. In-browser boards only; remote/QEMU responder unavailable. See docs/components/mfrc522.md.'} if kind == 'mfrc522' else {}),
                **({'simulation_limits': 'Local AT text SMS only: set unique phoneNumber properties for in-memory messaging between running instances; +15550000001 defaults to same instance self-loopback. No delivery to a real phone. Duplicate or invalid numbers prevent peer delivery. No real GSM, SIM, calls, GPRS/IP/HTTP, PDU or network traffic; registration and signal are simulated. 9600 baud 8N1 hardware UART; power, logic levels, current and antenna are not modeled. Volatile inbox holds eight messages of up to 160 ASCII characters; reset, stop or removal clears it. UART responses can be dropped on transmit queue overrun. See docs/simulation/sim800l.md for the exact commands and limitations.'} if kind == 'sim800l' else {}),
                **({'simulation_limits': 'Local virtual UART links only within the same editor runtime; no real BLE or network. 9600 baud 8N1; AT+NAME, ADV, SCAN, CONNECT, SEND hex and DISCONNECT subset. Power and RF are not modeled. See docs/simulation/ble-uart.md.'} if kind == 'ble-uart-virtual' else {})}
    boards = _array(ws, 'boards_json')
    components = _array(ws, 'components_json')
    if name == 'audit_wiring':
        return _audit_saved_wiring(boards, components, _array(ws, 'wires_json'))
    if name == 'list_boards':
        query = a.get('query','')
        if not isinstance(query,str): raise ToolError('query must be a string.')
        return {'supported':[{'id':k,'name':v} for k,v in _BOARDS.items() if query.lower() in (k+' '+v).lower()], 'boards':[{'id':b.get('id'),'type':b.get('boardKind'),'name':b.get('name') or _BOARDS.get(b.get('boardKind'),b.get('boardKind')),'x':b.get('x'),'y':b.get('y'),'active':b.get('id') == ws.get('active_board_id'),'language':b.get('languageMode')} for b in boards], 'active_board_id':ws.get('active_board_id')}
    if name in ('read_file','write_file'):
        path = _need(a,'path').replace('\\','/')
        if path.startswith('/') or any(seg in ('','..') for seg in path.split('/')) or '\x00' in path:
            raise ToolError('Invalid project file path.')
        files = _active_files(ws, boards, create=name == 'write_file')
        matches = [f for f in files if f['name'] == path]
        if len(matches)>1: raise ToolError('Ambiguous project file path.')
        if name == 'read_file':
            if not matches: raise ToolError(f'No file named "{path}".')
            return {'path':path, 'content':matches[0]['content'][:12000], 'truncated':len(matches[0]['content'])>12000}
        content = a.get('content')
        if not isinstance(content,str) or len(content)>1_000_000: raise ToolError('content must be a string of at most 1,000,000 characters.')
        if matches: matches[0]['content'] = content
        else: files.append({'name':path,'content':content})
        board = _find(boards, ws['active_board_id'], 'Board') if ws.get('active_board_id') else None
        _mirror(ws,files,board)
        return {'path':path, 'action':'updated' if matches else 'created','bytes':len(content)}
    if name == 'add_board':
        kind = _need(a,'type'); x,y = _coords(a)
        if kind not in _BOARDS: raise ToolError(f'Unknown or unsupported board type "{kind}".')
        if len(boards)>=_MAX_ENTRIES: raise ToolError('Too many boards.')
        board_id = kind+'-'+str(uuid.uuid4()); group = 'group-'+board_id
        b = {'id':board_id,'boardKind':kind,'x':x,'y':y,'activeFileGroupId':group,'languageMode':'arduino','serialBaudRate':0}
        filename = ('script.py' if kind.startswith('raspberry-pi-') and kind != 'raspberry-pi-pico'
                    else 'powerx-sketch.ino' if kind.startswith('esp32')
                    else 'sketch.ino')
        files = [{'name':filename,'content':''}]
        groups = _groups(ws); groups.append({'groupId':group,'files':files}); ws['file_groups'] = groups
        boards.append(b); _put(ws,'boards_json',boards); _select(ws,b,groups)
        return {'id':board_id,'type':kind,'name':_BOARDS[kind],'x':x,'y':y,'active':True,'note':'New board starts with an empty source file.'}
    if name == 'set_active_board':
        b = _find(boards,_need(a,'board_id'),'Board'); _select(ws,b,_groups(ws)); return {'active_board_id':b['id']}
    if name == 'add_component':
        kind = _need(a,'type'); x,y = _coords(a); meta = _PARTS.get(kind)
        if not meta: raise ToolError(f'Unknown or unsupported part type "{kind}".')
        if len(components)>=_MAX_ENTRIES: raise ToolError('Too many components.')
        extra = a.get('properties',{})
        if not isinstance(extra,dict): raise ToolError('properties must be an object.')
        normalized = {}
        for k,v in extra.items():
            if not isinstance(k,str): raise ToolError('Property keys must be strings.')
            v = _normalize_property(meta, k, v)
            _property(meta,k,v)
            normalized[k] = v
        props = copy.deepcopy(meta.get('defaultValues',{})); props.update(normalized)
        if kind.startswith('resistor') and 'rotation' not in props:
            props['rotation'] = 90
        cid = kind.replace('-','_')+'_'+uuid.uuid4().hex
        components.append({'id':cid,'metadataId':kind,'x':x,'y':y,'properties':props}); _put(ws,'components_json',components)
        return {'id':cid,'type':kind,'x':x,'y':y,'properties':copy.deepcopy(props)}
    if name == 'set_property':
        cid = _need(a,'component_id'); key = _need(a,'key')
        if 'value' not in a: raise ToolError('value is required.')
        part = _find(components,cid,'Component'); meta = _PARTS.get(part.get('metadataId'))
        if not meta: raise ToolError('Part type is not available in the offline catalogue.')
        value = _normalize_property(meta,key,a['value'])
        _property(meta,key,value); wires = _wires(ws)
        props = part.get('properties',{})
        if not isinstance(props,dict): raise ToolError('Malformed component properties.')
        kind = part.get('metadataId')
        # Unrotated Wokwi LED/button pinInfo remains fixed while a label
        # changes. Rotated wrappers pivot about offsetWidth/offsetHeight, so a
        # wrapping label can move every pin even though pinInfo is unchanged.
        safe_label = (key == 'label' and kind in ('led', 'pushbutton', 'pushbutton-6mm') and
                      isinstance(value, str) and _fixed_wokwi_properties(kind, props) and
                      _rotation(props) == 0)
        if _attached(wires,cid) and not (safe_label or
                (kind == 'led' and key in ('value','color','brightness','lightColor')) or
                (kind == 'reed-switch' and key == 'closed') or
                # These reader controls do not affect its fixed footprint or
                # pinInfo. Do not extend this exception to geometry overrides.
                (kind == 'mfrc522' and key in ('uid', 'present') and _local_geometry_safe(kind, props)) or
                (_is_resistor(kind) and key in ('value','power'))):
            raise ToolError('Changing this property on a wired component may change pin geometry; use the editor.')
        props[key] = value; part['properties'] = props; _put(ws,'components_json',components)
        note = ('Label bounds may change; existing wires were not obstacle-rerouted.'
                if safe_label and _attached(wires, cid) else None)
        return {'id':cid,'key':key,'value':value, **({'note':note} if note else {})}
    if name in ('move_component','move_board'):
        is_board = name == 'move_board'; item_id = _need(a,'board_id' if is_board else 'component_id')
        items = boards if is_board else components; obj = _find(items,item_id,'Board' if is_board else 'Component'); x,y = _coords(a)
        ox,oy = _number(obj.get('x'),'old x'),_number(obj.get('y'),'old y'); wires = _wires(ws)
        attached = _attached(wires,item_id)
        if obj.get('seatedOn') or any(w.get('bb') for w in attached) or any(b.get('seatedOn') == item_id for b in boards):
            raise ToolError('Moving a breadboard-seated object requires the editor to regenerate seat connections.')
        for w in attached:
            for side in ('start','end'):
                ep=w[side]
                if ep['componentId'] == item_id:
                    ep['x'] = _number(ep['x']+x-ox,'wire x'); ep['y'] = _number(ep['y']+y-oy,'wire y')
        obj['x']=x; obj['y']=y
        _put(ws,'boards_json' if is_board else 'components_json',items); _put(ws,'wires_json',wires)
        note = ('Wire endpoints moved; existing waypoints were preserved, not obstacle-rerouted.' if attached
                else 'Existing wires were not obstacle-rerouted after the move.' if wires else None)
        return {'id':item_id,'x':x,'y':y, **({'note':note} if note else {})}
    if name in ('remove_component','remove_board'):
        is_board = name == 'remove_board'; item_id = _need(a,'board_id' if is_board else 'component_id')
        items = boards if is_board else components; obj = _find(items,item_id,'Board' if is_board else 'Component'); wires = _wires(ws)
        if not is_board and any(b.get('seatedOn') == item_id for b in boards):
            raise ToolError('Cannot remove a breadboard with a seated board offline.')
        if not is_board and obj.get('metadataId') == 'custom-chip': raise ToolError('Removing a custom chip requires editor cleanup.')
        items.remove(obj); wires = [w for w in wires if w not in _attached(wires,item_id)]
        _put(ws,'boards_json' if is_board else 'components_json',items); _put(ws,'wires_json',wires)
        if is_board:
            gid = obj.get('activeFileGroupId')
            # A malformed/shared group can belong to another surviving board.
            # Never delete its source files just because one board was removed.
            groups = _groups(ws)
            if not any(b.get('activeFileGroupId') == gid for b in boards):
                groups = [g for g in groups if g['groupId'] != gid]
            ws['file_groups']=groups
            # Older projects have only the project-level manifest. The union
            # cannot be reconstructed if any surviving board lacks a manifest.
            if (isinstance(obj.get('libraries'), list) and
                all(isinstance(lib, str) for lib in obj['libraries']) and
                all(isinstance(b.get('libraries'), list) and
                    all(isinstance(lib, str) for lib in b['libraries']) for b in boards)):
                libs = sorted({lib for b in boards for lib in b['libraries']})
                ws['libraries_json']=json.dumps(libs,separators=(',',':'))
            if ws.get('active_board_id') == item_id:
                if boards: _select(ws,boards[0],groups)
                else: ws['active_board_id']=None; _mirror(ws,[],None); ws['board_type']='arduino-uno'
        return {'removed':item_id}
    if name == 'add_wire':
        f = _need(a,'from_component_id'); fp = _need(a,'from_pin'); t = _need(a,'to_component_id'); tp = _need(a,'to_pin')
        if (f,fp) == (t,tp): raise ToolError('A wire needs two different pins.')
        wires = _wires(ws)
        if len(wires)>=_MAX_ENTRIES: raise ToolError('Too many wires.')
        start, start_reused = _pin(ws,f,fp,components,boards,wires); end, end_reused = _pin(ws,t,tp,components,boards,wires)
        for ep in (start, end):
            _number(ep['x'], 'wire x'); _number(ep['y'], 'wire y')
        fp, tp = start['pinName'], end['pinName']
        if (f,fp) == (t,tp): raise ToolError('A wire needs two different pins.')
        # Compare physical pad identity in both directions. Legacy wires can
        # contain the safe alias too; don't rewrite them or trust their x/y.
        board_kinds = {b['id']: b.get('boardKind') for b in boards if b.get('id') in (f, t)}

        def endpoint_key(ep):
            ident, pin = ep['componentId'], ep['pinName']
            return ident, _board_pad_name(board_kinds.get(ident), pin)

        if any({endpoint_key(w['start']), endpoint_key(w['end'])} == {(f,fp),(t,tp)} for w in wires):
            raise ToolError('Those pins are already connected by a wire.')
        lower=fp.lower(); color = '#000000' if 'gnd' in lower or lower in ('ground','-') else '#cc0000' if any(s in lower for s in ('vcc','5v','3.3v','3v3','vbus','vin')) or lower in ('power','+') or lower.startswith('v+') else '#22c55e'
        waypoints = _route(start, end, components, {f, t})
        wire={'id':str(uuid.uuid4()),'start':start,'end':end,'waypoints':waypoints,'color':color,'autoRouted':True}
        wires.append(wire); _put(ws,'wires_json',wires)
        note = 'Offline route avoids supported other component bounds only; endpoint components, boards and existing wires are not obstacles. Routing is not an electrical safety check; inspect in the editor.'
        if start_reused or end_reused:
            note += ' At least one endpoint reused saved coordinates that could not be independently verified.'
        return {'id':wire['id'],'from':f+'.'+fp,'to':t+'.'+tp,'note':note}
    if name == 'remove_wire':
        wire_id=_need(a,'wire_id'); wires = _wires(ws); w = _find(wires,wire_id,'Wire')
        if w.get('bb'): raise ToolError('Breadboard seating wires can only be removed through the editor.')
        wires.remove(w); _put(ws,'wires_json',wires); return {'removed':wire_id}
    raise ToolError(f'Tool "{name}" is not supported in offline snapshots (browser, simulation, compile, audit, and design-loop tools require a live editor).')

def execute_tool(name: str, arguments: str, workspace: dict) -> dict:
    """Execute one tool atomically. On failure *workspace* is not mutated."""
    try:
        if not isinstance(name,str) or not isinstance(arguments,str) or len(arguments)>1_100_000 or not isinstance(workspace,dict):
            raise ToolError('Expected a tool name, JSON argument string, and workspace object.')
        args = json.loads(arguments, parse_constant=lambda _: (_ for _ in ()).throw(ValueError('non-finite number')))
        if not isinstance(args,dict): raise ToolError('Tool arguments must be a JSON object.')
        # Reject misspelled/extra fields rather than silently claiming success.
        # These schemas are the same surface exposed to the model.
        from .tools import ACT_TOOLS
        schema = next((tool['function']['parameters'] for tool in ACT_TOOLS
                       if tool['function']['name'] == name), None)
        if schema is not None:
            unknown = set(args) - set(schema['properties'])
            missing = set(schema.get('required', [])) - set(args)
            if unknown: raise ToolError(f'Unexpected arguments: {", ".join(sorted(unknown))}.')
            if missing: raise ToolError(f'Missing arguments: {", ".join(sorted(missing))}.')
        staged = copy.deepcopy(workspace)
        data = _execute(name,args,staged)
        # Verify the result remains JSON-safe before publishing the staged edit.
        json.dumps(staged,allow_nan=False)
        if staged != workspace:
            workspace.clear(); workspace.update(staged)
        return {'ok':True,'data':data}
    except OfflineUnsupported as exc:
        return {'ok': False, 'data': {'error': str(exc)}, 'code': exc.code}
    except (ToolError, ValueError, TypeError, KeyError, OverflowError, RecursionError, OSError) as exc:
        return {'ok':False,'data':{'error':str(exc) or 'Invalid tool arguments or workspace.'}}
