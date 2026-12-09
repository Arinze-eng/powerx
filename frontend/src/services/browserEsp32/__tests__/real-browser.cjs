/* Optional local integration test. Executes the Vite-built *real* Worker in Chromium.
   Requires trusted, separately supplied assets; never copies them into build output. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const puppeteer = require(
  process.env.PUPPETEER_CORE ||
    '/vercel/runtimes/node24/lib/node_modules/hyperframes/node_modules/puppeteer-core',
);
const vitePath =
  process.env.VITE_MODULE || '/tmp/powerx-test-infra/frontend/node_modules/vite/dist/node/index.js';
const chrome =
  process.env.CHROME ||
  '/home/vercel-sandbox/.cache/puppeteer/chrome/linux-159.0.8154.59/chrome-linux64/chrome';
const assets = path.resolve(process.env.ESP32_ASSETS || '/tmp/powerx-wasm-assets/unpacked');
const base = path.resolve(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-esp32-test-'));
(async () => {
  let browser, server;
  try {
    const { build } = await import(pathToFileURL(vitePath));
    fs.writeFileSync(
      path.join(temp, 'index.html'),
      '<!doctype html><html><body><script type="module" src="/main.js"></script></body></html>',
    );
    fs.writeFileSync(
      path.join(temp, 'main.js'),
      `
      import { createExperimentalPocCompiler, createExperimentalPocWorker, POC_PROFILE } from ${JSON.stringify(path.join(base, 'experimental.ts'))};
      window.run = async (content, changes = {}) => {
        const client = createExperimentalPocCompiler(true);
        const request = {board:POC_PROFILE.board, output:'elf', file:{name:'sketch.ino', content}, ...changes};
        const stages=[];
        try {
          const result = await client.compile(request, {timeoutMs:240000, onDiagnostic:d=>stages.push(d.message)});
          if (!result.success) return {success:false, error:result.error, stages};
          const bytes = new Uint8Array(result.artifact);
          const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(b=>b.toString(16).padStart(2,'0')).join('');
          return {success:true, hash, size:bytes.length, head:[...bytes.slice(0,20)], stages};
        } catch(e) { return {exception:e.code || e.message, stages}; }
      };
      window.probe = (patch = {}) => new Promise((resolve, reject) => {
        const worker = createExperimentalPocWorker();
        const timer = setTimeout(() => { worker.terminate(); reject(new Error('probe timed out')); }, 5000);
        worker.onerror = reject;
        worker.onmessage = ({data}) => {
          if (data.type === 'ready') worker.postMessage({type:'compile', protocol:1, profileId:POC_PROFILE.id, board:POC_PROFILE.board, output:'elf', file:{name:'sketch.ino',content:'#include <WiFi.h>'}, ...patch});
          else { clearTimeout(timer); worker.terminate(); resolve(data); }
        };
        worker.postMessage({type:'hello', protocol:1, profileId:POC_PROFILE.id, board:POC_PROFILE.board, output:'elf'});
      });
      window.ready = true;`,
    );
    await build({
      configFile: false,
      root: temp,
      logLevel: 'error',
      build: { outDir: path.join(temp, 'dist'), emptyOutDir: true },
    });
    let available = false;
    let missingFile = null;
    let manifestOverride = null;
    server = http.createServer((req, res) => {
      const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
      const prefix = '/experimental-esp32-assets/';
      const root = pathname.startsWith(prefix) ? assets : path.join(temp, 'dist');
      const relative = pathname.startsWith(prefix)
        ? pathname.slice(prefix.length)
        : pathname.slice(1) || 'index.html';
      const filename = path.resolve(root, relative);
      if (
        !filename.startsWith(root + path.sep) ||
        (pathname.startsWith(prefix) && (!available || relative === missingFile))
      ) {
        res.writeHead(404);
        return res.end();
      }
      if (pathname === prefix + 'manifest.json' && manifestOverride !== null) {
        res.setHeader('Content-Type', 'application/json');
        return res.end(manifestOverride);
      }
      const ext = path.extname(filename);
      res.setHeader(
        'Content-Type',
        ext === '.js'
          ? 'text/javascript'
          : ext === '.wasm'
            ? 'application/wasm'
            : ext === '.html'
              ? 'text/html'
              : 'application/octet-stream',
      );
      if (req.method === 'HEAD') {
        if (!fs.existsSync(filename)) res.writeHead(404);
        return res.end();
      }
      const stream = fs.createReadStream(filename);
      stream.on('error', () => {
        if (!res.headersSent) res.writeHead(404);
        res.end();
      });
      stream.pipe(res);
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    browser = await puppeteer.launch({
      headless: true,
      executablePath: chrome,
      args: ['--no-sandbox', '--disable-dev-shm-usage'],
    });
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.waitForFunction('window.ready');
    for (const patch of [
      {},
      { board: 'esp32:esp32:esp32s3' },
      { file: { name: 'sketch.ino', content: 'x'.repeat(65537) } },
      { file: { name: 'second.ino', content: 'void setup(){} void loop(){}' } },
      {
        file: { name: 'sketch.ino', content: 'void setup(){} void loop(){}' },
        libraries: ['WiFi'],
      },
    ]) {
      const mismatch = await page.evaluate((p) => window.probe(p), patch);
      assert.equal(mismatch.success, false);
      assert.match(mismatch.error, /Invalid or incompatible compile request/);
    }
    const source =
      '#include <Arduino.h>\n#define LED_PIN 12\nint twice(int n){return n*2;}\nvoid setup(){pinMode(LED_PIN, OUTPUT);}\nvoid loop(){digitalWrite(LED_PIN, HIGH); delay(twice(123)); digitalWrite(LED_PIN, LOW); delay(27);}';
    const missing = await page.evaluate((s) => window.run(s), source);
    assert.equal(missing.success, false);
    assert.match(missing.error, /asset unavailable: manifest\.json \(HTTP 404\)/);
    available = true;
    missingFile = 'tools/cc1plus.wasm';
    const missingWasm = await page.evaluate((s) => window.run(s), source);
    assert.equal(missingWasm.success, false);
    assert.match(missingWasm.error, /asset unavailable: tools\/cc1plus\.wasm \(HTTP 404\)/);
    missingFile = null;
    manifestOverride = JSON.stringify({
      ...JSON.parse(fs.readFileSync(path.join(assets, 'manifest.json'), 'utf8')),
      isystem: 'data:text/plain,not-a-local-asset',
    });
    const maliciousPath = await page.evaluate((s) => window.run(s), source);
    assert.equal(maliciousPath.success, false);
    assert.match(maliciousPath.error, /manifest recipe digest mismatch/);
    manifestOverride = null;
    for (const [src, patch] of [
      ['#include <WiFi.h>\nvoid setup(){} void loop(){}', {}],
      ['x'.repeat(65537), {}],
      [source, { board: 'esp32:esp32:esp32s3' }],
      [source, { libraries: ['WiFi'] }],
      [source, { output: 'bin' }],
      [source, { file: { name: 'other.ino', content: source } }],
    ]) {
      const unsupported = await page.evaluate(([s, p]) => window.run(s, p), [src, patch]);
      assert.equal(unsupported.exception, 'unsupported');
    }
    const one = await page.evaluate((s) => window.run(s), source);
    assert.equal(one.success, true, JSON.stringify(one));
    assert.deepEqual(one.head.slice(0, 7), [127, 69, 76, 70, 1, 1, 1]);
    assert.equal(one.head[16], 2);
    assert.equal(one.head[18], 94);
    assert.deepEqual(one.stages, [
      'loading headers',
      'cc1plus',
      'as',
      'loading linker inputs',
      'ld',
    ]);
    const two = await page.evaluate(() =>
      window.run(
        'unsigned count = 0;\nvoid setup(){pinMode(14, OUTPUT);}\nvoid loop(){count++; digitalWrite(14, count % 2); delay(19);}',
      ),
    );
    assert.equal(two.success, true, JSON.stringify(two));
    assert.notEqual(one.hash, two.hash);
    const bad = await page.evaluate(() =>
      window.run('void setup( { this is invalid; }\nvoid loop() {}'),
    );
    assert.equal(bad.success, false);
    assert.match(bad.error, /\[cc1plus\].*exit 1/s);
    assert.match(bad.error, /error:/);
    assert(!bad.stages.includes('as'));
    console.log(
      JSON.stringify({
        browser: await browser.version(),
        missing: missing.error,
        missingWasm: missingWasm.error,
        one,
        two,
        invalid: bad.error.slice(0, 200),
      }),
    );
    console.log(
      'PASS: actual Vite-built worker, real compiler, two distinct Xtensa ELFs, invalid source, absent assets',
    );
  } finally {
    if (browser) await browser.close();
    if (server) await new Promise((resolve) => server.close(resolve));
    fs.rmSync(temp, { recursive: true, force: true });
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
