/** Text the ESP32 upload dialog shows the user. Kept out of the component file so it is testable and the component file exports only components. */
import { RESET_LABELS, type Esp32BoardKind } from './boards';
import { describeEsp32Port, esp32PortMismatch, type Esp32PortIdentity } from './usbPortIdentity';
import type { Esp32UploadInfo } from './uploadEsp32';

export function displayName(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, '?').slice(0, 120);
}

function hex(value: number): string {
  return `0x${value.toString(16).toUpperCase()}`;
}

export function confirmText(info: Esp32UploadInfo, sourceName: string, board: Esp32BoardKind, port: Esp32PortIdentity): string {
  const regions = info.parts.map((part) => `  ${part.name}: ${part.bytes} bytes at ${hex(part.address)}`).join('\n');
  const reset = info.reset === 'manual'
    ? 'Manual reset: before you press OK, hold BOOT, tap RESET, then release BOOT. The board must already be in download mode.'
    : `The board is reset into download mode next (${RESET_LABELS[info.reset]}).`;
  const mismatch = esp32PortMismatch(board, info.reset, port);
  return `Upload to ${info.label}\n\n` +
    `Source: ${displayName(sourceName)}\n` +
    `${describeEsp32Port(port)}\n` +
    (mismatch ? `\n${mismatch}\n` : '') +
    `\nWrites:\n${regions}\n\n` +
    `The board's program is replaced. NVS (WiFi credentials, Preferences) and other data partitions are not erased.\n\n` +
    `${reset}\n\nContinue?`;
}
