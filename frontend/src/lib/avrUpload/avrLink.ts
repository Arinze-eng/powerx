/**
 * The byte pipe the AVR bootloader protocols run over, and the error type
 * every upload step reports through. Protocol code only sees this interface,
 * so the protocols can be tested against a fake board.
 */

export type AvrUploadErrorKind = 'sync' | 'signature' | 'protocol' | 'cancelled' | 'input';

export class AvrUploadError extends Error {
  readonly kind: AvrUploadErrorKind;
  /** True once a flash page was sent: the board may hold a partial image. */
  readonly written: boolean;

  constructor(kind: AvrUploadErrorKind, message: string, written = false) {
    super(message);
    this.name = 'AvrUploadError';
    this.kind = kind;
    this.written = written;
  }
}

export interface AvrLink {
  write(bytes: Uint8Array): Promise<void>;
  /**
   * Read exactly `n` bytes. Resolves null on timeout; bytes that arrived
   * before the timeout stay buffered for the next read.
   */
  read(n: number, timeoutMs: number): Promise<Uint8Array | null>;
  /** Discard any buffered input. */
  drain(): void;
  /** Pulse DTR the way the Arduino auto-reset circuit expects. */
  resetBoard(): Promise<void>;
  sleep(ms: number): Promise<void>;
  close(): Promise<void>;
}

/** What the protocol runner asks the caller before it writes flash. */
export interface WriteGate {
  /** Called once the signature matches and before the first page is sent. */
  confirm(): Promise<boolean>;
  /** Called immediately before the first flash write goes out. */
  markWritten(): void;
}
