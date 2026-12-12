#include <SPI.h>
const int A=10,B=9;
void wr(int cs, byte reg, byte value) { digitalWrite(cs,LOW); SPI.transfer(reg|0x80); SPI.transfer(value); digitalWrite(cs,HIGH); }
byte rd(int cs, byte reg) {digitalWrite(cs,LOW); SPI.transfer(reg); byte v=SPI.transfer(0); digitalWrite(cs,HIGH); return v;}
void setup() {
 Serial.begin(9600); pinMode(A,OUTPUT);pinMode(B,OUTPUT);digitalWrite(A,HIGH);digitalWrite(B,HIGH);SPI.begin();
 SPI.beginTransaction(SPISettings(1000000, MSBFIRST, SPI_MODE0));
 if(rd(A,0x42)!=0x12 || rd(B,0x42)!=0x12) {Serial.println("FAIL VERSION");return;}
 wr(A,1,0x81);wr(B,1,0x81);wr(B,1,0x85);
 wr(A,0x0d,0x80); wr(A,0, 'H');wr(A,0,'i');wr(A,0x22,2);
 wr(A,1,0x83);
 if(!(rd(A,0x12)&8) || !(rd(B,0x12)&0x40) || rd(B,0x13)!=2) {Serial.println("FAIL IRQ");return;}
 wr(B,0x0d,rd(B,0x10));
 if(rd(B,0)!='H' || rd(B,0)!='i') {Serial.println("FAIL DATA");return;}
 wr(A,0x12,8);wr(B,0x12,0x40);
 if(rd(A,0x12) || rd(B,0x12)) {Serial.println("FAIL CLEAR");return;}
 Serial.println("LORA OK");
}
void loop(){}
