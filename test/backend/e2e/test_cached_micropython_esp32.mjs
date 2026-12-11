// Optional local canary invoked by test_ai_server_micropython.py. Upload the
// exact applied snapshot with the real live-editor UART uploader; use only the
// bundled firmware and fixed synthetic source fixture, no remote services.
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { MicroPythonSession } from '../../../frontend/src/simulation/micropythonSession.ts';

const root = new URL('../../../', import.meta.url);
const files = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const python = process.argv[3];
const firmware = readFileSync(new URL('frontend/public/firmware/micropython-esp32.bin', root));
const flash = Buffer.alloc(4 * 1024 * 1024, 0xff);
firmware.copy(flash, 0x1000);
const child = spawn(python, [fileURLToPath(new URL('backend/app/services/esp32_worker.py', root))], {
  stdio: ['pipe', 'pipe', 'inherit'],
  env: { ...process.env, PYTHONPATH: fileURLToPath(new URL('backend/', root)), TMPDIR: process.cwd() },
});
const send = (msg) => child.stdin.write(JSON.stringify(msg) + '\n');
let done = false;
let serial = '';
const timer = setTimeout(() => finish('ESP32 firmware did not report a successful import'), 30000);
function finish(error) {
  if (done) return;
  done = true;
  session.dispose();
  clearTimeout(timer);
  if (error) {
    console.error(error, serial.slice(-2000));
    process.exitCode = 1;
  }
  if (child.stdin.writable) child.stdin.end(JSON.stringify({ cmd: 'stop' }) + '\n');
  const kill = setTimeout(() => child.kill('SIGKILL'), 7000);
  kill.unref();
}
const session = new MicroPythonSession(
  (bytes) => send({ cmd: 'uart_send', uart: 0, data: Buffer.from(bytes).toString('base64') }),
  { files: files.filter((f) => f.name !== 'main.py'), main: files.find((f) => f.name === 'main.py').content },
  { onFailed: finish },
);
child.on('error', finish);
child.stdin.on('error', finish);
child.on('exit', (code, signal) => finish(`ESP32 worker exited before the import: ${code ?? signal}`));
createInterface({ input: child.stdout }).on('line', (line) => {
  const event = JSON.parse(line);
  if (event.type === 'uart_tx' && event.uart === 0) {
    serial = (serial + session.feed(String.fromCharCode(event.byte))).slice(-4096);
    if (/CACHE_IMPORT_RESULT: 42\r?\n/.test(serial)) {
      console.log(serial);
      finish();
    }
  } else if (event.type === 'error' || (event.type === 'system' && event.event === 'crash')) {
    finish(JSON.stringify(event));
  }
});
send({ lib_path: process.env.TEST_AI_MPY_ESP32_QEMU_LIB, firmware_b64: flash.toString('base64'), machine: 'esp32-picsimlab' });
