/** Experimental single-sketch ESP32 compiler using only a user-provided local archive. */
import pipeline from './pocPipeline';
import { POC_BOARD, POC_PROFILE_ID } from './pocFixtures';
import { validSketchSource } from './sketchPolicy';
import { openPinnedLocalArchive } from './localArchive';

const scope = self as unknown as {
  importScripts: (...urls: string[]) => void;
  postMessage: (message: unknown, transfer?: Transferable[]) => void;
  onmessage: ((event: MessageEvent) => void) | null;
  createModule?: (options: Record<string, unknown>) => unknown;
};
let phase: 'configure' | 'hello' | 'compile' | 'done' = 'configure';
let archive: Blob | undefined;
function fail(error: unknown) {
  phase = 'done';
  const message = error instanceof Error ? error.message : String(error);
  scope.postMessage({ type: 'result', success: false, error: message, stdout: '', stderr: message });
}
function matches(data: Record<string, unknown>) {
  return data.protocol === 1 && data.profileId === POC_PROFILE_ID && data.board === POC_BOARD && data.output === 'elf';
}
function validateElf(bytes: Uint8Array): ArrayBuffer {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 52 || bytes[0] !== 0x7f || bytes[1] !== 69 || bytes[2] !== 76 || bytes[3] !== 70 || bytes[4] !== 1 || bytes[5] !== 1 || bytes[6] !== 1 || dv.getUint16(16, true) !== 2 || dv.getUint16(18, true) !== 94)
    throw Error('Compiler did not produce a 32-bit little-endian Xtensa executable ELF');
  return bytes.slice().buffer as ArrayBuffer;
}
async function compile(source: string) {
  const urls: string[] = [];
  try {
    if (!archive) throw Error('No local compiler archive selected');
    scope.postMessage({ type: 'diagnostic', severity: 'info', message: 'Verifying local compiler archive' });
    const bundle = await openPinnedLocalArchive(archive);
    archive = undefined;
    const load = async (path: string) => new Uint8Array(await bundle.get(path).arrayBuffer());
    const bytes = await load('manifest.json');
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes).buffer));
    const hex = Array.from(hash, b => b.toString(16).padStart(2, '0')).join('');
    if (hex !== '9f6574a2f74685050d05d26f39b172c54c9239b0d20dd9aaa4ba5f6277ad2d7f') throw Error('Compiler manifest digest mismatch');
    const manifest = JSON.parse(new TextDecoder().decode(bytes));
    if (manifest?.chip !== 'esp32' || manifest?.arch !== 'xtensa' || manifest?.boards?.esp32?.mcu !== 'esp32') throw Error('Expected classic ESP32 Xtensa toolchain');
    const factories: Record<string, (options: Record<string, unknown>) => unknown> = {};
    for (const [name, script, wasm] of [
      ['cc1plus', 'cc1plus.js', 'cc1plus.wasm'],
      ['as', 'xtensa-esp32-elf-as.js', 'as-new.wasm'],
      ['ld', 'xtensa-esp32-elf-ld.js', 'ld-new.wasm'],
    ]) {
      const js = URL.createObjectURL(new Blob([bundle.get(`tools/${script}`)], { type: 'application/javascript' }));
      const binary = URL.createObjectURL(new Blob([bundle.get(`tools/${wasm}`)], { type: 'application/wasm' }));
      urls.push(js, binary);
      try { scope.importScripts(js); }
      catch { throw Error(`Cannot load locally verified compiler script ${script}; check browser content security policy`); }
      const factory = scope.createModule;
      if (typeof factory !== 'function') throw Error(`Invalid local compiler tool: ${script}`);
      factories[name] = options => factory({ ...options, locateFile: (filename: string) => {
        if (filename !== wasm) throw Error(`Unexpected compiler asset requested: ${filename}`);
        return binary;
      }});
      scope.createModule = undefined;
    }
    const result = await pipeline.compile({ manifest, load, factories, source,
      progress: (stage: string) => scope.postMessage({ type: 'diagnostic', severity: 'info', message: stage }) });
    const artifact = validateElf(result.elf);
    phase = 'done';
    scope.postMessage({ type: 'result', success: true, output: 'elf', artifact, stdout: '', stderr: '' }, [artifact]);
  } finally { for (const url of urls) URL.revokeObjectURL(url); }
}
scope.onmessage = ({ data }: MessageEvent) => {
  if (phase === 'configure') {
    if (data?.type !== 'configure-local-archive' || Object.keys(data).length !== 2 || !(data.archive instanceof Blob)) {
      phase = 'done'; scope.postMessage({ type: 'protocol_error' }); return;
    }
    archive = data.archive;
    phase = 'hello'; return;
  }
  if (phase === 'hello') {
    if (!data || data.type !== 'hello' || Object.keys(data).length !== 5 || !matches(data)) {
      phase = 'done'; scope.postMessage({ type: 'protocol_error' }); return;
    }
    phase = 'compile'; scope.postMessage({ type: 'ready', protocol: 1, profileId: POC_PROFILE_ID, board: POC_BOARD, output: 'elf' }); return;
  }
  if (phase === 'compile' && data?.type === 'compile' && matches(data) && data.file && typeof data.file === 'object' && !Array.isArray(data.file) && Object.keys(data.file).length === 2 && data.file.name === 'sketch.ino' && validSketchSource(data.file.content) && Object.keys(data).length === 6) {
    phase = 'done'; void compile(data.file.content).catch(fail); return;
  }
  if (phase === 'compile') fail('Invalid or incompatible compile request');
};
