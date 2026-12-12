# MFRC522 SPI reader — limited virtual UID

The `mfrc522` part models one virtual ISO 14443-A PICC with a **four-byte UID** (default `DE AD BE EF`). During a simulation click the reader's button to remove or present it, or use the `present` property. Set `uid` to exactly eight hexadecimal digits, optionally separated by spaces, colons or hyphens. The first byte cannot be `88` (the cascade tag). An invalid UID makes the card absent until corrected. Removing/re-presenting or changing the UID clears its halted state. Settings are project properties.

## Wiring

On an Arduino Uno connect SDA (NSS, *not I²C SDA*) to D10, SCK to D13, MOSI to D11, MISO to D12, and RST to a GPIO or leave it unconnected; real hardware also needs 3.3V and GND. The MFRC522 is a **3.3 V device**: use appropriate level shifting with a 5 V Uno. The virtual part does not simulate supply, level compatibility, current, antenna, IRQ pin output or RF. Select is active-low; SPI mode 0, MSB first. Other modes raise a bus diagnostic; this byte-level model does not reproduce clock-phase corruption. A floating select does not select the part. The reset pin is active-low. Real circuit wiring should always follow the module's datasheet.

## Modeled subset

MFRC522 register SPI read/write including continuous FIFO reads/writes, 64-byte FIFO and overflow indication, version 0x92, soft/hard reset (only the modeled registers have representative reset values), IRQ status/clear, CalcCRC with ISO14443-A preset, and Transceive/StartSend. Commands complete instantaneously. With antenna drivers enabled, REQA/WUPA, one cascade-level anticollision (93 20), select (93 70, BCC and CRC checked) and HLTA are modeled; absent or unsupported exchanges set TimerIRq immediately. Response: ATQA 04 00, SAK 08 and CRC_A. This supports the UID-detection path in the Miguel Balboa MFRC522 Arduino library, not the whole chip. It does not emulate collisions, 7/10-byte UIDs, known-UID partial anticollision, actual timer periods, multiple cards, Crypto1/MIFARE authentication, card memory read/write, clone/self-test behavior, or general NFC protocols. Unimplemented registers store values for library initialization but do not implement their physical effects; CRC preset is fixed to CRC_A. Unsupported authentication times out rather than pretending success.

This is a synchronous tab-local SPI responder for in-browser boards. QEMU/remote masters need a portable model running beside the guest; none is provided, and the bus reports a missing remote responder. Do not expect it to work on those engines. `IRQ`, physical timing and voltage are not modeled.

Register reference: [NXP MFRC522 data sheet, Rev. 3.9](https://www.nxp.com/docs/en/data-sheet/MFRC522.pdf), sections 8.1, 8.3, 9 and 10.
