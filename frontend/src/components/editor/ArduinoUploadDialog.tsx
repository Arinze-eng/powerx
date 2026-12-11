import { useEffect, useRef, useState } from 'react';
import { useDialogFocus } from '../../hooks/useDialogFocus';
import { useSimulatorStore } from '../../store/useSimulatorStore';
import type { BoardInstance } from '../../types/board';
import { compileBoardForFlash } from '../../utils/boardCompile';
import { AvrUploadError } from '../../lib/avrUpload/avrLink';
import { AVR_BOARDS, type AvrBoardKind } from '../../lib/avrUpload/boards';
import { parseIntelHex, pagesToWrite } from '../../lib/avrUpload/intelHex';
import { uploadAvrHex } from '../../lib/avrUpload/uploadAvr';
import { WebSerialLink, getSerial, type SerialPortLike } from '../../lib/avrUpload/webSerialLink';
import { describePort, identifyPort, usbIdsOf, avrPortMatchRank } from '../../lib/avrUpload/usbPortIdentity';
import { knownPorts, idsFrom, releasePort } from '../../lib/avrUpload/grantedPort';
import { confirmText, displayName } from '../../lib/avrUpload/uploadPrompt';
import './ArduinoUploadDialog.css';

/** Far above any Uno, Nano or Mega image (flash is 256 KiB at most). */
export const MAX_ARDUINO_HEX_BYTES = 2 * 1024 * 1024;

type Source = 'canvas' | 'file';

interface LocalHex { name: string; text: string; pages: number; bytes: number }

export function ArduinoUploadDialog({ onClose }: { onClose: () => void }) {
  const panel = useRef<HTMLDivElement>(null);
  const fileRead = useRef(0);
  const busyRef = useRef(false);
  const [board, setBoard] = useState<AvrBoardKind | ''>('');
  const [source, setSource] = useState<Source>('canvas');
  const [localHex, setLocalHex] = useState<LocalHex | null>(null);
  const [busy, setBusy] = useState(false);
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

  const changeBoard = (value: AvrBoardKind | '') => {
    fileRead.current++;
    setBoard(value); setLocalHex(null); setStatus(''); setError('');
  };

  const upload = async () => {
    if (!board || busyRef.current) return;
    const spec = AVR_BOARDS[board];
    // Everything that can be checked without the user's gesture is checked
    // before the first await; requestPort() must stay the first await.
    let target: BoardInstance | undefined;
    if (source === 'canvas') {
      const matches = useSimulatorStore.getState().boards.filter((b) => b.boardKind === board);
      if (matches.length === 0) { setError(`No ${spec.label} on the canvas. Add one, or upload a .hex file.`); return; }
      target = matches[0];
      if (target.languageMode === 'micropython') {
        setError(`${displayName(target.name || spec.label)} runs MicroPython. Switch it to Arduino mode to upload compiled code.`);
        return;
      }
    } else if (!localHex) {
      setError('Choose a .hex file first.');
      return;
    }
    const serial = getSerial();
    if (!serial) {
      setError('This browser has no Web Serial support. Use desktop Chrome or Edge.');
      return;
    }
    const sourceName = target ? `${target.name || spec.label} on the canvas` : localHex!.name;

    busyRef.current = true;
    setBusy(true); setError(''); setStatus('Looking for a board already connected to this page…');
    try {
      // A board this page has already been granted (plugged in before the tab
      // opened, or flashed once in this tab) is found without the picker:
      // requestPort() would show the chooser on every upload. Ports whose ids
      // name a DIFFERENT Arduino are skipped, so this can never quietly grab
      // the wrong board; anything less certain falls through to the picker.
      let chosen: SerialPortLike | null = null;
      const granted = await knownPorts(serial);
      const candidates = granted
        .map((entry) => ({ entry, rank: avrPortMatchRank(board, entry.ids) }))
        .filter((c) => c.rank > 0)
        .sort((a, b) => b.rank - a.rank);
      if (candidates.length > 0) chosen = candidates[0].entry.port;
      if (chosen) {
        const ids = idsFrom(chosen);
        setStatus(`Found the board already connected: ${describePort(identifyPort(ids))}.`);
      } else {
        setStatus('Choose the serial port for the board…');
        // No USB filter: a clone or a bridge chip must stay selectable, and the
        // ids are only a hint. Read after the picker, so requestPort stays first.
        chosen = await serial.requestPort();
      }
      // requestPort() resolves even when the user picks a port another tab (or
      // an earlier attempt that did not close) still holds. port.open() would
      // then fail with InvalidStateError and the upload would die before it
      // started. releasePort() closes a port only this page can be holding.
      await releasePort(serial, chosen);
      const port = identifyPort(usbIdsOf(chosen));
      setStatus(describePort(port));
      let hex: string;
      if (target) {
        setStatus(`Compiling ${target.name || spec.label}…`);
        const outcome = await compileBoardForFlash(target, (line) => setStatus(displayName(line)), { record: false, forHardware: true });
        if (!outcome.ok) {
          setError(outcome.error);
          setStatus('Compile failed; nothing was written.');
          return;
        }
        hex = outcome.program;
      } else {
        hex = localHex!.text;
      }
      const result = await uploadAvrHex(board, hex, {
        openLink: (baud) => WebSerialLink.open(chosen, baud),
        confirm: async (info) => window.confirm(confirmText(info, sourceName, port)),
        onStatus: (message) => setStatus(message),
      });
      const checked = result.verified
        ? 'The program was read back and matched.'
        : 'It was too large to read back, so it was not checked against the board.';
      setStatus(`Uploaded ${result.pages} page(s), ${result.bytes} bytes at ${result.baud} baud. ${checked} The board was restarted. This confirms the flash contents, not that the program works.`);
    } catch (e) {
      if (e instanceof AvrUploadError) {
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

  const canUpload = !!board && !busy && serialAvailable && (source === 'canvas' ? canvasMatches.length > 0 : !!localHex);

  return <div className="arduino-upload-overlay" role="dialog" aria-modal="true" aria-labelledby="arduino-upload-title">
    <div className="arduino-upload-panel" ref={panel} tabIndex={-1}>
      <header className="arduino-upload-header"><div><span className="arduino-upload-eyebrow">WEB SERIAL · AVR BOOTLOADER</span><h2 id="arduino-upload-title">Upload to Arduino</h2><p>Program an Uno, Nano or Mega over USB from this browser.</p></div><button type="button" aria-label="Close" disabled={busy} onClick={onClose}>×</button></header>

      <section className="arduino-upload-section"><h3><span>1</span> Select your board</h3>
        <label className="arduino-upload-label" htmlFor="arduino-upload-board">Board model (chosen by you)</label>
        <select id="arduino-upload-board" value={board} disabled={busy} onChange={(e) => changeBoard(e.target.value as AvrBoardKind | '')}>
          <option value="">Select a board…</option>
          <option value="arduino-uno">Arduino Uno</option>
          <option value="arduino-nano">Arduino Nano (ATmega328P)</option>
          <option value="arduino-mega">Arduino Mega 2560</option>
        </select>
        <p className="arduino-upload-warning">The board is checked by its signature before anything is written, but a wrong choice still costs a retry. Nano clones may need the older 57600 baud bootloader; the dialog tries it automatically.</p>
      </section>

      <section className="arduino-upload-section"><h3><span>2</span> Choose what to upload</h3>
        <fieldset className="arduino-upload-sources" disabled={busy}>
          <legend className="arduino-upload-label">Source</legend>
          <label className="arduino-upload-radio"><input type="radio" name="arduino-upload-source" value="canvas" checked={source === 'canvas'} onChange={() => { setSource('canvas'); setError(''); }} /> The sketch on the canvas (compiled now)</label>
          <label className="arduino-upload-radio"><input type="radio" name="arduino-upload-source" value="file" checked={source === 'file'} onChange={() => { setSource('file'); setError(''); }} /> A local compiled .hex file</label>
        </fieldset>
        {source === 'canvas' && board && <p className="arduino-upload-note">{canvasMatches.length === 0
          ? `No ${AVR_BOARDS[board].label} on the canvas yet.`
          : `Uses ${displayName(canvasMatches[0].name || AVR_BOARDS[board].label)}${canvasMatches.length > 1 ? ` (first of ${canvasMatches.length} matching boards)` : ''}. Its sketch is compiled for this board, then uploaded.`}</p>}
        {source === 'file' && <>
          <label className="arduino-upload-label" htmlFor="local-arduino-hex">Choose a local .hex file</label>
          <input key={board} id="local-arduino-hex" type="file" accept=".hex" disabled={busy || !board} onChange={(e) => {
            const f = e.target.files?.[0]; const read = ++fileRead.current;
            setLocalHex(null); setError(''); setStatus('');
            if (!f || !board) return;
            if (!/\.hex$/i.test(f.name)) { setError('Choose an Intel HEX .hex file.'); return; }
            if (!f.size || f.size > MAX_ARDUINO_HEX_BYTES) { setError(`HEX file must be non-empty and no larger than ${MAX_ARDUINO_HEX_BYTES} bytes.`); return; }
            const spec = AVR_BOARDS[board];
            void f.text().then((text) => {
              if (read !== fileRead.current) return;
              const parsed = parseIntelHex(text, spec.flashSize, spec.protectedFrom, spec.pageSize);
              setLocalHex({ name: f.name, text, pages: pagesToWrite(parsed.dataEnd, spec.pageSize), bytes: parsed.dataEnd });
            }).catch((err) => { if (read === fileRead.current) setError(displayName(err instanceof Error ? err.message : String(err))); });
          }} />
          {localHex && <p className="arduino-upload-note">Selected {displayName(localHex.name)}: {localHex.pages} page(s), {localHex.bytes} bytes.</p>}
        </>}
        <p className="arduino-upload-warning">The board's existing program is replaced. Flash after the new program's last byte is not erased. Only upload code you trust.</p>
      </section>

      {!serialAvailable && <p className="arduino-upload-warning">This browser has no Web Serial support. Use desktop Chrome or Edge.</p>}
      <footer className="arduino-upload-footer">{(status || error) && <div className="arduino-upload-status" role="status" aria-live="polite"><strong>{status}</strong>{error && <p role="alert" className="arduino-upload-error">{error}</p>}</div>}<span>{!serialAvailable ? 'Web Serial unavailable. Use desktop Chrome or Edge.' : busy ? 'Working…' : 'Choose the port, review, then upload'}</span><button type="button" className="arduino-upload-primary" disabled={!canUpload} onClick={() => void upload()}>Choose port &amp; upload</button></footer>
    </div>
  </div>;
}
