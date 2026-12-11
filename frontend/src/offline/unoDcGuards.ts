import { verifyHexChecksum } from '../utils/hexParser';

export function validHex(hex: string) {
  let eof = false,
    end = 0;
  for (const raw of hex.trim().split('\n')) {
    const line = raw.trim();
    if (
      eof ||
      !/^:[0-9a-f]{10,520}$/i.test(line) ||
      line.length % 2 !== 1 ||
      !verifyHexChecksum(line)
    )
      return false;
    const n = parseInt(line.slice(1, 3), 16),
      addr = parseInt(line.slice(3, 7), 16),
      kind = line.slice(7, 9);
    if (line.length !== 11 + 2 * n) return false;
    if (kind === '01' && n === 0 && addr === 0) eof = true;
    else if (
      kind === '00' &&
      n > 0 &&
      addr >= end &&
      addr + n <= 32768 &&
      (end !== 0 || addr === 0)
    )
      end = addr + n;
    else return false;
  }
  return eof && end > 0;
}
export function checkDeck(deck: string) {
  if (deck.length > 64_000 || /[^\x20-\x7e\n\t]/.test(deck)) throw Error('Deck exceeds limits.');
  for (const raw of deck.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('*')) continue;
    if (
      /[;\\`'"$]/.test(line) ||
      (line.startsWith('.') && !/^\.(?:model|subckt|ends|param|op|options|end)(?:\s|$)/i.test(line))
    )
      throw Error('Unsupported generated deck.');
  }
}
