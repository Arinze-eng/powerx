// Hardware-equivalent bench sketch: an active-low button from D2 to GND.
unsigned int edges = 0;
bool wasPressed = false;
bool flood = false;

void setup() {
  pinMode(2, INPUT_PULLUP);
  Serial.begin(115200);
  Serial.println(F("READY"));
}

void loop() {
  bool pressed = digitalRead(2) == LOW;
  if (pressed != wasPressed) {
    wasPressed = pressed;
    Serial.print(pressed ? F("DOWN:") : F("UP:"));
    Serial.println(++edges);
  }
  if (Serial.available()) {
    int byte = Serial.read();
    if (byte == '!') flood = true;
    Serial.print(F("RX:"));
    Serial.print(byte);
    Serial.print(':');
    Serial.println(edges);
  }
  if (flood) Serial.write('x');
}
