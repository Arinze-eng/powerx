#include <Wire.h>
#include <Adafruit_BME280.h>
#ifndef SENSOR_ADDR
#define SENSOR_ADDR 0x76
#endif
Adafruit_BME280 bme;
void setup() {
  Serial.begin(115200);
  Serial.println(bme.begin(SENSOR_ADDR) ? "BEGIN=OK" : "BEGIN=FAIL");
  bme.setSampling(Adafruit_BME280::MODE_NORMAL, Adafruit_BME280::SAMPLING_X1,
    Adafruit_BME280::SAMPLING_X1, Adafruit_BME280::SAMPLING_X1);
}
int count = 0;
void loop() {
  if (count == 5) bme.setSampling(Adafruit_BME280::MODE_FORCED, Adafruit_BME280::SAMPLING_X1,
    Adafruit_BME280::SAMPLING_X1, Adafruit_BME280::SAMPLING_X1);
  if (count >= 5) {
    if (!bme.takeForcedMeasurement()) Serial.println("FORCED=FAIL");
    Serial.print("FORCED T=");
  } else Serial.print("READ T=");
  count++; Serial.print(bme.readTemperature(), 2);
  Serial.print(" P="); Serial.print(bme.readPressure(), 0);
  Serial.print(" H="); Serial.println(bme.readHumidity(), 2);
  delay(100);
}
