const byte RED = 8, YELLOW = 9, GREEN = 10, BUTTON = 4;
unsigned long enterTime;
byte phase;
bool requested, wasPressed;

void showPhase(byte next) {
  phase = next;
  enterTime = millis();
  digitalWrite(RED, phase == 2);
  digitalWrite(YELLOW, phase == 1);
  digitalWrite(GREEN, phase == 0);
  Serial.println(phase == 0 ? "GREEN" : phase == 1 ? "YELLOW" : "RED");
}

void setup() {
  Serial.begin(115200);
  pinMode(RED, OUTPUT);
  pinMode(YELLOW, OUTPUT);
  pinMode(GREEN, OUTPUT);
  pinMode(BUTTON, INPUT_PULLUP);
  showPhase(0);
}

void loop() {
  bool down = digitalRead(BUTTON) == LOW;
  if (down != wasPressed) {
    Serial.println(down ? "REQUEST" : "RELEASE");
    if (down && phase == 0) requested = true;
    wasPressed = down;
  }
  unsigned long elapsed = millis() - enterTime;
  if (phase == 0 && (elapsed >= 6000 || (requested && elapsed >= 1000))) {
    requested = false;
    showPhase(1);
  } else if (phase == 1 && elapsed >= 1500) showPhase(2);
  else if (phase == 2 && elapsed >= 4500) showPhase(0);
}
