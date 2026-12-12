// Arduino AVR + Miguel Balboa MFRC522 1.4.12. No reset wire.
#include <SPI.h>
#include <MFRC522.h>
MFRC522 reader(10, MFRC522::UNUSED_PIN);
void setup() {
  Serial.begin(115200);
  SPI.begin();
  reader.PCD_Init();
  Serial.print("VERSION:"); Serial.println(reader.PCD_ReadRegister(MFRC522::VersionReg), HEX);
}
void loop() {
  if (reader.PICC_IsNewCardPresent() && reader.PICC_ReadCardSerial()) {
    Serial.print("UID:");
    for (byte i=0; i<reader.uid.size; i++) {
      if (reader.uid.uidByte[i] < 16) Serial.print('0');
      Serial.print(reader.uid.uidByte[i], HEX);
    }
    Serial.println();
    reader.PICC_HaltA();
  }
}
