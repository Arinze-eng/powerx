'use strict';
// Integration comparison: needs Node >= 22 with type stripping, Python esptool 4.9,
// the unpacked release and pipeline; no reference output is substituted on failure.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),cp=require('node:child_process'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const {elf2image,mergeFlashImage,sha256}=require('./esp32-image.ts');
const root=process.env.ESP32_RELEASE||'/tmp/powerx-wasm-assets/unpacked';
const pythonPath=process.env.ESPTOOL_PYTHONPATH||'/tmp/powerx-esptool-test';
const work=fs.mkdtempSync(path.join(__dirname,'.test-'));
function tool(args){const p=cp.spawnSync('python3',['-m','esptool','--chip','esp32',...args],{encoding:'utf8',env:{...process.env,PYTHONPATH:pythonPath}});if(p.status!==0)throw Error(`esptool failed: ${p.stdout}\n${p.stderr}`);}
function write(name,data){const p=path.join(work,name);fs.writeFileSync(p,data);return p;}
function compare(elf, name, options, flags){const src=write(name+'.elf',elf),ref=path.join(work,name+'.bin');tool(['elf2image','--flash_mode','dio','--flash_freq','40m','--flash_size','4MB',...flags,'-o',ref,src]);const result=Buffer.from(elf2image(elf,options));assert.deepEqual(result,fs.readFileSync(ref));console.log('PASS byte-identical esptool elf2image:',name,result.length,crypto.createHash('sha256').update(result).digest('hex'));return result;}
(async()=>{try{
for(const n of [0,1,55,56,63,64,65,1000,100000]){const x=Buffer.alloc(n);for(let i=0;i<n;i++)x[i]=i*7+3;assert.equal(Buffer.from(sha256(x)).toString('hex'),crypto.createHash('sha256').update(x).digest('hex'));}console.log('PASS SHA-256 comparison');
const bootbin=fs.readFileSync(process.env.ESP32_BOOTLOADER_BIN||'/tmp/bootloader_dio_40m-arduino-3.1.1.bin');
const elfPath=process.env.ESP32_APP_ELF;
if(!elfPath) throw new Error('Set ESP32_APP_ELF to a separately generated application ELF (keeps compiler memory out of this test process)');
const built={elf:fs.readFileSync(elfPath)};
const app=compare(built.elf,'arduino-blink',{elfSha256Offset:0xb0},['--elf-sha256-offset','0xb0']);
// Synthetic partition bytes test placement only, not bootability or table integrity.
const part=Buffer.from([0xaa,0x50,1,2,3,4,0xff]);const parts=write('partitions.bin',part), b=write('bootloader.bin',bootbin),a=write('app.bin',app),merged=path.join(work,'merged.bin');tool(['merge_bin','--fill-flash-size','4MB','-o',merged,'0x1000',b,'0x8000',parts,'0x10000',a]);assert.deepEqual(Buffer.from(mergeFlashImage(bootbin,part,app)),fs.readFileSync(merged));console.log('PASS esptool merge_bin byte comparison (synthetic partition, NOT a boot test)');
assert.throws(()=>elf2image(new Uint8Array(52))); const bad=Buffer.from(built.elf);bad.writeUInt16LE(243,18);assert.throws(()=>elf2image(bad),/Xtensa/);assert.throws(()=>mergeFlashImage(bootbin,part,app,1024));assert.throws(()=>mergeFlashImage(Buffer.alloc(0x7001,0xe9),part,app),/overlaps/);assert.throws(()=>mergeFlashImage(bootbin,part,Buffer.alloc(4)),/magic/);assert.throws(()=>elf2image(built.elf,{elfSha256Offset:0}),/within a segment/);console.log('PASS invalid input checks');
}finally{fs.rmSync(work,{recursive:true,force:true});}})().catch(e=>{console.error(e.stack||e);process.exitCode=1});
