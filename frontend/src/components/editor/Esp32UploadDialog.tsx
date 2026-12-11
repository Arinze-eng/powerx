import { useEffect, useRef, useState } from 'react';
import { useDialogFocus } from '../../hooks/useDialogFocus';
import { useSimulatorStore } from '../../store/useSimulatorStore';
import type { BoardInstance } from '../../types/board';
import { compileBoardForFlash } from '../../utils/boardCompile';
import { getSerial, type SerialPortLike } from '../../lib/avrUpload/webSerialLink';
import {
  ESP32_BOARDS, ESP32_BOARD_KINDS, RESET_LABELS, RESET_MODES, isEsp32BoardKind,
  type Esp32BoardKind, type ResetMode,
} from '../../lib/esp32Upload/boards';
import { Esp32UploadError } from '../../lib/esp32Upload/errors';
import { MAX_ESP32_IMAGE_BYTES, prepareEsp32Image } from '../../lib/esp32Upload/image';
import { confirmText, displayName } from '../../lib/esp32Upload/uploadPrompt';
import { describeEsp32Port, esp32PortMismatch, identifyEsp32Port } from '../../lib/esp32Upload/usbPortIdentity';
import { usbIdsOf } from '../../lib/avrUpload/usbPortIdentity';
import { knownPorts, releasePort } from '../../lib/avrUpload/grantedPort';
import { uploadEsp32 } from '../../lib/esp32Upload/uploadEsp32';
import { connectEsp32 } from '../../lib/esp32Upload/esptoolSession';
import './Esp32UploadDialog.css';

function hex(value: number): string {
  return `0x${value.toString(16).toUpperCase()}`;
}

type Source = 'canvas' | 'file';

interface LocalImage { name: string; bytes: Uint8Array }

/** The compile returns the merged flash image base64-encoded. */
function decodeCompiledImage(program: string): Uint8Array {
  if (program.startsWith(':')) {
    throw new Esp32UploadError('input', 'The compile returned Intel HEX, not an ESP32 flash image. Nothing was written.');
  }
  let binary: string;
  try {
    binary = atob(program.trim());
  } catch {
    throw new Esp32UploadError('input', 'The compile output is not a flash image. Nothing was written.');
  }
  if (binary.length > MAX_ESP32_IMAGE_BYTES) {
    throw new Esp32UploadError('input', 'The compiled image is larger than any ESP32 flash. Nothing was written.');
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function Esp32UploadDialog({ onClose }: { onClose: () => void }) {
  const panel = useRef<HTMLDivElement>(null);
  const fileRead = useRef(0);
  const busyRef = useRef(false);
  const [board, setBoard] = useState<Esp32BoardKind | ''>('');
  const [reset, setReset] = useState<ResetMode>('auto');
  const [source, setSource] = useState<Source>('canvas');
  const [localImage, setLocalImage] = useState<LocalImage | null>(null);
  const [busy, setBusy] = useState(false);
  // Erase the whole flash chip before writing: the board's saved WiFi
  // credentials, files and preferences go too. Off by default; only a real
  // Web Serial flasher can do it.
  const [eraseAll, setEraseAll] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const canvasBoards = useSimulatorStore((s) => s.boards);
  const canvasMatches = board ? canvasBoards.filter((b) => b.boardKind === board) : [];
  const serialAvailable = getSerial() !== null;
  useDialogFocus(panel);
  useEffect(() => () => { fileRead.current++; }, []);
  useEffect(() => {
    if (busy) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  const changeBoard = (value: string) => {
    fileRead.current++;
    const next = isEsp32BoardKind(value) ? value : '';
    setBoard(next);
    setReset(next ? ESP32_BOARDS[next].defaultReset : 'auto');
    setLocalImage(null); setStatus(''); setError('');
  };

  const chooseFile = (file: File | undefined) => {
    const read = ++fileRead.current;
    setLocalImage(null); setError(''); setStatus('');
    if (!file || !board) return;
    if (!/\.bin$/i.test(file.name)) { setError('Choose an ESP32 flash image (.bin).'); return; }
    if (!file.size || file.size > MAX_ESP32_IMAGE_BYTES) {
      setError(`The .bin file must be non-empty and no larger than ${MAX_ESP32_IMAGE_BYTES} bytes.`);
      return;
    }
    const chip = ESP32_BOARDS[board].chip;
    void file.arrayBuffer().then((buffer) => {
      if (read !== fileRead.current) return;
      const bytes = new Uint8Array(buffer);
      // Refuse a wrong or broken image here, before the board is chosen for upload.
      prepareEsp32Image(bytes, chip);
      setLocalImage({ name: file.name, bytes });
    }).catch((err) => {
      if (read !== fileRead.current) return;
      setError(displayName(err instanceof Error ? err.message : String(err)));
    });
  };

  const upload = async () => {
    if (!board || busyRef.current) return;
    const spec = ESP32_BOARDS[board];
    // Everything that can be checked without the user's gesture is checked
    // before the first await; requestPort() must stay the first await.
    let target: BoardInstance | undefined;
    if (source === 'canvas') {
      const matches = useSimulatorStore.getState().boards.filter((b) => b.boardKind === board);
      if (matches.length === 0) { setError(`No ${spec.label} on the canvas. Add one, or choose a .bin file.`); return; }
      target = matches[0];
      if (target.languageMode === 'micropython') {
        setError(`${displayName(target.name || spec.label)} runs MicroPython. Switch it to Arduino or ESP-IDF mode to upload compiled code.`);
        return;
      }
    } else if (!localImage) {
      setError('Choose a .bin file first.');
      return;
    }
    const serial = getSerial();
    if (!serial) {
      setError('This browser has no Web Serial support. Use desktop Chrome or Edge.');
      return;
    }
    const sourceName = target ? `${target.name || spec.label} on the canvas` : localImage!.name;
    const selectedReset = reset;

    busyRef.current = true;
    setBusy(true); setError(''); setStatus('Looking for a board already connected to this page…');
    try {
      // Reuse a port this page may already open (an ESP32 plugged in before the
      // tab opened, or flashed once here) instead of showing the picker on
      // every upload. A port whose ids name a different board is skipped; the
      // flasher's chip check still guards the write.
      let chosen: SerialPortLike | null = null;
      const granted = await knownPorts(serial, identifyEsp32Port);
      const matches = granted.filter((entry) => esp32PortMismatch(board, selectedReset, entry.identity) === null);
      if (matches.length > 0) {
        chosen = matches[0].port;
        setStatus(`Found the board already connected: ${describeEsp32Port(matches[0].identity)}.`);
      } else {
        setStatus('Choose the serial port for the board…');
        // A hint only: the chip check decides.
        chosen = await serial.requestPort();
      }
      const port = identifyEsp32Port(usbIdsOf(chosen));
      setStatus(describeEsp32Port(port));
      let image: Uint8Array;
      if (target) {
        setStatus(`Compiling ${target.name || spec.label}…`);
        const outcome = await compileBoardForFlash(target, (line) => setStatus(displayName(line)), { record: false, forHardware: true });
        if (!outcome.ok) {
          setError(outcome.error);
          setStatus('Compile failed; nothing was written.');
          return;
        }
        image = decodeCompiledImage(outcome.program);
      } else {
        image = localImage!.bytes;
      }
      // Picked BEFORE the compile: an ESP32 in download mode leaves the
      // bootloader after ~1 s, so the reset has to follow the port choice as
      // closely as possible. Compiling in between would make the board miss
      // the window and the flasher fail to sync.
      await releasePort(serial, chosen);
      const result = await uploadEsp32(board, image, {
        connect: (mode, log, eraseAll) => connectEsp32(chosen, mode, log, { eraseAll }),
        confirm: async (info) => window.confirm(confirmText(info, sourceName, board, port)),
        eraseAll,
        onStatus: (message) => setStatus(displayName(message)),
      }, selectedReset);
      const relocated = result.bootloaderRelocatedFrom !== null
        ? ` The bootloader was found at ${hex(result.bootloaderRelocatedFrom)} and written to 0x0 for this chip.`
        : '';
      if (result.resetError) {
        setError(`The write finished, but the board did not restart by itself: ${displayName(result.resetError)}`);
        setStatus(`Wrote ${result.parts} region(s), ${result.bytes} bytes, to ${spec.label}.${relocated} Press RESET on the board to start the program.`);
      } else {
        setStatus(`Wrote ${result.parts} region(s), ${result.bytes} bytes, to ${spec.label} and restarted it.${relocated} This confirms the flasher finished writing, not that the program works.`);
      }
    } catch (e) {
      if (e instanceof Esp32UploadError) {
        if (e.kind === 'cancelled') { setStatus('Upload cancelled; nothing was written.'); return; }
        setError(displayName(e.message));
        setStatus(e.written
          ? 'The write did not finish. The board may be running a partial or broken program; retry the upload.'
          : 'No flash was written.');
      } else if (e instanceof DOMException && e.name === 'NotFoundError') {
        setStatus('No port selected; nothing was changed.');
      } else {
        setError(displayName(e instanceof Error ? e.message : String(e)));
        setStatus('Upload failed. Check the board and cable, then retry.');
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const canUpload = !!board && !busy && serialAvailable && (source === 'canvas' ? canvasMatches.length > 0 : !!localImage);

  return <div className="esp32-upload-overlay" role="dialog" aria-modal="true" aria-labelledby="esp32-upload-title">
    <div className="esp32-upload-panel" ref={panel} tabIndex={-1}>
      <header className="esp32-upload-header"><div><span className="esp32-upload-eyebrow">WEB SERIAL · ESP32 BOOTLOADER</span><h2 id="esp32-upload-title">Upload to ESP32</h2><p>Flash an ESP32, ESP32-S3 or ESP32-C3 board over USB from this browser.</p></div><button type="button" aria-label="Close" disabled={busy} onClick={onClose}>×</button></header>

      <section className="esp32-upload-section"><h3><span>1</span> Select your board</h3>
        <label className="esp32-upload-label" htmlFor="esp32-upload-board">Board model (chosen by you)</label>
        <select id="esp32-upload-board" value={board} disabled={busy} onChange={(e) => changeBoard(e.target.value)}>
          <option value="">Select a board…</option>
          {ESP32_BOARD_KINDS.map((kind) => <option key={kind} value={kind}>{ESP32_BOARDS[kind].label}</option>)}
        </select>
        {board && <p className="esp32-upload-note">Chip: {ESP32_BOARDS[board].chip}. {ESP32_BOARDS[board].hint}</p>}
        <label className="esp32-upload-label" htmlFor="esp32-upload-reset">Reset into download mode</label>
        <select id="esp32-upload-reset" value={reset} disabled={busy || !board} onChange={(e) => setReset(e.target.value as ResetMode)}>
          {RESET_MODES.map((mode) => <option key={mode} value={mode}>{RESET_LABELS[mode]}</option>)}
        </select>
        <label className="esp32-upload-radio">
          <input
            type="checkbox"
            checked={eraseAll}
            disabled={busy || !board}
            onChange={(e) => setEraseAll(e.target.checked)}
          /> Erase the whole flash first (wipes saved WiFi credentials, files and preferences)
        </label>
        <p className="esp32-upload-warning">The chip is checked before anything is written, but a wrong board choice still costs a retry.</p>
      </section>

      <section className="esp32-upload-section"><h3><span>2</span> Choose what to upload</h3>
        <fieldset className="esp32-upload-sources" disabled={busy}>
          <legend className="esp32-upload-label">Source</legend>
          <label className="esp32-upload-radio"><input type="radio" name="esp32-upload-source" value="canvas" checked={source === 'canvas'} onChange={() => { setSource('canvas'); setError(''); }} /> The sketch on the canvas (compiled now)</label>
          <label className="esp32-upload-radio"><input type="radio" name="esp32-upload-source" value="file" checked={source === 'file'} onChange={() => { setSource('file'); setError(''); }} /> A local merged flash image (.bin)</label>
        </fieldset>
        {source === 'canvas' && board && <p className="esp32-upload-note">{canvasMatches.length === 0
          ? `No ${ESP32_BOARDS[board].label} on the canvas yet.`
          : `Uses ${displayName(canvasMatches[0].name || ESP32_BOARDS[board].label)}${canvasMatches.length > 1 ? ` (first of ${canvasMatches.length} matching boards)` : ''}. Its sketch is compiled for this board, then uploaded.`}</p>}
        {source === 'file' && <>
          <label className="esp32-upload-label" htmlFor="local-esp32-bin">Choose a local .bin file</label>
          <input key={board} id="local-esp32-bin" type="file" accept=".bin" disabled={busy || !board} onChange={(e) => chooseFile(e.target.files?.[0])} />
          {localImage && <p className="esp32-upload-note">Selected {displayName(localImage.name)}: {localImage.bytes.length} bytes, a valid {ESP32_BOARDS[board || 'esp32'].chip} image.</p>}
        </>}
        <p className="esp32-upload-warning">The board's existing program is replaced. Only the bootloader, partition table and application are written; filesystem images (SPIFFS, LittleFS) are not. Only upload code you trust.</p>
      </section>

      {!serialAvailable && <p className="esp32-upload-warning">This browser has no Web Serial support. Use desktop Chrome or Edge.</p>}
      <footer className="esp32-upload-footer">{(status || error) && <div className="esp32-upload-status" role="status" aria-live="polite"><strong>{status}</strong>{error && <p role="alert" className="esp32-upload-error">{error}</p>}</div>}<span>{!serialAvailable ? 'Web Serial unavailable. Use desktop Chrome or Edge.' : busy ? 'Working…' : 'Choose the port, review, then upload'}</span><button type="button" className="esp32-upload-primary" disabled={!canUpload} onClick={() => void upload()}>Choose port &amp; upload</button></footer>
    </div>
  </div>;
}
