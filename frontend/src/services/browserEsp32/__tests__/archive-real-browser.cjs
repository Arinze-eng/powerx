/* Opt-in local-only integration test; archive is passed via Chromium's file input,
 * never served over HTTP. Requires Vite, puppeteer-core, Chromium and the archive. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const puppeteer = require(process.env.PUPPETEER_CORE || '/vercel/runtimes/node24/lib/node_modules/hyperframes/node_modules/puppeteer-core');
const vite = process.env.VITE_MODULE || '/tmp/powerx-test-infra/frontend/node_modules/vite/dist/node/index.js';
const chrome = process.env.CHROME || '/home/vercel-sandbox/.cache/puppeteer/chrome/linux-159.0.8154.59/chrome-linux64/chrome';
const archive = process.env.ESP32_ARCHIVE || '/tmp/powerx-wasm-assets/esp32wasm.tar';
const base = path.resolve(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-browser-'));
(async () => {
  let browser, server;
  try {
    fs.writeFileSync(path.join(tmp, 'index.html'), '<input type="file" id="file"><script type="module" src="/main.js"></script>');
    fs.writeFileSync(path.join(tmp, 'main.js'), `
      import {importExperimentalArchive, openVerifiedExperimentalArchive, removeExperimentalArchive} from ${JSON.stringify(path.join(base, 'archiveImporter.ts'))};
      import sha256 from ${JSON.stringify(path.join(base, 'vendor/js-sha256.js'))};
      window.run = async () => {
        const file = document.querySelector('#file').files[0];
        let disabled = false;
        try { await importExperimentalArchive(file); } catch(e) { disabled = /disabled/.test(e.message); }
        const result = await importExperimentalArchive(file, true);
        const root = await navigator.storage.getDirectory();
        const verified = await openVerifiedExperimentalArchive(result.storageName, true);
        if (verified.entries !== result.entries) throw new Error('Stored entry count changed');
        const copy = verified.file;
        const h = sha256.create();
        for (let i=0; i<copy.size; i+=1048576) h.update(new Uint8Array(await copy.slice(i,i+1048576).arrayBuffer()));
        const out = {disabled, ...result, size:copy.size, digest:h.hex()};
        const handle = await root.getFileHandle(result.storageName);
        const writer = await handle.createWritable({keepExistingData:true});
        await writer.seek(0); await writer.write(new Uint8Array([0])); await writer.close();
        try { await openVerifiedExperimentalArchive(result.storageName, true); out.tamperingRejected = false; }
        catch(e) { out.tamperingRejected = /SHA-256 mismatch/.test(e.message); }
        await removeExperimentalArchive(result.storageName);
        try { await root.getFileHandle(result.storageName); out.removed = false; } catch(e) { out.removed = e.name === 'NotFoundError'; }
        return out;
      };
      window.ready = true;`);
    const { build } = await import(pathToFileURL(vite));
    await build({configFile:false, root:tmp, logLevel:'error', build:{outDir:path.join(tmp,'dist')}});
    const requests = [];
    server = http.createServer((req,res) => {
      requests.push({url:req.url, method:req.method});
      if (req.method !== 'GET') {res.writeHead(405); return res.end();}
      const pathname = new URL(req.url, 'http://localhost').pathname;
      const filename = path.resolve(tmp,'dist', pathname === '/' ? 'index.html' : '.' + pathname);
      if (!filename.startsWith(path.join(tmp,'dist') + path.sep)) {res.writeHead(403); return res.end();}
      try { res.setHeader('Content-Type', filename.endsWith('.js') ? 'text/javascript' : 'text/html'); res.end(fs.readFileSync(filename)); } catch {res.writeHead(404); res.end();}
    });
    await new Promise(r=>server.listen(0,'127.0.0.1',r));
    browser = await puppeteer.launch({executablePath:chrome, headless:true, args:['--no-sandbox']});
    const page = await browser.newPage();
    const external = [];
    await page.setRequestInterception(true);
    page.on('request', req => {
      if (!req.url().startsWith(`http://127.0.0.1:${server.address().port}/`)) { external.push(req.url()); return req.abort(); }
      req.continue();
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.waitForFunction('window.ready === true');
    await (await page.$('#file')).uploadFile(archive);
    const result = await page.evaluate(() => window.run());
    assert.equal(result.disabled,true); assert.equal(result.size,192747520);
    assert.equal(result.digest,'ce2bdd62c0a0bde5876b941679ec6c626e0b54de28e1e7bdbeddc34220aad5e1');
    assert.equal(result.entries,1023); assert.equal(result.removed,true); assert.equal(result.tamperingRejected,true);
    assert.deepEqual(external, []); assert(requests.every(r=>r.method === 'GET'));
    console.log(JSON.stringify({result, requests, external}));
  } finally {
    if (browser) await browser.close();
    if (server) await new Promise(r=>server.close(r));
    fs.rmSync(tmp,{recursive:true,force:true});
  }
})().catch(e=>{console.error(e); process.exitCode=1;});
