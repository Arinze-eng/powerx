'use strict';
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto'),assert=require('node:assert/strict');
const {compile}=require('./pipeline.js');
const root=path.resolve(process.argv[2]||'/tmp/powerx-wasm-assets/unpacked');
const load=async p=>fs.readFileSync(path.join(root,p));
const manifest=JSON.parse(fs.readFileSync(path.join(root,'manifest.json'))), b=manifest.boards.esp32;
assert.equal(manifest.chip,'esp32');assert.equal(manifest.arch,'xtensa');assert.equal(b.mcu,'esp32');
assert.deepEqual(b.asFlags,['--longcalls','--text-section-literals']);
const cc=fs.readFileSync(path.join(root,b.templates.cc1plus),'utf8').split(/\r?\n/);const ld=fs.readFileSync(path.join(root,b.templates.ld),'utf8').split(/\r?\n/);
assert(cc.includes(b.sketchSrc));assert(ld.includes(b.sketchObj));assert(b.link.includes('vfs'+b.sketchObj));
assert(cc.some(a=>a.includes('/esp32/3.1.1/cores/esp32')));
for(const rel of [manifest.isystem,...manifest.tools,...Object.values(b.templates),...b.headers,...b.link])assert(fs.existsSync(path.join(root,rel)),'missing manifest input: '+rel);
const factories={cc1plus:require(path.join(root,'tools/cc1plus.js')),as:require(path.join(root,'tools/xtensa-esp32-elf-as.js')),ld:require(path.join(root,'tools/xtensa-esp32-elf-ld.js'))};
const sketches=[
'void setup(){pinMode(2, OUTPUT);}\nvoid loop(){digitalWrite(2,HIGH); delay(1000); digitalWrite(2,LOW); delay(1000);}',
'void setup(){pinMode(4, OUTPUT);}\nvoid loop(){digitalWrite(4,HIGH); delay(333); digitalWrite(4,LOW); delay(777);}'
];
const hash=b=>crypto.createHash('sha256').update(b).digest('hex');
(async()=>{console.log('node',process.version,'manifest',manifest.chip,manifest.arch,'headers',b.headers.length,'link inputs',b.link.length,'core 3.1.1');let results=[];for(let i=0;i<sketches.length;i++){let start=Date.now();const r=await compile({manifest,load,factories,source:sketches[i],progress:p=>console.log(`case ${i+1}: ${p}`)});assert.deepEqual(Array.from(r.elf.slice(0,4)),[0x7f,69,76,70]);assert.equal(new DataView(r.elf.buffer,r.elf.byteOffset,r.elf.byteLength).getUint16(18,true),94);const row={case:i+1,elfBytes:r.elf.length,elfSha256:hash(r.elf),assemblyBytes:r.assemblyBytes,assemblySha256:hash(r.assembly),objectBytes:r.objectBytes,objectSha256:hash(r.object),ms:Date.now()-start};console.log(JSON.stringify(row));results.push(row);}
for(const key of ['elfSha256','assemblySha256','objectSha256'])assert.notEqual(results[0][key],results[1][key]);let error;const stages=[];try{await compile({manifest,load,factories,source:'void setup( { this is invalid; }\nvoid loop() {}',progress:p=>stages.push(p)});}catch(e){error=e;}assert(error&&/\[cc1plus\]/.test(error.message)&&/error:/.test(error.message));assert(!stages.includes('as')&&!stages.includes('ld'));console.log('malformed rejected:',error.message.slice(0,1200));console.log('PASS');})().catch(e=>{console.error(e.stack||e);process.exitCode=1});
