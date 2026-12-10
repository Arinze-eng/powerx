/** Text the upload dialog shows the user. Kept out of the component file so it is testable and the component file exports only components. */
import type { UploadInfo } from './uploadAvr';
import { portMismatch, describePort, type PortIdentity } from './usbPortIdentity';

export function displayName(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, '?').slice(0, 120);
}

export function confirmText(info: UploadInfo, sourceName: string, port: PortIdentity): string {
  const mismatch = portMismatch(info.board, port);
  return `Upload to ${info.label}\n\n` +
    `Source: ${displayName(sourceName)}\n` +
    `${describePort(port)}\n` +
    (mismatch ? `\n${mismatch}\n` : '') +
    `Writes ${info.pages} flash page(s), ${info.bytes} bytes from address 0. ` +
    `The board's existing program is replaced. Flash after those bytes is not erased, so old code may remain past the new program's end.\n\n` +
    `The board is reset into its bootloader next. Its signature is checked before any write; a different board is refused.\n\n` +
    `Continue?`;
}

