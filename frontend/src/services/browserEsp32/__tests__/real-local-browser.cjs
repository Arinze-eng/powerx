/* Optional real Chromium integration: no toolchain served or uploaded. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const puppeteer = require(process.env.PUPPETEER_CORE || '/vercel/runtimes/node24/lib/node_modules/hyperframes/node_modules/puppeteer-core');
const vitePath = process.env.VITE_MODULE || '/tmp/powerx-test-infra/frontend/node_modules/vite/dist/node/index.js';
const chrome = process.env.CHROME || '/home/vercel-sandbox/.cache/puppeteer/chrome/linux-159.0.8154.59/chrome-linux64/chrome';
const tar = process.env.ESP32_ARCHIVE || '/tmp/powerx-wasm-assets/esp32wasm.tar';
const base = path.resolve(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-esp32-local-'));
(async () => {
 let browser, server;
 try {
  const { build } = await import(pathToFileURL(vitePath));
  fs.writeFileSync(path.join(temp, 'index.html'), '<!doctype html><html><body><input id="file" type="file"><script type="module" src="/main.js"></script></body></html>');
  fs.writeFileSync(path.join(temp, 'main.js'), `
    import {createLocalExperimentalCompiler} from ${JSON.stringify(path.join(base, 'localExperimental.ts'))};
    import {POC_PROFILE} from ${JSON.stringify(path.join(base, 'experimental.ts'))};
    import {elf2image} from ${JSON.stringify(path.join(base, 'image.ts'))};
    import {importExperimentalArchive,openVerifiedExperimentalArchive,removeExperimentalArchive} from ${JSON.stringify(path.join(base, 'archiveImporter.ts'))};
    let cachedFile, storageName;
    window.cacheArchive = async () => {
      const result=await importExperimentalArchive(document.querySelector('#file').files[0],true);
      storageName=result.storageName;
      cachedFile=(await openVerifiedExperimentalArchive(storageName,true)).file;
      return {size:cachedFile.size,entries:result.entries};
    };
    window.removeCache = async () => { if(storageName) await removeExperimentalArchive(storageName); };
    window.run = async (source, corrupt = false, wantImage = false) => {
      const file=cachedFile || document.querySelector('#file').files[0];
      const blob=corrupt ? new Blob([file.slice(0,file.size-1),new Uint8Array([1])]) : file;
      const diagnostics=[];
      try {
        const compiler=createLocalExperimentalCompiler(blob,true);
        const result=await compiler.compile({board:POC_PROFILE.board,output:'elf',file:{name:'sketch.ino',content:source}}, {timeoutMs:240000,onDiagnostic:d=>diagnostics.push(d.message)});
        if(!result.success) return {...result,diagnostics};
        const bytes=new Uint8Array(result.artifact);
        const hash=[...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(b=>b.toString(16).padStart(2,'0')).join('');
        let app64;
        if (wantImage) {
          const app=elf2image(bytes,{elfSha256Offset:0xb0});
          const parts=[];for(let n=0;n<app.length;n+=0x8000)parts.push(String.fromCharCode(...app.subarray(n,n+0x8000)));
          app64=btoa(parts.join(''));
        }
        return {success:true,size:bytes.length,head:[...bytes.slice(0,4)],hash,diagnostics,app64};
      } catch(e) {return {success:false,error:e.message,code:e.code,diagnostics};}
    }; window.ready=true;`);
  await build({configFile:false,root:temp,logLevel:'error',build:{outDir:path.join(temp,'dist'),emptyOutDir:true}});
  const requests=[];
  server=http.createServer((req,res)=>{
    requests.push(`${req.method} ${req.url}`);
    const relative=new URL(req.url,'http://localhost').pathname.slice(1) || 'index.html';
    const name=path.resolve(temp,'dist',relative);
    if(!name.startsWith(path.join(temp,'dist')+path.sep)) {res.writeHead(404);return res.end();}
    res.setHeader('Content-Type', name.endsWith('.js')?'application/javascript':name.endsWith('.html')?'text/html':'application/octet-stream');
    fs.createReadStream(name).on('error',()=>{res.writeHead(404);res.end();}).pipe(res);
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  browser=await puppeteer.launch({headless:true,executablePath:chrome,args:['--no-sandbox','--disable-dev-shm-usage']});
  const page=await browser.newPage();
  page.on('console', m => { if (m.type() === 'error') console.error('browser:',m.text()); });
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction('window.ready');
  await (await page.$('#file')).uploadFile(tar);
  if (process.env.TEST_OPFS) {
    const cache=await page.evaluate(()=>window.cacheArchive());
    assert.equal(cache.size,192747520);assert.equal(cache.entries,1023);
    console.log('PASS verified full toolchain archive persisted to local OPFS');
  }
  if (!process.env.SERIAL_ONLY) {
  const sourceA='void setup(){pinMode(12,OUTPUT);} void loop(){digitalWrite(12,HIGH);delay(123);digitalWrite(12,LOW);delay(27);}';
  const sourceB='void setup(){pinMode(13,OUTPUT);} void loop(){digitalWrite(13,HIGH);delay(222);digitalWrite(13,LOW);delay(31);}';
  const bad=await page.evaluate(s=>window.run(s,true),sourceA);
  assert.equal(bad.success,false);assert.match(bad.error,/SHA-256 mismatch/);console.log('PASS corrupted local archive rejected before loading tools');
  const first=await page.evaluate(s=>window.run(s),sourceA); console.log('first',JSON.stringify(first));
  assert.equal(first.success,true);assert.deepEqual(first.head,[0x7f,69,76,70]);
  const second=await page.evaluate(s=>window.run(s),sourceB); console.log('second',JSON.stringify(second));
  assert.equal(second.success,true);assert.notEqual(first.hash,second.hash);
  const invalid=await page.evaluate(()=>window.run('void setup(){does_not_exist(;} void loop(){}'));
  assert.equal(invalid.success,false);assert.match(invalid.error,/cc1plus|error:/i);
  console.log('PASS two distinct sketches compile into ELF using only local verified archive; syntax errors reported');
  }
  if (process.env.TEST_ESP32_APP_OUT) {
    const serial='void setup(){Serial.begin(115200);Serial.println("POWERX_LOCAL_SETUP_OK");} void loop(){Serial.println("POWERX_LOCAL_LOOP_OK");delay(1000);}';
    const fw=await page.evaluate(s=>window.run(s,false,true),serial);
    assert.equal(fw.success,true,fw.error);
    fs.writeFileSync(process.env.TEST_ESP32_APP_OUT,Buffer.from(fw.app64,'base64'));
    console.log('PASS browser generated ESP32 application image',process.env.TEST_ESP32_APP_OUT);
  }
  if (process.env.TEST_OPFS) await page.evaluate(()=>window.removeCache());
  assert.ok(requests.every(req=>req.startsWith('GET ')));
  assert.ok(requests.every(req=>!req.includes('experimental-esp32-assets')));
  console.log('HTTP requests',JSON.stringify(requests));
 } catch(e) {console.error(e);process.exitCode=1;}
 finally {if(browser)await browser.close();if(server)await new Promise(resolve=>server.close(resolve));fs.rmSync(temp,{recursive:true,force:true});}
})();
