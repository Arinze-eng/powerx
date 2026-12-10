/**
 * The error type every ESP32 upload step reports through. `written` is true
 * once the first flash byte was sent: the board may then hold a partial image.
 */

export type Esp32UploadErrorKind = 'input' | 'sync' | 'chip' | 'protocol' | 'cancelled';

export class Esp32UploadError extends Error {
  readonly kind: Esp32UploadErrorKind;
  readonly written: boolean;

  constructor(kind: Esp32UploadErrorKind, message: string, written = false) {
    super(message);
    this.name = 'Esp32UploadError';
    this.kind = kind;
    this.written = written;
  }
}
