import { useEffect, useRef, useState } from 'react';
import { MAX_PICO_UF2_BYTES, validatePicoUf2, type PicoUf2Board, type PicoUf2Validation } from '../../services/validatePicoUf2';
import { canSaveToDrive, pickBootselDrive, writeUf2BytesToDrive, NotBootselDriveError, Uf2DestinationExistsError } from '../../utils/uf2Download';
import { useDialogFocus } from '../../hooks/useDialogFocus';
import './PicoUploadDialog.css';

type ValidPicoUf2 = Extract<PicoUf2Validation, { ok: true }>;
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

export function PicoUploadDialog({ onClose }: { onClose: () => void }) {
  const panel = useRef<HTMLDivElement>(null);
  const fileRead = useRef(0);
  const writingRef = useRef(false);
  const [board, setBoard] = useState<PicoUf2Board | ''>('');
  const [localUf2, setLocalUf2] = useState<{ image: ValidPicoUf2; board: PicoUf2Board; name: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  useDialogFocus(panel);
  useEffect(() => () => { fileRead.current++; }, []);
  useEffect(() => {
    if (busy) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  const writeLocalUf2 = async () => {
    if (!board || !localUf2 || localUf2.board !== board || writingRef.current) return;
    const checked = validatePicoUf2(localUf2.image.bytes, board);
    if (!checked.ok) { setError(checked.error); setLocalUf2(null); return; }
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
      const ranges = uf2Ranges(finalImage);
      const boardLabel = board === 'raspberry-pi-pico' ? 'Raspberry Pi Pico' : 'Raspberry Pi Pico W';
      const confirmed = window.confirm(`Confirm precompiled UF2 write\n\nEntire affected sectors will be erased, including data outside the UF2 pages. An interrupted write may leave the board unusable. Untrusted code can be dangerous. Use a fresh BOOTSEL session and do not use other writers. The browser cannot authenticate the selected folder or guarantee an exclusive new file. Model, firmware authenticity and bootability are not verified.\n\nSource file: ${displayName(localUf2.name)}\nBoard selected by you: ${boardLabel}\nSelected folder name (full path hidden by browser): ${displayName(dir.name)}\nNew output name: ${outputName}\n${finalImage.blockCount} UF2 blocks; page ranges: ${summarizeRanges(ranges.blocks)}\nAffected 4 KiB erase sector ranges: ${summarizeRanges(ranges.sectors)}\n\nContinue?`);
      if (!confirmed) { setStatus('Write cancelled; no firmware was written.'); return; }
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

  return <div className="pico-upload-overlay" role="dialog" aria-modal="true" aria-labelledby="pico-upload-title">
    <div className="pico-upload-panel" ref={panel} tabIndex={-1}>
      <header className="pico-upload-header"><div><span className="pico-upload-eyebrow">OFFLINE · PRECOMPILED UF2</span><h2 id="pico-upload-title">Upload Pico UF2</h2><p>Write a local precompiled file; no compilation or network build.</p></div><button type="button" aria-label="Close" disabled={busy} onClick={onClose}>×</button></header>
      <section className="pico-upload-section"><h3><span>1</span> Select your board</h3>
        <label className="pico-upload-label" htmlFor="pico-upload-board">Board model (chosen by you)</label>
        <select id="pico-upload-board" value={board} disabled={busy} onChange={(e) => { fileRead.current++; setLocalUf2(null); setStatus(''); setError(''); setBoard(e.target.value as PicoUf2Board | ''); }}>
          <option value="">Select a board…</option><option value="raspberry-pi-pico">Raspberry Pi Pico</option><option value="pi-pico-w">Raspberry Pi Pico W</option>
        </select>
        <p className="pico-upload-warning">Only the original Raspberry Pi Pico and Pico W are supported. Neither the folder nor the UF2 identifies Pico versus Pico W. Validation cannot authenticate code, establish model compatibility, or prove it will boot.</p>
      </section>
      <section className="pico-upload-section"><h3><span>2</span> Choose your local file</h3>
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
        {localUf2 && <p className="pico-upload-note">Selected {displayName(localUf2.name)}: {localUf2.image.blockCount} UF2 blocks. Flash page ranges: {uf2Ranges(localUf2.image).blocks}. Affected 4 KiB erase sector ranges: {uf2Ranges(localUf2.image).sectors}.</p>}
        <p className="pico-upload-warning">Entire affected 4 KiB sectors are erased, including data outside the file’s pages: back up data first. An interrupted write may leave the board unusable until reflashed. Untrusted code may be dangerous. For each attempt, start a fresh BOOTSEL session: hold BOOTSEL while connecting the Pico by USB, then choose the drive yourself; a folder is not proof of a genuine board.</p>
      </section>
      {(status || error) && <div className="pico-upload-status" role="status" aria-live="polite"><strong>{status}</strong>{error && <p role="alert" className="pico-upload-error">{error}</p>}</div>}
      <footer className="pico-upload-footer"><span>{localUf2 ? 'Precompiled UF2 validated with limitations' : 'Select a supported board and UF2 file'}</span><button type="button" className="pico-upload-primary" disabled={!localUf2 || !board || !canSaveToDrive() || busy} onClick={() => void writeLocalUf2()}>Choose BOOTSEL folder &amp; review write</button>{!canSaveToDrive() && <p className="pico-upload-warning">Direct folder writing is unavailable in this browser.</p>}</footer>
    </div>
  </div>;
}
