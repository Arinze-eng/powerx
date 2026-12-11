import type { BoardKind } from '../../types/board';
import { boardPinGroupFor } from './boardPinGroups';
import { boardPinToNumber } from '../../utils/boardPinMapping';

/**
 * Convert a board pin name (e.g. "9", "A0", "GP26", "GPIO32") to the
 * Arduino-style pin number that PinManager uses internally.
 * Returns -1 if the name doesn't map to a GPIO pin.
 *
 * Exported so connectMcuEdgesToService can subscribe its MCU-edge
 * listeners under the SAME name→pin mapping the netlist collector uses —
 * a reverse mapping that disagrees (e.g. "GPIO2" vs the wire's "2")
 * detaches every listener on resubscription and freezes LEDs mid-run.
 */
export function pinNameToArduinoPin(pinName: string, boardKind: BoardKind): number {
  // boardPinGroupFor, not BOARD_PIN_GROUPS[kind]: an overlay board (a pro XIAO)
  // is not in that table and declares its rails through the registry instead.
  // Indexing the table directly fell back to the 5 V default, so every GPIO
  // V-source the netlist stamped for a 3.3 V pro board read 5 V on a meter
  // and over-drove its LEDs (velxio.dev 2026-09-05), while the edge path
  // (connectMcuEdgesToService) altered the same source at 3.3 V.
  const group = boardPinGroupFor(boardKind);
  if (group.gnd.includes(pinName) || group.vcc_pins.includes(pinName)) return -1;
  // Aux-rail supply pins (VIN / 5V / off-voltage 3V3) are not GPIOs either.
  if (group.aux?.pins.includes(pinName)) return -1;
  // Single source of truth: utils/boardPinMapping knows every family's
  // silkscreen->GPIO map (nano-esp32 D2->GPIO5, xiao D-pins, STM32
  // PC13->linear 45, Pico GP*, ...). This function used to be a parallel
  // half-implementation: 'PC13'/'D2' fell through to -1, so STM32 outputs
  // never got a V source stamped (LED dark with correct firmware, lianqi
  // 07-23) and nano-esp32 INPUT_PULLUP pins never got their pull resistor
  // (dead START button, prabkagi 07-21 — 2026-07 emulation-gaps audit).
  const n = boardPinToNumber(boardKind, pinName);
  if (n != null) return n;
  // Fallbacks for names boardPinToNumber doesn't know (older saved
  // projects / generic boards): GPIO before GP so 'GPIO32' never parses
  // as 'IO32'; A<n> uses the AVR convention; ATtiny85 PB<n> is identity.
  if (pinName.startsWith('GPIO')) {
    const g = parseInt(pinName.slice(4), 10);
    return Number.isFinite(g) ? g : -1;
  }
  if (pinName.startsWith('GP')) {
    const g = parseInt(pinName.slice(2), 10);
    return Number.isFinite(g) ? g : -1;
  }
  if (/^A\d+$/.test(pinName)) {
    return 14 + parseInt(pinName.slice(1), 10);
  }
  if (/^PB\d+$/.test(pinName)) {
    return parseInt(pinName.slice(2), 10);
  }
  // micro:bit-style pad names (P0..P25) used by QEMU-Linux SBC edges and
  // Gravity ports (e.g. the UNIHIKER's P24). Must come after the PB test.
  if (/^P\d+$/.test(pinName)) {
    return parseInt(pinName.slice(1), 10);
  }
  if (/^\d+$/.test(pinName)) {
    return parseInt(pinName, 10);
  }
  return -1;
}
