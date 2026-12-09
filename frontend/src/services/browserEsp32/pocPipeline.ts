// @ts-nocheck -- direct POC port; see README.
// Adapted from tools/esp32-browser-poc/pipeline.js; see README for provenance.
// ESP32 WASM orchestration. Tools and their separate GPL licenses are external.
// Pipeline uses the bundle templates, as in the upstream Pico reference driver.
const Esp32Pipeline = (function(){
 'use strict';
 const enc=new TextEncoder();
 function normalize(p){let a=p.startsWith('/'), s=[]; for(const x of p.split('/')) {if(!x||x==='.')continue; if(x==='..'){if(s.length&&s.at(-1)!=='..')s.pop();else if(!a)s.push(x);} else s.push(x);}return (a?'/':'')+s.join('/');}
 function preprocess(source){return '#include <Arduino.h>\n#line 1 "sketch.ino"\n'+source+'\n';}
 function args(template){return template.split(/\r?\n/).filter(x=>x!=='');}
 function pathArg(a){if(a.startsWith('/'))return normalize(a);if(a.startsWith('-L/'))return '-L'+normalize(a.slice(2));if(a.startsWith('--sysroot=/'))return '--sysroot='+normalize(a.slice(10));return a;}
 async function run(factory,label,argv,inputs,outputs){
  const lines=[]; let module, status;
  const oldExit = typeof process !== 'undefined' ? process.exitCode : undefined;
  try {
   module=await factory({noInitialRun:true,print:s=>lines.push(s),printErr:s=>lines.push(s)});
   for(const [p,b] of inputs){const i=p.lastIndexOf('/');if(i>0)module.FS.mkdirTree(p.slice(0,i));module.FS.writeFile(p,b);}
   for(const p of outputs){const i=p.lastIndexOf('/');if(i>0)module.FS.mkdirTree(p.slice(0,i));}
   status=module.callMain([...argv]);
  } catch(e){throw new Error('['+label+'] '+(e.stack||e)+'\n'+lines.join('\n'));}
  finally {if(typeof process !== 'undefined')process.exitCode=oldExit;}
  if(status!==0)throw new Error('['+label+'] exit '+status+'\n'+lines.join('\n'));
  const out=new Map();for(const p of outputs){try{out.set(p,module.FS.readFile(p));}catch(e){throw new Error('['+label+'] output missing: '+p+'\n'+lines.join('\n'));}}
  return {out,lines};
 }
 async function compile({manifest,load,factories,source,progress=(_stage: string)=>{}}){const b=manifest.boards.esp32;
  const [ccText,ldText,isysText]=await Promise.all([load(b.templates.cc1plus),load(b.templates.ld),load(manifest.isystem)].map(async p=>new TextDecoder().decode(await p)));
  const cc=args(ccText);let i=cc.indexOf('-o');if(i<0)throw Error('Missing cc1 -o');cc[i+1]='/work/sketch.s';let cs=['-quiet',...args(isysText).flatMap(p=>['-isystem',p]),...cc.filter(x=>x!=='-quiet')];
  const ld=args(ldText).map(pathArg);i=ld.indexOf('-o');if(i<0)throw Error('Missing ld -o');ld[i+1]='/work/sketch.elf';
  async function populate(rels,skip){const map=new Map();const unique=[...new Set(rels)].filter(rel=>rel!==skip);for(let i=0;i<unique.length;i+=16){const batch=unique.slice(i,i+16);await Promise.all(batch.map(async rel=>map.set(rel.replace(/^vfs/,''),await load(rel))));}return map;}
  progress('loading headers');const header=await populate(b.headers);header.set(b.sketchSrc,enc.encode(preprocess(source)));
  progress('cc1plus');const assembly=(await run(factories.cc1plus,'cc1plus',cs,header,['/work/sketch.s'])).out.get('/work/sketch.s');
  progress('as');const object=(await run(factories.as,'as',[...b.asFlags,'-o',b.sketchObj,'/work/sketch.s'],new Map([['/work/sketch.s',assembly]]),[b.sketchObj])).out.get(b.sketchObj);
  progress('loading linker inputs');const links=await populate(b.link,'vfs'+b.sketchObj);links.set(b.sketchObj,object);
  progress('ld');const elf=(await run(factories.ld,'ld',ld,links,['/work/sketch.elf'])).out.get('/work/sketch.elf');
  return {elf,assembly,object,assemblyBytes:assembly.length,objectBytes:object.length};
 }
 return {compile,preprocess,normalize};
})();

export default Esp32Pipeline;
