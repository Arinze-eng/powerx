# Firmware fixture

`mfrc522-uid.ino.hex` was built from the adjacent sketch using Arduino CLI,
`arduino:avr@1.8.8` and the Miguel Balboa `MFRC522@1.4.12` Arduino library:

```
arduino-cli core install arduino:avr@1.8.8
arduino-cli lib install MFRC522@1.4.12
arduino-cli compile --fqbn arduino:avr:uno --output-dir out mfrc522-uid
```

The library's UID detection, anticollision, CRC and halt code runs as AVR
firmware in the integration test. The dependency is not needed to run the test
because the checked-in Intel HEX already contains it. The library is released
into the public domain by its authors; see https://github.com/miguelbalboa/rfid.
