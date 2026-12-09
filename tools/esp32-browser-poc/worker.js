'use strict';
// Run the actual separately supplied Emscripten tools in a disposable Worker.
importScripts('pipeline.js');
const assetRoot = new URL('assets/', self.location.href);
const factories = {};
for (const [name, file] of [['cc1plus','cc1plus.js'],['as','xtensa-esp32-elf-as.js'],['ld','xtensa-esp32-elf-ld.js']]) {
  importScripts(new URL('tools/'+file, assetRoot).href);
  const factory = self.createModule;
  factories[name] = options => factory({...options, locateFile: name => new URL('tools/'+name, assetRoot).href});
}
async function load(path) {
  const r = await fetch(new URL(path, assetRoot));
  if (!r.ok) throw new Error('Fetching '+path+': HTTP '+r.status);
  return new Uint8Array(await r.arrayBuffer());
}
self.onmessage = async ({data}) => {
  try {
    const manifest = JSON.parse(new TextDecoder().decode(await load('manifest.json')));
    if (manifest.chip !== 'esp32' || manifest.arch !== 'xtensa' || !manifest.boards?.esp32) throw Error('Wrong bundle: need ESP32 Xtensa manifest');
    const result = await Esp32Pipeline.compile({manifest,load,factories,source:data.source,progress:stage=>postMessage({type:'progress',stage})});
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',result.elf)), x=>x.toString(16).padStart(2,'0')).join('');
    postMessage({type:'result',elf:result.elf,hash,assemblyBytes:result.assemblyBytes,objectBytes:result.objectBytes},[result.elf.buffer]);
  } catch (e) { postMessage({type:'error',message:e.stack||String(e)}); }
};
