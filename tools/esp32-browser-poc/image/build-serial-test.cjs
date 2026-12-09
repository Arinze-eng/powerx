'use strict';
const fs=require('node:fs'),path=require('node:path');
const {compile}=require('../pipeline.js');
const root=process.env.ESP32_RELEASE||'/tmp/powerx-wasm-assets/unpacked';
const manifest=JSON.parse(fs.readFileSync(path.join(root,'manifest.json')));
const load=async p=>fs.readFileSync(path.join(root,p));
const factories={cc1plus:require(path.join(root,'tools/cc1plus.js')),as:require(path.join(root,'tools/xtensa-esp32-elf-as.js')),ld:require(path.join(root,'tools/xtensa-esp32-elf-ld.js'))};
const source='void setup(){Serial.begin(115200); Serial.println("POWERX_QEMU_SETUP_OK");}\nvoid loop(){Serial.println("POWERX_QEMU_LOOP_OK"); delay(1000); }';
compile({manifest,load,factories,source,progress:p=>console.log(p)}).then(r=>{fs.writeFileSync(path.join(__dirname,'serial-test.elf'),r.elf);console.log('wrote serial-test.elf');}).catch(e=>{console.error(e.stack||e);process.exitCode=1});
