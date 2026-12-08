/**
 * Shared ngspice harness for the engine capability tests.
 *
 * Boots the vendored WASM build in-process (no Web Worker) and exposes just
 * enough to load a deck, run an analysis, and read vectors straight out of the
 * emscripten heap.
 *
 * IMPORTANT: the vendored `ngspice-lib.js` is an emscripten SINGLETON, so
 * there is one engine per process. Vitest gives each test file its own fork
 * (`forks.singleFork: false`), which is why each capability assertion lives in
 * its own file rather than as sequential tests sharing one boot.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadNgSpiceForNode } from '../../simulation/spice/adapters/node/loadNgSpiceForNode';

export const WASM_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../public/wasm/ngspice-interactive',
);

const MODEL_FILES = [
  'analog.cm',
  'digital.cm',
  'spice2poly.cm',
  'table.cm',
  'tlines.cm',
  'xtradev.cm',
  'xtraevt.cm',
];

/** Offsets of `struct vecinfo` as confirmed on this build. */
const V_FLAGS = 8;
const V_REAL = 12;
const V_IMAG = 16;
const V_LEN = 20;

export interface Vec {
  len: number;
  /** Byte pointer to the sample data (realData, or the complex block). */
  real: number;
  imag: number;
  flags: number;
  /** True when the data is interleaved (re, im) pairs, i.e. an `.ac` vector. */
  complex: boolean;
}

export interface NgHarness {
  command(c: string): number;
  curPlot(): string;
  vec(name: string): Vec | null;
  /** Real samples of a vector, de-interleaved when it is a phasor. */
  real(name: string): Float64Array | null;
  /** Imaginary samples of a phasor vector (null for a real-only vector). */
  imag(name: string): Float64Array | null;
  /** First sample of a vector — where the analysis says t begins. */
  starts(name: string): number | null;
  /** Last sample of a vector — the value the analysis left the net at. */
  ends(name: string): number | null;
  /** Replace the loaded circuit with this deck. */
  load(deck: string): void;
  f64: Float64Array;
}

export async function bootNgSpice(): Promise<NgHarness> {
  const M = await loadNgSpiceForNode({ wasmDir: WASM_DIR });
  const FS = M._velxio_fs;
  if (!FS) throw new Error('vendored module exposes no _velxio_fs');
  const h32 = M._velxio_heap32!;
  const f64 = M._velxio_heapf64!;

  const ensureDir = (full: string) => {
    let cur = '';
    for (const p of full.split('/').filter(Boolean)) {
      cur += `/${p}`;
      try {
        FS.mkdir(cur);
      } catch {
        /* already there */
      }
    }
  };
  ensureDir('/usr/local/lib/ngspice');
  ensureDir('/usr/local/share/ngspice/scripts');
  for (const n of MODEL_FILES) {
    FS.writeFile(
      `/usr/local/lib/ngspice/${n}`,
      new Uint8Array(readFileSync(path.join(WASM_DIR, n))),
    );
  }
  const spinit = readFileSync(path.join(WASM_DIR, 'spinit'), 'utf8');
  FS.writeFile('/usr/local/share/ngspice/scripts/spinit', spinit);
  FS.writeFile('/spinit', spinit);

  const api = {
    init: M.cwrap('ngSpice_Init', 'number', [
      'number', 'number', 'number', 'number', 'number', 'number', 'number',
    ]),
    command: M.cwrap('ngSpice_Command', 'number', ['string']),
    curPlot: M.cwrap('ngSpice_CurPlot', 'string', []),
    getVecInfo: M.cwrap('ngGet_Vec_Info', 'number', ['string']),
    nospiceinit: M.cwrap('ngSpice_nospiceinit', 'number', []),
    setInputPath: M.cwrap('ngCM_Input_Path', 'number', ['string']),
  } as unknown as Record<string, (...a: never[]) => unknown>;

  const cmd = (c: string) => (api.command as (x: string) => number)(c);

  // One DISTINCT JS function per callback slot. emscripten's addFunction hands
  // back the slot already bound to a given function whatever signature is
  // asked for, so re-using one closure across slots gives ngspice a mismatched
  // signature and it traps with "null function or function signature
  // mismatch". Same reason NgSpiceNodeAdapter builds a fresh function each.
  const noop = () => () => 0;
  (api.nospiceinit as () => number)();
  const rc = (api.init as (...a: unknown[]) => number)(
    M.addFunction(noop(), 'iiii'),
    M.addFunction(noop(), 'iiii'),
    M.addFunction(noop(), 'iiiiii'),
    M.addFunction(noop(), 'iiiii'),
    M.addFunction(noop(), 'iiii'),
    M.addFunction(noop(), 'iiii'),
    0,
  );
  if (rc !== 0) throw new Error(`ngSpice_Init rc=${rc}`);
  (api.setInputPath as (p: string) => number)('/');
  cmd('set xspice_enabled');
  cmd('source /spinit');
  cmd('option gmin=1e-10 reltol=1e-4');

  const vec = (name: string): Vec | null => {
    const ptr = (api.getVecInfo as (n: string) => number)(name);
    if (!ptr) return null;
    const len = h32[(ptr + V_LEN) >> 2];
    const real = h32[(ptr + V_REAL) >> 2];
    const imag = h32[(ptr + V_IMAG) >> 2];
    const flags = h32[(ptr + V_FLAGS) >> 2];
    if (!len) return null;
    // Real and imaginary pointers are mutually exclusive on this build, as
    // NgSpiceNodeAdapter documents: a `.tran` vector has `realData` set, while
    // a complex `.ac` vector has `realData == NULL` and holds interleaved
    // (re, im) doubles at the *imaginary* pointer. Treating a null `real` as
    // "no data" makes every phasor vector look empty.
    const dataPtr = real || imag;
    if (!dataPtr) return null;
    return { len, real: dataPtr, imag, flags, complex: !real && !!imag };
  };

  /** De-interleave a phasor block into one component. */
  const component = (v: Vec, wantImag: boolean): Float64Array => {
    const out = new Float64Array(v.len);
    if (v.complex) {
      // Interleaved (re, im) doubles: the block starts at v.real, so sample i
      // sits at word 2i (+1 for the imaginary part).
      for (let i = 0; i < v.len; i += 1) {
        out[i] = f64[(v.real >> 3) + i * 2 + (wantImag ? 1 : 0)];
      }
    } else {
      for (let i = 0; i < v.len; i += 1) out[i] = f64[(v.real >> 3) + i];
    }
    return out;
  };

  return {
    command: cmd,
    curPlot: () => (api.curPlot as () => string)(),
    vec,
    real: (name) => {
      const v = vec(name);
      return v ? component(v, false) : null;
    },
    imag: (name) => {
      const v = vec(name);
      return v && v.complex ? component(v, true) : null;
    },
    starts: (name) => {
      const v = vec(name);
      return v ? f64[v.real >> 3] : null;
    },
    ends: (name) => {
      const v = vec(name);
      return v ? f64[(v.real >> 3) + v.len - 1] : null;
    },
    load: (deck) => {
      cmd('remcirc');
      FS.writeFile('/circuit.spc', deck);
      cmd('source /circuit.spc');
    },
    f64,
  };
}
