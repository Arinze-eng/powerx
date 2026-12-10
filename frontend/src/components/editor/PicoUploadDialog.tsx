import { useEffect, useRef, useState } from 'react';
import { MAX_PICO_UF2_BYTES, validatePicoUf2, type PicoUf2Board, type PicoUf2Validation } from '../../services/validatePicoUf2';
import { canSaveToDrive, pickBootselDrive, writeUf2BytesToDrive, base64ToBytes, NotBootselDriveError, Uf2DestinationExistsError } from '../../utils/uf2Download';
import { compileBoardForFlash, currentSourceFingerprint } from '../../utils/boardCompile';
import { useSimulatorStore } from '../../store/useSimulatorStore';
import type { BoardInstance } from '../../types/board';
import { useDialogFocus } from '../../hooks/useDialogFocus';
import './PicoUploadDialog.css';

type ValidPicoUf2 = Extract<PicoUf2Validation, { ok: true }>;
type Source = 'canvas' | 'file';
/** A canvas build remembers which board and which sources it was built from. */
interface LocalUf2 { image: ValidPicoUf2; board: PicoUf2Board; name: string; canvas?: { boardId: string; fingerprint: string } }

const BOARD_LABEL: Record<PicoUf2Board, string> = { 'raspberry-pi-pico': 'Raspberry Pi Pico', 'pi-pico-w': 'Raspberry Pi Pico W' };

// Report actual affected pages and erase sectors, including gaps between them.
function uf2Ranges(image: ValidPicoUf2) {
  const view = new DataView(image.bytes.buffer, image.bytes.byteOffset, image.bytes.byteLength);
  const pages = new Set<number>();
  for (let offset = 0; offset < image.bytes.byteLength; offset += 512) pages.add(view.getUint32(offset + 12, true));
  const ranges = (addresses: number[], size: number) => {
    const sorted = [...new Set(addresses)].sort((a, b) => a - b);
    const merged: Array<[number, number]> = [];
    for (const address of sorted) {
      const last = merged[merged.length - 1];
      if (last && last[1] === address) last[1] += size;
      else merged.push([address, address + size]);
    }
    return merged.map(([start, end]) => `0x${start.toString(16).padStart(8, '0')}–0x${(end - 1).toString(16).padStart(8, '0')}`).join(', ');
  };
  return { blocks: ranges([...pages], 256), sectors: ranges([...pages].map((address) => Math.floor(address / 4096) * 4096), 4096) };
}

/** Keep the native confirmation readable for sparse images. All ranges are
 * displayed in the dialog; the confirmation explicitly notes truncation. */
function summarizeRanges(text: string): string {
  const parts = text.split(', ');
  return parts.length <= 4 ? text : `${parts.slice(0, 4).join(', ')}; ${parts.length - 4} more ranges shown in the dialog`;
}

function displayName(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, '?').slice(0, 120);
}

/** A random new name lowers accidental collision risk; it is not atomic. */
function newUf2FileName(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `minis-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}.uf2`;
}

/** Why a canvas build may no longer be written, or null when it still matches
 * the sketch it was compiled from. Checked before the drive picker and again
 * after it: the picker is async and the user can keep editing meanwhile. */
function canvasBuildStale(image: LocalUf2): string | null {
  if (!image.canvas) return null;
  const live = useSimulatorStore.getState().boards.find((b) => b.id === image.canvas!.boardId);
  if (!live) return 'The board is no longer on the canvas. Compile it again.';
  if (live.boardKind !== image.board) return 'The board on the canvas changed. Compile it again.';
  if (live.languageMode === 'micropython') return `${displayName(live.name || BOARD_LABEL[image.board])} runs MicroPython. Switch it to Arduino mode to compile firmware.`;
  if (currentSourceFingerprint(live) !== image.canvas.fingerprint) return 'The sketch changed since it was compiled. Compile it again.';
  return null;
}

export function PicoUploadDialog({ onClose }: { onClose: () => void }) {
  const panel = useRef<HTMLDivElement>(null);
  const fileRead = useRef(0);
  const writingRef = useRef(false);
  const [board, setBoard] = useState<PicoUf2Board | ''>('');
  const [source, setSource] = useState<Source>('canvas');
  const [localUf2, setLocalUf2] = useState<LocalUf2 | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const canvasBoards = useSimulatorStore((s) => s.boards);
  const canvasMatches = board ? canvasBoards.filter((b) => b.boardKind === board) : [];
  useDialogFocus(panel);
  useEffect(() => () => { fileRead.current++; }, []);
  useEffect(() => {
    if (busy) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  const changeBoard = (value: PicoUf2Board | '') => {
    fileRead.current++;
    setLocalUf2(null); setStatus(''); setError('');
    setBoard(value);
  };

  const changeSource = (value: Source) => {
    fileRead.current++;
    setSource(value); setLocalUf2(null); setStatus(''); setError('');
  };

  /** Compile the sketch of the first matching canvas board to a UF2, as the
   * hardware build (Serial on UART0, not the simulator's redirect). Nothing is
   * recorded on the board and nothing is written to a drive here. */
  const compileFromCanvas = async () => {
    if (!board || busy || writingRef.current) return;
    const label = BOARD_LABEL[board];
    const matches = useSimulatorStore.getState().boards.filter((b) => b.boardKind === board);
    if (matches.length === 0) { setError(`No ${label} on the canvas. Add one, or choose a local .uf2 file.`); return; }
    const target: BoardInstance = matches[0];
    if (target.languageMode === 'micropython') {
      setError(`${displayName(target.name || label)} runs MicroPython. Switch it to Arduino mode to compile firmware.`);
      return;
    }
    const sourceHash = currentSourceFingerprint(target);
    const boardId = target.id;
    const sourceName = `${displayName(target.name || label)} on the canvas`;
    writingRef.current = true;
    fileRead.current++;
    setBusy(true); setLocalUf2(null); setError(''); setStatus(`Compiling ${sourceName}…`);
    try {
      const outcome = await compileBoardForFlash(target, (line) => setStatus(displayName(line)), { record: false, forHardware: true });
      if (!outcome.ok) { setError(outcome.error); setStatus('Compile failed; no firmware was written.'); return; }
      if (!outcome.uf2) { setError('The build produced no .uf2 file. Compile again; if it persists, the Pico core did not produce a UF2.'); setStatus('Compile finished without a UF2; no firmware was written.'); return; }
      const image = validatePicoUf2(base64ToBytes(outcome.uf2), board);
      if (!image.ok) { setError(image.error); setStatus('The compiled UF2 failed validation; no firmware was written.'); return; }
      setLocalUf2({ image, board, name: sourceName, canvas: { boardId, fingerprint: sourceHash } });
      setStatus('Compiled from the canvas. Choose the BOOTSEL folder to review the write.');
    } catch (e) {
      setError(displayName(e instanceof Error ? e.message : String(e)));
      setStatus('Compile failed; no firmware was written.');
    } finally { writingRef.current = false; setBusy(false); }
  };

  const writeLocalUf2 = async () => {
    if (!board || !localUf2 || localUf2.board !== board || writingRef.current) return;
    const snapshot = localUf2;
    const checked = validatePicoUf2(snapshot.image.bytes, board);
    if (!checked.ok) { setError(checked.error); setLocalUf2(null); return; }
    const stale = canvasBuildStale(snapshot);
    if (stale) { setError(stale); setLocalUf2(null); return; }
    let outputName: string;
    try { outputName = newUf2FileName(); }
    catch { setError('Secure filename generation is unavailable in this browser.'); return; }
    writingRef.current = true;
    setBusy(true); setError(''); setStatus('Choose a fresh Pico BOOTSEL drive.');
    let writing = false;
    try {
      // No asynchronous operation precedes the user-gesture-gated picker.
      const dir = await pickBootselDrive();
      const finalImage = validatePicoUf2(checked.bytes, board);
      if (!finalImage.ok) throw new Error(finalImage.error);
      const afterPick = canvasBuildStale(snapshot);
      if (afterPick) throw new Error(afterPick);
      const ranges = uf2Ranges(finalImage);
      const boardLabel = BOARD_LABEL[board];
      const confirmed = window.confirm(`Confirm precompiled UF2 write\n\nEntire affected sectors will be erased, including data outside the UF2 pages. An interrupted write may leave the board unusable. Untrusted code can be dangerous. Use a fresh BOOTSEL session and do not use other writers. The browser cannot authenticate the selected folder or guarantee an exclusive new file. Model, firmware authenticity and bootability are not verified.\n\nSource file: ${displayName(snapshot.name)}\nBoard selected by you: ${boardLabel}\nSelected folder name (full path hidden by browser): ${displayName(dir.name)}\nNew output name: ${outputName}\n${finalImage.blockCount} UF2 blocks; page ranges: ${summarizeRanges(ranges.blocks)}\nAffected 4 KiB erase sector ranges: ${summarizeRanges(ranges.sectors)}\n\nContinue?`);
      if (!confirmed) { setStatus('Write cancelled; no firmware was written.'); return; }
      // The confirmation is modal, but a canvas build must still match the sketch at the moment of the write.
      const beforeWrite = canvasBuildStale(snapshot);
      if (beforeWrite) throw new Error(beforeWrite);
      writing = true;
      const result = await writeUf2BytesToDrive(dir, finalImage.bytes, outputName);
      setStatus(`Firmware file sent to ${displayName(result.drive)}. This does not prove the board booted or the firmware is correct; verify manually on the board.`);
    } catch (e) {
      if (!writing && e instanceof DOMException && e.name === 'AbortError') setStatus('No drive selected; no firmware was written.');
      else {
        setError(displayName(e instanceof Error ? e.message : String(e)));
        const noWrite = !writing || e instanceof Uf2DestinationExistsError || e instanceof NotBootselDriveError;
        setStatus(noWrite ? 'Drive selection or validation failed; no firmware was written.' : 'Write or close could not be confirmed and may still be in progress. The board may have been partially written or rebooted; disconnect and verify manually, then use a fresh BOOTSEL session before retrying.');
      }
    } finally { writingRef.current = false; setBusy(false); }
  };

  const canvasReady = source === 'canvas' && !!localUf2?.canvas;
  const canvasMicroPython = canvasMatches.length > 0 && canvasMatches[0].languageMode === 'micropython';
  const canCompile = !!board && source === 'canvas' && canvasMatches.length > 0 && !canvasMicroPython && !busy;

  return <div className="pico-upload-overlay" role="dialog" aria-modal="true" aria-labelledby="pico-upload-title">
    <div className="pico-upload-panel" ref={panel} tabIndex={-1}>
      <header className="pico-upload-header"><div><span className="pico-upload-eyebrow">RP2040 · BOOTSEL DRIVE</span><h2 id="pico-upload-title">Upload Pico UF2</h2><p>Write a UF2 to the Pico's BOOTSEL drive: the sketch on the canvas, compiled now, or a local precompiled file.</p></div><button type="button" aria-label="Close" disabled={busy} onClick={onClose}>×</button></header>
      <section className="pico-upload-section"><h3><span>1</span> Select your board</h3>
        <label className="pico-upload-label" htmlFor="pico-upload-board">Board model (chosen by you)</label>
        <select id="pico-upload-board" value={board} disabled={busy} onChange={(e) => changeBoard(e.target.value as PicoUf2Board | '')}>
          <option value="">Select a board…</option><option value="raspberry-pi-pico">Raspberry Pi Pico</option><option value="pi-pico-w">Raspberry Pi Pico W</option>
        </select>
        <p className="pico-upload-warning">Only the original Raspberry Pi Pico and Pico W are supported. Neither the folder nor the UF2 identifies Pico versus Pico W. Validation cannot authenticate code, establish model compatibility, or prove it will boot.</p>
      </section>
      <section className="pico-upload-section"><h3><span>2</span> Choose what to upload</h3>
        <fieldset className="pico-upload-sources" disabled={busy}>
          <legend className="pico-upload-label">Source</legend>
          <label className="pico-upload-radio"><input type="radio" name="pico-upload-source" value="canvas" checked={source === 'canvas'} onChange={() => changeSource('canvas')} /> The sketch on the canvas (compiled now)</label>
          <label className="pico-upload-radio"><input type="radio" name="pico-upload-source" value="file" checked={source === 'file'} onChange={() => changeSource('file')} /> A local precompiled .uf2 file</label>
        </fieldset>
        {source === 'canvas' && (
          <>
            {board && <p className="pico-upload-note">{canvasMatches.length === 0
              ? `No ${BOARD_LABEL[board]} on the canvas yet.`
              : canvasMicroPython
                ? `${displayName(canvasMatches[0].name || BOARD_LABEL[board])} runs MicroPython. Switch it to Arduino mode to compile firmware.`
              : `Uses ${displayName(canvasMatches[0].name || BOARD_LABEL[board])}${canvasMatches.length > 1 ? ` (first of ${canvasMatches.length} matching boards)` : ''}. Its sketch is compiled for this board as hardware firmware; nothing is recorded on the simulator.`}</p>}
            <button type="button" className="pico-upload-secondary" disabled={!canCompile} onClick={() => void compileFromCanvas()}>Compile sketch from canvas</button>
          </>
        )}
        {source === 'file' && <>
          <label className="pico-upload-label" htmlFor="local-pico-uf2">Choose local precompiled .uf2 file</label>
          <input key={board} id="local-pico-uf2" type="file" accept=".uf2" disabled={busy || !board} onChange={(e) => {
            const f = e.target.files?.[0]; const read = ++fileRead.current;
            setLocalUf2(null); setError(''); setStatus('');
            if (!f || !board) return;
            if (!/\.uf2$/i.test(f.name)) { setError('Choose a precompiled .uf2 file.'); return; }
            if (!f.size || f.size > MAX_PICO_UF2_BYTES) { setError(`UF2 file must be non-empty and no larger than ${MAX_PICO_UF2_BYTES} bytes.`); return; }
            void f.arrayBuffer().then((buffer) => {
              if (read !== fileRead.current) return;
              if (buffer.byteLength !== f.size || buffer.byteLength > MAX_PICO_UF2_BYTES) { setError('UF2 file size changed or exceeds the limit.'); return; }
              const image = validatePicoUf2(new Uint8Array(buffer), board);
              if (!image.ok) { setError(image.error); return; }
              setLocalUf2({ image, board, name: f.name });
            }).catch((err) => { if (read === fileRead.current) setError(displayName(String(err))); });
          }} />
        </>}
        {localUf2 && <p className="pico-upload-note">{localUf2.canvas ? 'Compiled' : 'Selected'} {displayName(localUf2.name)}: {localUf2.image.blockCount} UF2 blocks. Flash page ranges: {uf2Ranges(localUf2.image).blocks}. Affected 4 KiB erase sector ranges: {uf2Ranges(localUf2.image).sectors}.</p>}
        <p className="pico-upload-warning">Entire affected 4 KiB sectors are erased, including data outside the file’s pages: back up data first. An interrupted write may leave the board unusable until reflashed. Untrusted code may be dangerous. For each attempt, start a fresh BOOTSEL session: hold BOOTSEL while connecting the Pico by USB, then choose the drive yourself; a folder is not proof of a genuine board.</p>
      </section>
      <footer className="pico-upload-footer">{(status || error) && <div className="pico-upload-status" role="status" aria-live="polite"><strong>{status}</strong>{error && <p role="alert" className="pico-upload-error">{error}</p>}</div>}<span>{localUf2 ? (canvasReady ? 'UF2 compiled from the canvas and validated' : 'Precompiled UF2 validated with limitations') : 'Select a supported board and source'}</span><button type="button" className="pico-upload-primary" disabled={!localUf2 || !board || !canSaveToDrive() || busy} onClick={() => void writeLocalUf2()}>Choose BOOTSEL folder &amp; review write</button>{!canSaveToDrive() && <p className="pico-upload-warning">Direct folder writing is unavailable in this browser.</p>}</footer>
    </div>
  </div>;
}
