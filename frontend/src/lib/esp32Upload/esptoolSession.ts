/// <reference types="w3c-web-serial" />
/**
 * The only module that loads esptool-js. It turns a picked Web Serial port
 * into the Esp32Session uploadEsp32() drives. esptool-js is loaded on first
 * use so the editor does not pay for it until someone flashes a board.
 */
import { Esp32UploadError } from './errors';
import { syncFailureMessage } from './uploadEsp32';
import type { Esp32Session } from './uploadEsp32';
import type { Esp32FlashPart } from './image';
import type { ResetMode } from './boards';
import type { SerialPortLike } from '../avrUpload/webSerialLink';

/** Baud rate after the handshake. Conservative: works on the common USB-serial chips. */
export const FLASH_BAUD = 460800;

const BEFORE_RESET: Record<ResetMode, 'default_reset' | 'usb_reset' | 'no_reset'> = {
  auto: 'default_reset',
  'native-usb': 'usb_reset',
  manual: 'no_reset',
};

/** esptool prints progress dots and blank lines; only real text reaches the dialog. */
function meaningful(line: string): string | null {
  const text = line.trim();
  return text && !/^\.+$/.test(text) ? text : null;
}

export interface ConnectOptions {
  /**
   * Erase the whole flash chip before writing, not just the regions in
   * `parts`. The dialog offers it as "Erase flash on upload": what the board
   * kept (WiFi credentials, files, preferences) goes too. Default false.
   */
  eraseAll?: boolean;
}

/**
 * Reset the board into its download mode, connect, and return a session for
 * the chip it reports. The port must be closed when this is called; esptool
 * opens it.
 */
export async function connectEsp32(
  port: SerialPortLike,
  reset: ResetMode,
  log: (line: string) => void,
  options: ConnectOptions = {},
): Promise<Esp32Session> {
  const esp = await import('esptool-js');
  const transport = new esp.Transport(port as unknown as SerialPort);
  const say = (line: string) => {
    const text = meaningful(line);
    if (text) log(text);
  };
  const loader = new esp.ESPLoader({
    transport,
    baudrate: FLASH_BAUD,
    terminal: { clean: () => undefined, write: say, writeLine: say },
  });

  try {
    await loader.main(BEFORE_RESET[reset]);
  } catch (error) {
    await transport.disconnect().catch(() => undefined);
    const detail = error instanceof Error ? error.message : String(error);
    throw new Esp32UploadError('sync', syncFailureMessage(reset, `The board did not answer: ${detail}`));
  }

  let closed = false;
  return {
    chipName: loader.chip.CHIP_NAME,
    async writeFlash(parts: Esp32FlashPart[], onProgress?: (part: number, written: number, total: number) => void) {
      // Only the regions in `parts` are erased and written. 'keep' leaves the
      // flash mode, frequency and size the image was built with untouched.
      await loader.writeFlash({
        fileArray: parts.map((part) => ({ data: part.data, address: part.address })),
        flashMode: 'keep',
        flashFreq: 'keep',
        flashSize: 'keep',
        // The caller's choice, not a hardcoded false: the dialog's "Erase
        // flash on upload" box was computed and passed all the way down, then
        // dropped here, so ticking it changed nothing on the board.
        eraseAll: options.eraseAll === true,
        compress: true,
        reportProgress: (fileIndex, written, total) => onProgress?.(fileIndex, written, total),
      });
    },
    async hardReset() {
      if (reset === 'native-usb') {
        await loader.after('hard_reset', true);
        return;
      }
      // esptool-js's own hard reset only drives RTS low. After a connect RTS
      // is already low, so EN sees no falling edge and the board keeps running
      // the flasher stub. Release GPIO0 (DTR low), then pulse RTS high and low:
      // the falling edge restarts the chip into the new program.
      await transport.setDTR(false);
      await transport.setRTS(true);
      await new Promise((resolve) => setTimeout(resolve, 100));
      await transport.setRTS(false);
    },
    async close() {
      if (closed) return;
      closed = true;
      await transport.disconnect();
    },
  };
}