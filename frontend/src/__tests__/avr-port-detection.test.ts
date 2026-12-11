/**
 * Finding the board the page already has permission to open.
 *
 * requestPort() prompts every time, so a second upload to the same board must
 * not ask again: getPorts() lists what the page may open. These tests pin the
 * two rules that keep that safe — a port whose ids name a different Arduino is
 * never reused, and a Nano is never mistaken for an Uno by its chip signature.
 */
import { describe, expect, it, vi } from 'vitest';
import { AVR_BOARDS, boardsForChip, chipForSignature, formatSignature } from '../lib/avrUpload/boards';
import { avrPortMatchRank, identifyPort, usbIdsOf } from '../lib/avrUpload/usbPortIdentity';
import { findGrantedPort, idsFrom, knownPorts, sameUsbIds, type SerialWithPorts } from '../lib/avrUpload/grantedPort';
import type { SerialPortLike } from '../lib/avrUpload/webSerialLink';

/** A port stub with just the ids the tests care about. */
function port(usbVendorId?: number, usbProductId?: number): SerialPortLike {
  return {
    readable: null,
    writable: null,
    open: async () => undefined,
    close: async () => undefined,
    setSignals: async () => undefined,
    getInfo: () => ({ usbVendorId, usbProductId }),
  } as unknown as SerialPortLike;
}

function serialWith(ports: SerialPortLike[] | null, opts: { noGetPorts?: boolean; reject?: boolean } = {}) {
  const getPorts = vi.fn(async () => {
    if (opts.reject) throw new DOMException('denied', 'SecurityError');
    if (!ports) throw new Error('unreachable');
    return ports;
  });
  const requestPort = vi.fn(async () => ports![0]);
  const serial = (opts.noGetPorts ? { requestPort } : { requestPort, getPorts }) as unknown as SerialWithPorts;
  return { serial, getPorts, requestPort };
}

const UNO_OFFICIAL = [0x2341, 0x0043] as const;
const MEGA_OFFICIAL = [0x2341, 0x0042] as const;
const CH340 = [0x1a86, 0x7523] as const;

describe('avrPortMatchRank', () => {
  it('ranks an official port for the selected board highest', () => {
    expect(avrPortMatchRank('arduino-uno', { usbVendorId: UNO_OFFICIAL[0], usbProductId: UNO_OFFICIAL[1] })).toBe(2);
    expect(avrPortMatchRank('arduino-mega', { usbVendorId: MEGA_OFFICIAL[0], usbProductId: MEGA_OFFICIAL[1] })).toBe(2);
  });

  it('refuses a port that names a different Arduino board', () => {
    // A Mega on the desk while the user picked the Uno: never reuse it.
    expect(avrPortMatchRank('arduino-uno', { usbVendorId: MEGA_OFFICIAL[0], usbProductId: MEGA_OFFICIAL[1] })).toBe(0);
    expect(avrPortMatchRank('arduino-mega', { usbVendorId: UNO_OFFICIAL[0], usbProductId: UNO_OFFICIAL[1] })).toBe(0);
  });

  it('can reuse a bridge chip or an unidentified port, ranked below an exact match', () => {
    // A CH340 could be any clone; the bootloader signature still guards the write.
    expect(avrPortMatchRank('arduino-nano', { usbVendorId: CH340[0], usbProductId: CH340[1] })).toBe(1);
    expect(avrPortMatchRank('arduino-nano', null)).toBe(1);
  });
});

describe('knownPorts', () => {
  it('lists the granted ports with what their ids say', async () => {
    const { serial } = serialWith([port(...UNO_OFFICIAL), port(...CH340)]);
    const found = await knownPorts(serial);
    expect(found).toHaveLength(2);
    expect(found[0].identity.kind).toBe('official');
    expect(found[1].identity).toMatchObject({ kind: 'bridge', chip: 'WCH CH340/CH341' });
  });

  it('returns nothing when the browser has no getPorts (Safari, Firefox)', async () => {
    const { serial } = serialWith([port(...UNO_OFFICIAL)], { noGetPorts: true });
    expect(await knownPorts(serial)).toEqual([]);
  });

  it('returns nothing when listing is refused, and never throws', async () => {
    const { serial } = serialWith([port()], { reject: true });
    await expect(knownPorts(serial)).resolves.toEqual([]);
    await expect(knownPorts(null)).resolves.toEqual([]);
  });
});

describe('findGrantedPort', () => {
  it('returns the port that matches, so the picker can be skipped', async () => {
    const mega = port(...MEGA_OFFICIAL);
    const { serial, requestPort } = serialWith([port(...CH340), mega]);
    const found = await findGrantedPort(serial, (ids) => avrPortMatchRank('arduino-mega', ids) === 2);
    expect(found).toBe(mega);
    expect(requestPort).not.toHaveBeenCalled();
  });

  it('returns null when only a contradicting port is granted', async () => {
    const { serial } = serialWith([port(...MEGA_OFFICIAL)]);
    expect(await findGrantedPort(serial, (ids) => avrPortMatchRank('arduino-uno', ids) === 2)).toBeNull();
  });
});

describe('usb id helpers', () => {
  it('reads ids from a Web Serial port and from a plain desktop record', () => {
    expect(idsFrom(port(...UNO_OFFICIAL))).toEqual({ usbVendorId: UNO_OFFICIAL[0], usbProductId: UNO_OFFICIAL[1] });
    expect(idsFrom({ usbVendorId: 0x1a86, usbProductId: 0x7523 })).toEqual({ usbVendorId: 0x1a86, usbProductId: 0x7523 });
    expect(idsFrom({})).toBeNull();
    expect(idsFrom(null)).toBeNull();
  });

  it('needs both ids to compare two ports', () => {
    expect(sameUsbIds({ usbVendorId: 1, usbProductId: 2 }, { usbVendorId: 1, usbProductId: 2 })).toBe(true);
    expect(sameUsbIds({ usbVendorId: 1, usbProductId: 2 }, { usbVendorId: 1, usbProductId: 3 })).toBe(false);
    expect(sameUsbIds(null, { usbVendorId: 1, usbProductId: 2 })).toBe(false);
  });

  it('still identifies a port through the shared helper', () => {
    expect(identifyPort(usbIdsOf(port(...UNO_OFFICIAL)))).toMatchObject({ kind: 'official', board: 'arduino-uno' });
  });
});

describe('bootloader signature to chip', () => {
  it('maps the ATmega328P signature to the two 328P boards, never to the Mega', () => {
    expect(chipForSignature([0x1e, 0x95, 0x0f])).toBe('atmega328p');
    // Uno and Nano share one signature: the chip alone cannot tell them apart.
    expect(boardsForChip('atmega328p')).toEqual(['arduino-uno', 'arduino-nano']);
    expect(boardsForChip('atmega328p')).not.toContain('arduino-mega');
  });

  it('decides the Mega from its signature alone', () => {
    expect(chipForSignature([0x1e, 0x98, 0x01])).toBe('atmega2560');
    expect(boardsForChip('atmega2560')).toEqual(['arduino-mega']);
  });

  it('reports an unknown signature instead of guessing', () => {
    expect(chipForSignature([0x1e, 0x94, 0x06])).toBeNull();
    expect(chipForSignature([0x1e, 0x95])).toBeNull();
  });

  it('formats a signature the way the log lines show it', () => {
    expect(formatSignature([0x1e, 0x95, 0x0f])).toBe('1e 95 0f');
    expect(formatSignature(AVR_BOARDS['arduino-mega'].signature)).toBe('1e 98 01');
  });
});