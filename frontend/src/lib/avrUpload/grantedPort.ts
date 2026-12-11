/**
 * Finding and reusing the port the user already granted.
 *
 * `serial.requestPort()` shows the browser's picker every single time it is
 * called, so without any memory of the previous grant the user re-picks the
 * same board on every upload. The Web Serial API keeps that grant for the
 * page's lifetime: `serial.getPorts()` returns the ports the page may already
 * open, with no prompt and no user gesture. The Arduino IDE does the
 * equivalent on the desktop (SerialDiscovery polls the port list and keeps
 * the selected port), so a board plugged in before the page opened, or one
 * already flashed once in this tab, is found here without a click.
 *
 * The ids come from `port.getInfo()`, which is the only thing a port tells
 * us before it is opened; the bootloader/chip signature check still decides
 * what is really on the other end.
 */
import { identifyPort, usbIdsOf, type PortIdentity, type UsbIds } from './usbPortIdentity';
import type { SerialLike, SerialPortLike } from './webSerialLink';

/** The subset of Web Serial `getPorts()` this module needs. */
export interface SerialWithPorts extends SerialLike {
  getPorts?(): Promise<SerialPortLike[]>;
}

/** Anything with the two ids: a Web Serial port, or a desktop port record. */
export interface IdsSource {
  getInfo?: () => UsbIds;
  usbVendorId?: number;
  usbProductId?: number;
}

/** Read the ids from a Web Serial port or a plain record. Null when absent. */
export function idsFrom(source: IdsSource | null | undefined): UsbIds | null {
  if (!source) return null;
  if (typeof source.getInfo === 'function') return usbIdsOf(source);
  const { usbVendorId, usbProductId } = source;
  if (usbVendorId === undefined && usbProductId === undefined) return null;
  if (usbVendorId === undefined || usbProductId === undefined) return null;
  return { usbVendorId, usbProductId };
}

/** A port the page may open, with what its ids say it is. */
export interface KnownPort<I = PortIdentity> {
  port: SerialPortLike;
  identity: I;
  ids: UsbIds | null;
}

/**
 * Ports the page can open without a prompt: `getPorts()` when the browser
 * has it, an empty list otherwise (Safari, Firefox, older Chrome). Never
 * throws — a page that cannot list ports still works, it just always asks.
 *
 * `identify` is supplied by the caller: an AVR port and an ESP32 port are
 * described by different tables, and each dialog reads its own.
 */
export async function knownPorts<I = PortIdentity>(
  serial: SerialWithPorts | null,
  identify: (ids: UsbIds | null) => I = identifyPort as unknown as (ids: UsbIds | null) => I,
): Promise<KnownPort<I>[]> {
  if (!serial?.getPorts) return [];
  let ports: SerialPortLike[];
  try {
    ports = await serial.getPorts();
  } catch {
    return [];
  }
  return ports.map((port) => {
    const ids = idsFrom(port);
    return { port, identity: identify(ids), ids };
  });
}

/** True when two ports are the same device, by the ids they report. */
export function sameUsbIds(a: UsbIds | null, b: UsbIds | null): boolean {
  if (!a || !b) return false;
  return a.usbVendorId === b.usbVendorId && a.usbProductId === b.usbProductId;
}

/**
 * A port that matches the board the user picked, so the picker can be
 * skipped. `matches` is supplied by the caller because what identifies a
 * board differs by family (AVR uses the Arduino vendor ids, ESP32 also knows
 * the Espressif native USB id).
 *
 * No match returns null and the caller falls back to `requestPort()`: a
 * wrong guess here would flash the wrong board.
 */
export async function findGrantedPort(
  serial: SerialWithPorts | null,
  matches: (ids: UsbIds | null) => boolean,
): Promise<SerialPortLike | null> {
  const ports = await knownPorts(serial);
  const found = ports.find((entry) => matches(entry.ids));
  return found?.port ?? null;
}

/**
 * Close `target` if this page is still holding it.
 *
 * `requestPort()` resolves even when the chosen port is already open — by a
 * previous upload that did not reach its close(), or by the same tab keeping
 * the port after an error. `port.open()` then rejects with InvalidStateError
 * and the upload dies before a byte is sent, which looks like "the board is
 * not detected" to the user. `getPorts()` only lists ports this page may
 * open, so an identity match there means closing it is both safe and ours to
 * do; a port that is not in that list is left alone.
 */
export async function releasePort(
  serial: SerialWithPorts | null,
  target: SerialPortLike,
): Promise<void> {
  const ports = await knownPorts(serial);
  const held = ports.some((entry) => entry.port === target || sameUsbIds(entry.ids, idsFrom(target)));
  if (!held) return;
  // A port that is already closed rejects here; that is the common case and
  // is not an error.
  await target.close().catch(() => undefined);
}