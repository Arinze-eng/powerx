/**
 * USB port identity: what the port's vendor and product ids say about the
 * board. The ids are a hint. These tests pin the table and the mismatch rule;
 * the fake-board tests in avr-fake-rom.test.ts show the signature still decides.
 */
import { describe, expect, it } from 'vitest';
import { identifyPort, describePort, portMismatch, usbIdsOf } from '../lib/avrUpload/usbPortIdentity';

describe('identifyPort', () => {
  it.each([
    ['Uno R3 (Arduino SA)', 0x2341, 0x0043],
    ['Uno R3 (dog hunter AG)', 0x2a03, 0x0043],
    ['Uno R3 (older firmware id)', 0x2341, 0x0001],
  ])('maps %s to an Uno', (_name, vid, pid) => {
    const id = identifyPort({ usbVendorId: vid, usbProductId: pid });
    expect(id).toMatchObject({ kind: 'official', board: 'arduino-uno' });
  });

  it('maps the Mega 2560 R3 to a Mega', () => {
    expect(identifyPort({ usbVendorId: 0x2341, usbProductId: 0x0042 })).toMatchObject({ kind: 'official', board: 'arduino-mega' });
  });

  it.each([
    ['CH340 (typical Nano and Uno clone)', 0x1a86, 0x7523],
    ['FTDI (original Nano)', 0x0403, 0x6001],
    ['CP210x', 0x10c4, 0xea60],
  ])('reports %s as a bridge chip, never as a board model', (_name, vid, pid) => {
    const id = identifyPort({ usbVendorId: vid, usbProductId: pid });
    expect(id.kind).toBe('bridge');
    expect(id).not.toHaveProperty('board');
  });

  it('reports an Arduino id this uploader does not know as arduino-other', () => {
    expect(identifyPort({ usbVendorId: 0x2341, usbProductId: 0x0058 }).kind).toBe('arduino-other');
  });

  it('reports unknown when the ids are missing or incomplete', () => {
    expect(identifyPort(null).kind).toBe('unknown');
    expect(identifyPort({}).kind).toBe('unknown');
    expect(identifyPort({ usbVendorId: 0x2341 }).kind).toBe('unknown');
    expect(identifyPort({ usbVendorId: 0xdead, usbProductId: 0xbeef }).kind).toBe('unknown');
  });
});

describe('usbIdsOf', () => {
  it('reads the ids a port reports', () => {
    expect(usbIdsOf({ getInfo: () => ({ usbVendorId: 0x2341, usbProductId: 0x0043 }) })).toEqual({ usbVendorId: 0x2341, usbProductId: 0x0043 });
  });

  it('returns null where the browser has no getInfo or the port reports nothing', () => {
    expect(usbIdsOf({})).toBeNull();
    expect(usbIdsOf({ getInfo: () => ({}) })).toBeNull();
  });

  it('returns null when getInfo throws instead of failing the upload', () => {
    expect(usbIdsOf({ getInfo: () => { throw new Error('gone'); } })).toBeNull();
  });
});

describe('describePort', () => {
  it('names an official board with its hex ids', () => {
    const text = describePort(identifyPort({ usbVendorId: 0x2341, usbProductId: 0x0042 }));
    expect(text).toContain('Arduino Mega 2560 R3');
    expect(text).toContain('2341:0042');
  });

  it('says a bridge cannot tell an Uno from a Nano', () => {
    const text = describePort(identifyPort({ usbVendorId: 0x1a86, usbProductId: 0x7523 }));
    expect(text).toContain('CH340');
    expect(text).toContain('cannot tell an Uno from a Nano');
  });

  it('says so when no ids are reported', () => {
    expect(describePort({ kind: 'unknown' })).toContain('no USB id reported');
  });
});

describe('portMismatch', () => {
  const uno = identifyPort({ usbVendorId: 0x2341, usbProductId: 0x0043 });
  const mega = identifyPort({ usbVendorId: 0x2341, usbProductId: 0x0042 });

  it('warns when the port is an official board other than the one selected', () => {
    const warning = portMismatch('arduino-mega', uno);
    expect(warning).toContain('Arduino Uno R3');
    expect(warning).toContain('Arduino Mega 2560 is selected');
  });

  it('is silent when the selected board agrees with the port', () => {
    expect(portMismatch('arduino-uno', uno)).toBeNull();
    expect(portMismatch('arduino-mega', mega)).toBeNull();
  });

  it('is silent when USB cannot say which board it is', () => {
    expect(portMismatch('arduino-nano', identifyPort({ usbVendorId: 0x1a86, usbProductId: 0x7523 }))).toBeNull();
    expect(portMismatch('arduino-nano', { kind: 'unknown' })).toBeNull();
    expect(portMismatch('arduino-nano', identifyPort({ usbVendorId: 0x2341, usbProductId: 0x0058 }))).toBeNull();
  });

  it('warns when an official Uno port is used for a Nano, since both share a chip but not a board', () => {
    expect(portMismatch('arduino-nano', uno)).toContain('Arduino Nano (ATmega328P) is selected');
  });
});
