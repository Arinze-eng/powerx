/** Classic dedicated worker. The separately provisioned tool bundle is trusted code. */
import pipeline from './pocPipeline';
import { POC_BOARD, POC_PROFILE_ID } from './pocFixtures';
import { validSketchSource } from './sketchPolicy';

const scope = self as unknown as {
  location: Location;
  importScripts: (...urls: string[]) => void;
  postMessage: (message: unknown, transfer?: Transferable[]) => void;
  onmessage: ((event: MessageEvent) => void) | null;
  createModule?: (options: Record<string, unknown>) => unknown;
};
const root = new URL('/experimental-esp32-assets/', scope.location.origin);
let profileId = '';
const board = POC_BOARD;
let phase: 'hello' | 'compile' | 'done' = 'hello';

function assetUrl(path: string): URL {
  if (
    typeof path !== 'string' ||
    !path ||
    path.startsWith('/') ||
    /[\\%?#:\x00-\x1f\x7f]/.test(path) ||
    path.split('/').some((part) => !part || part === '.' || part === '..')
  ) {
    throw new Error('Invalid experimental compiler asset path');
  }
  const url = new URL(path, root);
  if (url.origin !== root.origin || !url.pathname.startsWith(root.pathname)) {
    throw new Error('Invalid experimental compiler asset path');
  }
  return url;
}
async function requestAsset(path: string, method: 'GET' | 'HEAD'): Promise<Response> {
  const url = assetUrl(path);
  let response: Response;
  try {
    response = await fetch(url, { method, credentials: 'same-origin', redirect: 'error' });
  } catch {
    throw new Error(`Experimental compiler asset unavailable: ${path}`);
  }
  if (!response.ok)
    throw new Error(`Experimental compiler asset unavailable: ${path} (HTTP ${response.status})`);
  return response;
}
async function load(path: string): Promise<Uint8Array> {
  return new Uint8Array(await (await requestAsset(path, 'GET')).arrayBuffer());
}
function fail(error: unknown) {
  phase = 'done';
  const message = error instanceof Error ? error.message : String(error);
  scope.postMessage({
    type: 'result',
    success: false,
    error: message,
    stdout: '',
    stderr: message,
  });
}
function matches(data: Record<string, unknown>) {
  return (
    data.protocol === 1 &&
    data.profileId === POC_PROFILE_ID &&
    (!profileId || data.profileId === profileId) &&
    data.board === board &&
    data.output === 'elf'
  );
}
function validateElf(bytes: Uint8Array): ArrayBuffer {
  if (
    bytes.length < 52 ||
    bytes[0] !== 0x7f ||
    bytes[1] !== 69 ||
    bytes[2] !== 76 ||
    bytes[3] !== 70 ||
    bytes[4] !== 1 ||
    bytes[5] !== 1 ||
    bytes[6] !== 1 ||
    new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(16, true) !== 2 ||
    new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(18, true) !== 94
  ) {
    throw new Error('Compiler did not produce a 32-bit little-endian Xtensa executable ELF');
  }
  return bytes.slice().buffer as ArrayBuffer;
}
async function compile(source: string) {
  const manifestBytes = await load('manifest.json');
  // This pins the captured recipe, not the assets it references or their origin.
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(manifestBytes).buffer));
  const hex = Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('');
  if (hex !== '9f6574a2f74685050d05d26f39b172c54c9239b0d20dd9aaa4ba5f6277ad2d7f')
    throw new Error('Wrong experimental bundle: manifest recipe digest mismatch');
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(manifestBytes));
  } catch {
    throw new Error('Experimental compiler asset unavailable or invalid: manifest.json');
  }
  const manifest = parsed as {
    chip?: string;
    arch?: string;
    boards?: { esp32?: { mcu?: string } };
  } | null;
  if (
    !manifest ||
    manifest.chip !== 'esp32' ||
    manifest.arch !== 'xtensa' ||
    manifest.boards?.esp32?.mcu !== 'esp32'
  ) {
    throw new Error('Wrong experimental bundle: expected classic ESP32 Xtensa');
  }
  // Check separately supplied binary presence without downloading the large files twice.
  for (const file of ['cc1plus.wasm', 'as-new.wasm', 'ld-new.wasm']) {
    await requestAsset(`tools/${file}`, 'HEAD');
  }
  const factories: Record<string, (options: Record<string, unknown>) => unknown> = {};
  for (const [name, file] of [
    ['cc1plus', 'cc1plus.js'],
    ['as', 'xtensa-esp32-elf-as.js'],
    ['ld', 'xtensa-esp32-elf-ld.js'],
  ]) {
    try {
      scope.importScripts(assetUrl(`tools/${file}`).href);
    } catch {
      throw new Error(`Experimental compiler asset unavailable or invalid: tools/${file}`);
    }
    const factory = scope.createModule;
    if (typeof factory !== 'function')
      throw new Error(`Invalid experimental compiler tool: tools/${file}`);
    factories[name] = (options) =>
      factory({ ...options, locateFile: (filename: string) => assetUrl(`tools/${filename}`).href });
    scope.createModule = undefined;
  }
  const result = await pipeline.compile({
    manifest,
    load,
    factories,
    source,
    progress: (stage: string) =>
      scope.postMessage({ type: 'diagnostic', severity: 'info', message: stage }),
  });
  const artifact = validateElf(result.elf);
  phase = 'done';
  scope.postMessage(
    { type: 'result', success: true, output: 'elf', artifact, stdout: '', stderr: '' },
    [artifact],
  );
}
scope.onmessage = ({ data }: MessageEvent) => {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    if (phase === 'hello') {
      phase = 'done';
      scope.postMessage({ type: 'protocol_error' });
    } else if (phase === 'compile') fail('Invalid compile request');
    return;
  }
  if (phase === 'hello') {
    if (data.type !== 'hello' || Object.keys(data).length !== 5 || !matches(data)) {
      phase = 'done';
      scope.postMessage({ type: 'protocol_error' });
      return;
    }
    profileId = data.profileId;
    phase = 'compile';
    scope.postMessage({ type: 'ready', protocol: 1, profileId, board, output: 'elf' });
  } else if (
    phase === 'compile' &&
    data.type === 'compile' &&
    matches(data) &&
    data.file &&
    typeof data.file === 'object' &&
    !Array.isArray(data.file) &&
    Object.keys(data.file).length === 2 &&
    data.file.name === 'sketch.ino' &&
    validSketchSource(data.file.content) &&
    Object.keys(data).length === 6
  ) {
    phase = 'done'; // do not allow concurrent or duplicate compilations
    void compile(data.file.content).catch(fail);
  } else if (phase === 'compile') fail('Invalid or incompatible compile request');
};
