# Compiled firmware fixture

`avr-adafruit-bme280.ino.hex` is built from the adjacent sketch for
`arduino:avr:uno` using Arduino AVR core 1.8.8, Adafruit BME280 Library 2.3.0,
Adafruit BusIO 1.17.4, and Adafruit Unified Sensor 1.1.15. The `-77.ino.hex` variant was built with `--build-property compiler.cpp.extra_flags=-DSENSOR_ADDR=0x77`. The real library's
`begin`, compensation, normal mode and forced-measurement calls run in avr8js.
Example rebuild with those libraries installed:

```
arduino-cli compile --fqbn arduino:avr:uno --output-dir /tmp/bme-build avr-adafruit-bme280
cp /tmp/bme-build/avr-adafruit-bme280.ino.hex .
```
