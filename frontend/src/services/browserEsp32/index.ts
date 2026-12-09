import { validSketchSource } from './sketchPolicy';

/**
 * Opt-in transport only. An experimental Worker adapter exists separately; no
 * external toolchain artifacts ship here and nothing connects this to the product.
 * This module itself does not contact a server or load code from a URL.
 */

export interface VerifiedProfile {
  /** Identifies the intended fixture/toolchain/protocol; not cryptographic verification. */
  id: string;
  board: string; // exact FQBN, including any build options
  output: 'elf' | 'bin';
  /** Exact, previously verified fixture; this is intentionally not a C++ parser. */
  file: { name: string; content: string };
}

/** Explicit laboratory-only source mode; never presented as a verified toolchain. */
export interface ExperimentalSketchProfile {
  id: string;
  board: string;
  output: 'elf';
  mode: 'experimental-single-ino';
}
type Profile = VerifiedProfile | ExperimentalSketchProfile;

export interface BrowserCompileRequest {
  board: string;
  file: { name: string; content: string };
  output: 'elf' | 'bin';
}

export interface Diagnostic {
  severity: 'info' | 'warning' | 'error';
  message: string;
}

export type BrowserCompileResult =
  | { success: true; output: 'elf' | 'bin'; artifact: ArrayBuffer; stdout: string; stderr: string }
  | { success: false; error: string; stdout: string; stderr: string };

export type BrowserCompilerErrorCode =
  | 'disabled'
  | 'unavailable'
  | 'unsupported'
  | 'cancelled'
  | 'timeout'
  | 'worker_error'
  | 'protocol_error';

export class BrowserCompilerError extends Error {
  readonly code: BrowserCompilerErrorCode;
  constructor(code: BrowserCompilerErrorCode, message: string) {
    super(message);
    this.name = 'BrowserCompilerError';
    this.code = code;
  }
}

/** A fresh, dedicated worker for each invocation. No worker URL is accepted here. */
export interface CompilerWorker {
  postMessage(message: unknown): void;
  terminate(): void;
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  addEventListener(type: 'error', listener: (event: ErrorEvent) => void): void;
  addEventListener(type: 'messageerror', listener: (event: MessageEvent) => void): void;
}

export interface BrowserCompilerConfig {
  enabled?: boolean;
  /** Locally owned worker factory, e.g. a statically bundled module worker. */
  createWorker?: () => CompilerWorker;
  /** Only add profiles after the actual worker + artifacts have been tested end-to-end. */
  verifiedProfiles?: readonly VerifiedProfile[];
  experimentalSketchProfile?: ExperimentalSketchProfile;
}

export type Availability =
  | { status: 'disabled'; reason: string }
  | { status: 'unavailable'; reason: string }
  | { status: 'configured-unverified'; reason: string };

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function exactKeys(value: Record<string, unknown>, keys: string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}
function validProfile(profile: VerifiedProfile): boolean {
  return (
    record(profile) &&
    exactKeys(profile, ['id', 'board', 'output', 'file']) &&
    typeof profile.id === 'string' &&
    profile.id.length > 0 &&
    typeof profile.board === 'string' &&
    profile.board.length > 0 &&
    (profile.output === 'elf' || profile.output === 'bin') &&
    record(profile.file) &&
    exactKeys(profile.file, ['name', 'content']) &&
    typeof profile.file.name === 'string' &&
    profile.file.name.length > 0 &&
    typeof profile.file.content === 'string'
  );
}
function matches(request: BrowserCompileRequest, p: Profile): boolean {
  return (
    record(request) &&
    exactKeys(request, ['board', 'file', 'output']) &&
    record(request.file) &&
    exactKeys(request.file, ['name', 'content']) &&
    request.board === p.board &&
    request.output === p.output &&
    ('mode' in p
      ? request.file.name === 'sketch.ino' && validSketchSource(request.file.content)
      : request.file.name === p.file.name && request.file.content === p.file.content)
  );
}

/**
 * Protocol v1, each direction uses a dedicated worker per build:
 * client -> {type:'hello', protocol:1, profileId, board, output}
 * worker -> {type:'ready', protocol:1, profileId, board, output}
 * client -> {type:'compile', protocol:1, profileId, board, output, file}
 * worker -> {type:'diagnostic', severity, message} (zero or more)
 * worker -> {type:'result', success:true, output, artifact:ArrayBuffer, stdout, stderr}
 *        OR {type:'result', success:false, error, stdout, stderr}
 * Worker errors, malformed messages, cancellation and timeouts terminate the worker.
 * A matching handshake is a compatibility check, not proof a toolchain is correct;
 * a profile ID does not authenticate a toolchain or establish correctness.
 */
export class BrowserEsp32Compiler {
  private readonly enabled: boolean;
  private readonly createWorker?: () => CompilerWorker;
  private readonly profiles: Profile[];

  constructor(config: BrowserCompilerConfig = {}) {
    this.enabled = config.enabled === true;
    this.createWorker = config.createWorker;
    this.profiles = (config.verifiedProfiles ?? []).map((profile) => {
      if (!validProfile(profile)) throw new TypeError('Invalid verified browser compiler profile');
      return { ...profile, file: { ...profile.file } };
    });
    const experimental = config.experimentalSketchProfile;
    if (experimental !== undefined) {
      if (
        !record(experimental) ||
        !exactKeys(experimental, ['id', 'board', 'output', 'mode']) ||
        typeof experimental.id !== 'string' ||
        !experimental.id ||
        typeof experimental.board !== 'string' ||
        !experimental.board ||
        experimental.output !== 'elf' ||
        experimental.mode !== 'experimental-single-ino'
      )
        throw new TypeError('Invalid experimental sketch profile');
      this.profiles.push({ ...experimental });
    }
    if (new Set(this.profiles.map((p) => p.id)).size !== this.profiles.length) {
      throw new TypeError('Browser compiler profile IDs must be unique');
    }
    if (
      this.profiles.some((profile, i) =>
        this.profiles
          .slice(0, i)
          .some(
            (other) =>
              profile.board === other.board &&
              profile.output === other.output &&
              ('mode' in profile ||
                'mode' in other ||
                matches(
                  { board: profile.board, output: profile.output, file: profile.file },
                  other,
                )),
          ),
      )
    ) {
      throw new TypeError('Browser compiler profiles must not match the same request');
    }
  }

  availability(): Availability {
    if (!this.enabled)
      return { status: 'disabled', reason: 'Browser compilation is not opted in.' };
    if (!this.createWorker || this.profiles.length === 0) {
      return {
        status: 'unavailable',
        reason: 'No worker and compatible profiles are configured.',
      };
    }
    return {
      status: 'configured-unverified',
      reason: 'Worker compatibility is checked when a build starts.',
    };
  }

  compile(
    request: BrowserCompileRequest,
    options: {
      signal?: AbortSignal;
      timeoutMs?: number;
      onDiagnostic?: (d: Diagnostic) => void;
    } = {},
  ): Promise<BrowserCompileResult> {
    const availability = this.availability();
    if (availability.status === 'disabled' || availability.status === 'unavailable') {
      return Promise.reject(new BrowserCompilerError(availability.status, availability.reason));
    }
    const profile = this.profiles.find((p) => matches(request, p));
    if (!profile) {
      return Promise.reject(
        new BrowserCompilerError(
          'unsupported',
          'Request is unsupported by the configured profile or sketch policy.',
        ),
      );
    }
    const timeoutMs = options.timeoutMs ?? 120_000;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
      return Promise.reject(new TypeError('timeoutMs must be a positive finite timer duration'));
    }
    if (options.signal?.aborted) {
      return Promise.reject(
        new BrowserCompilerError('cancelled', 'Browser compilation was cancelled.'),
      );
    }
    // Snapshot the request now; caller mutation cannot change what is sent.
    const file = 'mode' in profile ? { ...request.file } : { ...profile.file };
    return new Promise((resolve, reject) => {
      let worker: CompilerWorker;
      try {
        worker = this.createWorker!();
      } catch {
        reject(
          new BrowserCompilerError('unavailable', 'Browser compiler worker could not be created.'),
        );
        return;
      }
      let settled = false;
      let phase: 'ready' | 'result' = 'ready';
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (error?: BrowserCompilerError, result?: BrowserCompileResult) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        try {
          worker.terminate();
        } catch {
          /* cleanup must not hide the result */
        }
        if (error) reject(error);
        else resolve(result!);
      };
      const onAbort = () =>
        finish(new BrowserCompilerError('cancelled', 'Browser compilation was cancelled.'));
      const protocolError = () =>
        finish(
          new BrowserCompilerError(
            'protocol_error',
            'Browser compiler worker sent an invalid or incompatible message.',
          ),
        );
      const send = (message: unknown) => {
        if (settled) return;
        try {
          worker.postMessage(message);
        } catch {
          finish(
            new BrowserCompilerError('worker_error', 'Could not send to browser compiler worker.'),
          );
        }
      };
      try {
        worker.addEventListener('message', (event) => {
          if (settled) return;
          const data: unknown = event.data;
          if (!record(data)) return protocolError();
          if (phase === 'ready') {
            if (
              data.type !== 'ready' ||
              data.protocol !== 1 ||
              data.profileId !== profile.id ||
              data.board !== profile.board ||
              data.output !== profile.output
            )
              return protocolError();
            phase = 'result';
            send({
              type: 'compile',
              protocol: 1,
              profileId: profile.id,
              board: profile.board,
              output: profile.output,
              file,
            });
            return;
          }
          if (data.type === 'diagnostic') {
            if (
              (data.severity !== 'info' &&
                data.severity !== 'warning' &&
                data.severity !== 'error') ||
              typeof data.message !== 'string'
            )
              return protocolError();
            try {
              options.onDiagnostic?.({ severity: data.severity, message: data.message });
            } catch {
              /* UI callback failure must not corrupt the compiler session */
            }
            return;
          }
          if (
            data.type !== 'result' ||
            typeof data.stdout !== 'string' ||
            typeof data.stderr !== 'string'
          )
            return protocolError();
          if (
            data.success === true &&
            data.output === profile.output &&
            data.artifact instanceof ArrayBuffer &&
            data.artifact.byteLength > 0
          ) {
            finish(undefined, {
              success: true,
              output: profile.output,
              artifact: data.artifact,
              stdout: data.stdout,
              stderr: data.stderr,
            });
          } else if (
            data.success === false &&
            typeof data.error === 'string' &&
            data.error.length > 0
          ) {
            finish(undefined, {
              success: false,
              error: data.error,
              stdout: data.stdout,
              stderr: data.stderr,
            });
          } else protocolError();
        });
        if (settled) return;
        worker.addEventListener('error', () =>
          finish(new BrowserCompilerError('worker_error', 'Browser compiler worker failed.')),
        );
        if (settled) return;
        worker.addEventListener('messageerror', () =>
          finish(
            new BrowserCompilerError(
              'protocol_error',
              'Browser compiler message could not be deserialized.',
            ),
          ),
        );
        if (settled) return;
        options.signal?.addEventListener('abort', onAbort, { once: true });
        if (options.signal?.aborted) return onAbort();
        timer = setTimeout(
          () => finish(new BrowserCompilerError('timeout', 'Browser compilation timed out.')),
          timeoutMs,
        );
        send({
          type: 'hello',
          protocol: 1,
          profileId: profile.id,
          board: profile.board,
          output: profile.output,
        });
      } catch {
        finish(
          new BrowserCompilerError(
            'worker_error',
            'Browser compiler worker could not be initialized.',
          ),
        );
      }
    });
  }
}
