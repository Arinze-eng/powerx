// Exercises the real worker module and real rp2040js firmware in a separate
// thread without window/document. The bridge only adapts Node's message port.
// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { build } from 'esbuild';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

let dir: string;
let workerFile: string;
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'pico-worker-'));
  workerFile = join(dir, 'bridge.mjs');
  await build({
    entryPoints: [fileURLToPath(new URL('../lib/assistantPiWorker.ts', import.meta.url))],
    outfile: join(dir, 'pico.mjs'),
    bundle: true,
    format: 'esm',
    platform: 'node',
    plugins: [
      {
        name: 'asset',
        setup(b) {
          b.onResolve({ filter: /\?url$/ }, (args) => ({ path: args.path, namespace: 'asset' }));
          b.onLoad({ filter: /.*/, namespace: 'asset' }, () => ({
            contents: 'export default "unused.wasm"',
            loader: 'js',
          }));
        },
      },
    ],
  });
  writeFileSync(
    workerFile,
    `import { parentPort } from 'node:worker_threads';\nawait import('./pico.mjs');\nglobalThis.postMessage = m => parentPort.postMessage(m);\nparentPort.on('message', data => globalThis.onmessage({data}));\n`,
  );
});
afterAll(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function start(binary: string, seconds = 0.2) {
  const worker = new Worker(workerFile, { stdout: true, stderr: true });
  const result = new Promise<{ type: string; serialBytes?: Uint8Array; truncated?: boolean }>(
    (resolve, reject) => {
      const timeout = setTimeout(() => {
        worker.terminate();
        reject(new Error('worker timed out'));
      }, 90_000);
      worker.once('error', (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      worker.once('message', (data) => {
        clearTimeout(timeout);
        resolve(data);
      });
    },
  );
  worker.postMessage({ type: 'start', binary, seconds });
  return { worker, result };
}

describe('isolated real RP2040 worker', () => {
  it('boots raw Arduino-Pico flash and captures UART0, never UART1', async () => {
    const firmware = readFileSync(
      fileURLToPath(
        new URL(
          './board-buses/fixtures/rp2040-uart-chip/rp2040-uart-chip.ino.bin',
          import.meta.url,
        ),
      ),
    ).toString('base64');
    const { worker, result } = start(firmware, 3);
    try {
      const message = await result;
      expect(message.type).toBe('done');
      const serial = new TextDecoder().decode(message.serialBytes);
      expect(serial).toContain('READY');
      expect(serial).toContain('debug PING');
      expect(serial).not.toContain('\nPING\n'); // Serial2, not the monitor
      expect(message.truncated).toBe(false);
    } finally {
      await worker.terminate();
    }
  }, 100_000);
  it('boots a second real Arduino-Pico core image and observes its console', async () => {
    const firmware = readFileSync(
      fileURLToPath(
        new URL(
          './board-buses/fixtures/conf-rp2040-console/conf-rp2040-console.ino.bin',
          import.meta.url,
        ),
      ),
    ).toString('base64');
    const { worker, result } = start(firmware, 2);
    try {
      const message = await result;
      expect(message.type).toBe('done');
      expect(new TextDecoder().decode(message.serialBytes)).toContain('READY');
    } finally {
      await worker.terminate();
    }
  }, 100_000);
  it('rejects real core firmware with corrupt boot2 CRC or invalid vectors', async () => {
    const original = readFileSync(
      fileURLToPath(
        new URL(
          './board-buses/fixtures/rp2040-uart-chip/rp2040-uart-chip.ino.bin',
          import.meta.url,
        ),
      ),
    );
    for (const offset of [10, 252, 256, 260]) {
      const bytes = Buffer.from(original);
      if (offset >= 256) bytes.writeUInt32LE(0, offset);
      else bytes[offset] ^= 1;
      const { worker, result } = start(bytes.toString('base64'));
      try {
        expect((await result).type).toBe('error');
      } finally {
        await worker.terminate();
      }
    }
  }, 20_000);
  it('rejects ELF, UF2 and malformed base64 rather than misload them', async () => {
    for (const bytes of [
      Buffer.concat([Buffer.from('\x7fELF'), Buffer.alloc(300)]),
      Buffer.concat([
        Buffer.from([0x55, 0x46, 0x32, 0x0a, 0x57, 0x51, 0x5d, 0x9e]),
        Buffer.alloc(300),
      ]),
    ]) {
      const { worker, result } = start(bytes.toString('base64'));
      try {
        expect((await result).type).toBe('error');
      } finally {
        await worker.terminate();
      }
    }
    for (const binary of ['not base64!', Buffer.alloc(512).toString('base64')]) {
      const { worker, result } = start(binary);
      try {
        expect((await result).type).toBe('error');
      } finally {
        await worker.terminate();
      }
    }
  }, 20_000);
});
