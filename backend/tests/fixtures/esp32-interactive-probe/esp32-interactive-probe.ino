void setup() {
  Serial.begin(115200);
  pinMode(4, INPUT_PULLUP);
  pinMode(2, OUTPUT);
  Serial.println("INTERACTIVE_SETUP_READY");
}
void loop() {
  if (Serial.available()) {
    int c = Serial.read();
    digitalWrite(2, c == '1' ? HIGH : LOW);
    Serial.printf("RX:%c PIN4:%d\n", c, digitalRead(4));
  }
  delay(10);
}
