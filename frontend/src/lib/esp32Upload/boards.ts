/**
 * The ESP32 family boards the browser can flash over Web Serial, with the
 * chip facts the flasher checks against. Chip ids and bootloader offsets are
 * Espressif's (esptool): ESP32 bootloader at 0x1000, ESP32-S3 and ESP32-C3 at 0x0.
 */

export type Esp32BoardKind =
  | 'esp32'
  | 'esp32-devkit-c-v4'
  | 'esp32-cam'
  | 'wemos-lolin32-lite'
  | 'esp32-s3'
  | 'xiao-esp32-s3'
  | 'arduino-nano-esp32'
  | 'esp32-c3'
  | 'xiao-esp32-c3'
  | 'aitewinrobot-esp32c3-supermini';

export type Esp32Chip = 'ESP32' | 'ESP32-S3' | 'ESP32-C3';

/**
 * How the board is put into its download mode before the flasher talks to it.
 *  - auto: the board's DTR/RTS auto-reset circuit does it (classic DevKits).
 *  - native-usb: a USB-Serial-JTAG port resets the chip itself.
 *  - manual: nothing is sent; the user holds BOOT and taps RESET first.
 */
export type ResetMode = 'auto' | 'native-usb' | 'manual';

export const RESET_MODES: readonly ResetMode[] = ['auto', 'native-usb', 'manual'];

export const RESET_LABELS: Record<ResetMode, string> = {
  auto: 'Automatic (DTR/RTS)',
  'native-usb': 'Native USB',
  manual: 'Manual (hold BOOT, tap RESET)',
};

export interface Esp32ChipSpec {
  readonly chip: Esp32Chip;
  /** Chip id in the image header (uint16 at byte 12). */
  readonly imageChipId: number;
  /** Flash offset the second-stage bootloader is written to on this chip. */
  readonly bootloaderOffset: number;
  /**
   * Flash a typical board of this family carries, which the image header must
   * agree with. The RISC-V parts and the S3 size their heap and MMU from the
   * header's flash-size field, so a build made for another variant boots with
   * the wrong amount of usable RAM.
   */
  readonly flashBytes: number;
}

const MB = 1024 * 1024;

export const ESP32_CHIPS: Record<Esp32Chip, Esp32ChipSpec> = {
  ESP32: { chip: 'ESP32', imageChipId: 0, bootloaderOffset: 0x1000, flashBytes: 4 * MB },
  'ESP32-S3': { chip: 'ESP32-S3', imageChipId: 9, bootloaderOffset: 0x0, flashBytes: 8 * MB },
  'ESP32-C3': { chip: 'ESP32-C3', imageChipId: 5, bootloaderOffset: 0x0, flashBytes: 4 * MB },
};

export interface Esp32BoardSpec {
  readonly label: string;
  readonly chip: Esp32Chip;
  readonly defaultReset: ResetMode;
  /** Shown under the board select. */
  readonly hint: string;
}

const AUTO_HINT = 'Uses the board\'s USB-serial chip and its auto-reset. If the upload cannot reach the board, switch Reset to Manual.';
const NATIVE_HINT = 'Native USB: the chip resets itself through its USB port. If it does not answer, hold BOOT, tap RESET, release BOOT, then upload.';

export const ESP32_BOARDS: Record<Esp32BoardKind, Esp32BoardSpec> = {
  'esp32': { label: 'ESP32 DevKit V1', chip: 'ESP32', defaultReset: 'auto', hint: AUTO_HINT },
  'esp32-devkit-c-v4': { label: 'ESP32 DevKit C V4', chip: 'ESP32', defaultReset: 'auto', hint: AUTO_HINT },
  'esp32-cam': {
    label: 'ESP32-CAM', chip: 'ESP32', defaultReset: 'manual',
    hint: 'The ESP32-CAM has no USB port: use a USB-serial adapter on 5V, GND, U0R and U0T. Most boards have no auto-reset, so connect GPIO0 to GND, press RESET, then upload.',
  },
  'wemos-lolin32-lite': { label: 'Wemos LOLIN32 Lite', chip: 'ESP32', defaultReset: 'auto', hint: AUTO_HINT },
  'esp32-s3': {
    label: 'ESP32-S3 DevKit', chip: 'ESP32-S3', defaultReset: 'auto',
    hint: 'Uses the board\'s USB-serial chip and its auto-reset. If the board only has a native USB port, switch Reset to Native USB.',
  },
  'xiao-esp32-s3': { label: 'XIAO ESP32-S3', chip: 'ESP32-S3', defaultReset: 'native-usb', hint: NATIVE_HINT },
  'arduino-nano-esp32': { label: 'Arduino Nano ESP32', chip: 'ESP32-S3', defaultReset: 'native-usb', hint: NATIVE_HINT },
  'esp32-c3': {
    label: 'ESP32-C3 DevKit', chip: 'ESP32-C3', defaultReset: 'auto',
    hint: 'Uses the board\'s USB-serial chip and its auto-reset. If the board only has a native USB port, switch Reset to Native USB.',
  },
  'xiao-esp32-c3': { label: 'XIAO ESP32-C3', chip: 'ESP32-C3', defaultReset: 'native-usb', hint: NATIVE_HINT },
  'aitewinrobot-esp32c3-supermini': { label: 'ESP32-C3 SuperMini', chip: 'ESP32-C3', defaultReset: 'native-usb', hint: NATIVE_HINT },
};

export const ESP32_BOARD_KINDS = Object.keys(ESP32_BOARDS) as Esp32BoardKind[];

export function isEsp32BoardKind(value: string): value is Esp32BoardKind {
  return Object.prototype.hasOwnProperty.call(ESP32_BOARDS, value);
}

/** What to try when the board did not answer the flasher. */
export function syncHint(reset: ResetMode): string {
  if (reset === 'native-usb') return 'Hold BOOT, tap RESET, release BOOT, then try again. Use the board\'s USB port, not a separate UART port.';
  return 'Hold BOOT, tap RESET, release BOOT, then try again. Check the cable carries data, not only power.';
}
