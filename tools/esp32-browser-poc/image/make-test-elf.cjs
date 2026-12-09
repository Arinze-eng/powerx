// Generate a disposable application ELF for test.cjs, then EXIT before running it
// because concurrent GCC/LD WASM and esptool processes can exceed available RAM.
'use strict';
const fs=require('node:fs'),path=require('node:path');
const {compile}=require('../pipeline.js');
const root=process.env.ESP32_RELEASE||'/tmp/powerx-wasm-assets/unpacked';
const manifest=JSON.parse(fs.readFileSync(path.join(root,'manifest.json')));
const load=async p=>fs.readFileSync(path.join(root,p));
const factories={cc1plus:require(path.join(root,'tools/cc1plus.js')),as:require(path.join(root,'tools/xtensa-esp32-elf-as.js')),ld:require(path.join(root,'tools/xtensa-esp32-elf-ld.js'))};
compile({manifest,load,factories,source:'void setup(){pinMode(2, OUTPUT);}\nvoid loop(){digitalWrite(2,HIGH); delay(1000); digitalWrite(2,LOW); delay(1000);}',progress:p=>console.log(p)})
.then(r=>{fs.writeFileSync(path.join(__dirname,'.test-app.elf'),r.elf); console.log('wrote .test-app.elf');})
.catch(e=>{console.error(e.stack||e);process.exitCode=1});
