/**
 * Upload a merged ESP32 flash image to a board over the flasher.
 *
 * Order matters: the image is checked before anything else; the caller's
 * confirm() runs before the board is reset; the chip the board reports is
 * checked before the first write. Once a write has started, a failure is
 * reported with `written` set, because the board may hold a partial image.
 */
import { Esp32UploadError } from './errors';
import { ESP32_BOARDS, syncHint, type Esp32BoardKind, type Esp32Chip, type ResetMode } from './boards';
import { prepareEsp32Image, type Esp32FlashPart, type Esp32PartName } from './image';

/** The connected board, as the flasher sees it. */
export interface Esp32Session {
  /** The chip name the flasher read from the board, e.g. "ESP32-S3". */
  readonly chipName: string;
  writeFlash(parts: Esp32FlashPart[], onProgress?: (part: number, written: number, total: number) => void): Promise<void>;
  /** Restart the program from flash. */
  hardReset(): Promise<void>;
  /** Release the port. Safe to call after a failure. */
  close(): Promise<void>;
}

export interface Esp32UploadInfo {
  label: string;
  chip: Esp32Chip;
  reset: ResetMode;
  parts: Array<{ name: Esp32PartName; address: number; bytes: number }>;
  bytes: number;
}

export interface Esp32UploadDeps {
  /**
   * Reset the board into its download mode and connect. Throws Esp32UploadError.
   * `eraseAll` is the user's chip-erase choice, carried through so the flasher
   * can erase before writing; implementations that cannot honour it may ignore
   * the third argument.
   */
  connect(reset: ResetMode, log: (line: string) => void, eraseAll?: boolean): Promise<Esp32Session>;
  /** Final go-ahead, before any reset. False aborts with nothing touched. */
  confirm(info: Esp32UploadInfo): Promise<boolean>;
  /** Erase the whole chip first, not just the regions being written. */
  eraseAll?: boolean;
  onStatus?(message: string): void;
}

export interface Esp32UploadResult {
  chip: Esp32Chip;
  bytes: number;
  parts: number;
  bootloaderRelocatedFrom: number | null;
  /** Set when the program was written but the restart failed. */
  resetError: string | null;
}

function asUploadError(error: unknown, fallback: Esp32UploadError['kind'], written: boolean): Esp32UploadError {
  if (error instanceof Esp32UploadError) return new Esp32UploadError(error.kind, error.message, written || error.written);
  const message = error instanceof Error ? error.message : String(error);
  return new Esp32UploadError(fallback, `Upload failed: ${message}`, written);
}

export async function uploadEsp32(
  board: Esp32BoardKind,
  image: Uint8Array,
  deps: Esp32UploadDeps,
  reset: ResetMode = ESP32_BOARDS[board].defaultReset,
): Promise<Esp32UploadResult> {
  const spec = ESP32_BOARDS[board];
  const prepared = prepareEsp32Image(image, spec.chip);

  const approved = await deps.confirm({
    label: spec.label,
    chip: spec.chip,
    reset,
    parts: prepared.parts.map((part) => ({ name: part.name, address: part.address, bytes: part.data.length })),
    bytes: prepared.bytes,
  });
  if (!approved) throw new Esp32UploadError('cancelled', 'Upload cancelled; nothing was written.');

  deps.onStatus?.(`Connecting to ${spec.label}…`);
  let session: Esp32Session;
  try {
    // The erase choice has to reach the flasher at connect time: esptool
    // performs the chip erase inside the session it opens.
    session = await deps.connect(reset, (line) => deps.onStatus?.(line), deps.eraseAll === true);
  } catch (error) {
    throw asUploadError(error, 'sync', false);
  }

  let writing = false;
  try {
    if (session.chipName !== spec.chip) {
      throw new Esp32UploadError(
        'chip',
        `The board answered as ${session.chipName}, but ${spec.label} is ${spec.chip}. Nothing was written; check the board selection.`,
      );
    }
    writing = true;
    deps.onStatus?.(`Writing ${prepared.parts.length} regions to ${spec.label}…`);
    await session.writeFlash(prepared.parts, (part, written, total) => {
      const percent = total > 0 ? Math.floor((written / total) * 100) : 100;
      deps.onStatus?.(`Writing ${prepared.parts[part]?.name ?? 'flash'} (${percent}%)…`);
    });

    let resetError: string | null = null;
    try {
      await session.hardReset();
    } catch (error) {
      resetError = error instanceof Error ? error.message : String(error);
    }
    return {
      chip: spec.chip,
      bytes: prepared.bytes,
      parts: prepared.parts.length,
      bootloaderRelocatedFrom: prepared.bootloaderRelocatedFrom,
      resetError,
    };
  } catch (error) {
    throw asUploadError(error, 'protocol', writing);
  } finally {
    await session.close().catch(() => undefined);
  }
}

/** The text the dialog shows when the board never answered. */
export function syncFailureMessage(reset: ResetMode, detail: string): string {
  return `${detail} ${syncHint(reset)}`;
}
