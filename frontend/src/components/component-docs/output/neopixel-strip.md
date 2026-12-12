---
brand: WS2812B
---

# WS2812B NeoPixel LED Strip (8 pixels)

A fixed, linear strip of eight independently addressable RGB pixels. Connect
**VCC** to 5 V, **GND** to the controller's ground, and **DIN** to the chosen
data pin. Use an 800 kHz WS2812B driver configured for GRB order and eight
pixels (for example `Adafruit_NeoPixel(8, pin, NEO_GRB + NEO_KHZ800)`).

The simulation uses the shared WS2812 edge decoder for bit-banged/PIO signals
and the board's decoded-frame feed where available. Each pixel is updated as
its colour is decoded; a low reset interval starts a new frame and Stop clears
the strip. Unsupported or silent board paths can report a liveness warning.
The model does not simulate supply voltage, current, level shifting, physical
failure, a data-out pad, or chained strips. An eight-pixel strip is fixed in
size; extra frame pixels are ignored.
