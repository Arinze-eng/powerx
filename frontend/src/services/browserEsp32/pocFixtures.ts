/** Captured POC recipes: IDs name expected behavior, not cryptographic verification. */
export const POC_BOARD = 'esp32:esp32:esp32:PartitionScheme=huge_app';
export const POC_PROFILE_ID = 'esp32-xtensa-poc-arduino-3.1.1-single-ino-v2';
export const POC_SOURCE =
  'void setup(){pinMode(2, OUTPUT);}\nvoid loop(){digitalWrite(2,HIGH); delay(1000); digitalWrite(2,LOW); delay(1000);}';
