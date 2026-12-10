import { describe, expect, it } from 'vitest';
import {
  auditWiring,
  newlyUnwiredPartIds,
  pageWiringAudit,
} from '../components/assistant/assistantWiring';

const wire = (a: string, ap: string, b: string, bp: string) => ({
  start: { componentId: a, pinName: ap },
  end: { componentId: b, pinName: bp },
});

describe('assistant wiring audit', () => {
  it('reports a completely unwired part and lists its unconnected pins', () => {
    const report = auditWiring(
      [
        { id: 'led1', type: 'led', pins: ['A', 'C'] },
        { id: 'resistor1', type: 'resistor', pins: ['1', '2'] },
      ],
      [{ id: 'uno', type: 'arduino-uno' }],
      [wire('uno', '13', 'led1', 'A')],
    );

    expect(report.unconnected_parts).toEqual([
      {
        id: 'resistor1',
        type: 'resistor',
        pin_metadata_available: true,
        connected: false,
        wired_pins: [],
        unwired_pins: ['1', '2'],
        required_pins: ['1', '2'],
        missing_required_pins: ['1', '2'],
        optional_pins: [],
        nc_pins: [],
        power_pins: [],
        ground_pins: [],
      },
    ]);
    expect(report.parts[0].wired_pins).toEqual(['A']);
    expect(report.parts[0].unwired_pins).toEqual(['C']);
    expect(report.boards[0].wired_pins).toEqual(['13']);
  });

  it('reports partially wired parts without treating spare pins as an automatic error', () => {
    const report = auditWiring(
      [{ id: 'sensor1', type: 'sensor', pins: ['VCC', 'GND', 'SDA', 'SCL'] }],
      [],
      [wire('sensor1', 'VCC', 'uno', '5V'), wire('sensor1', 'GND', 'uno', 'GND')],
    );

    expect(report.parts[0].wired_pins).toEqual(['VCC', 'GND']);
    expect(report.parts[0].unwired_pins).toEqual(['SDA', 'SCL']);
    expect(report.unconnected_parts).toEqual([]);
  });

  it('finds only newly-added wireable parts with no endpoint in any wire', () => {
    const ids = newlyUnwiredPartIds(
      new Set(['existing']),
      ['existing', 'new-wired', 'new-isolated', 'visual'],
      new Set(['existing', 'new-wired', 'new-isolated']),
      [wire('uno', '13', 'new-wired', 'A')],
    );

    expect(ids).toEqual(['new-isolated']);
  });

  it('flags invalid endpoints and duplicate wires as blockers', () => {
    const report = auditWiring(
      [{ id: 'r1', type: 'resistor', pins: ['1', '2'] }],
      [{ id: 'uno', type: 'arduino-uno', pins: ['5V', 'GND.1', '13'] }],
      [
        wire('uno', '13', 'r1', '1'),
        wire('r1', '1', 'uno', '13'),
        wire('r1', '2', 'uno', 'MISSING'),
        wire('ghost', 'A', 'r1', '2'),
      ],
    );

    expect(report.summary.duplicate_wires).toBe(1);
    expect(report.invalid_endpoints).toEqual([
      { componentId: 'uno', pinName: 'MISSING', reason: 'unknown_pin' },
      { componentId: 'ghost', pinName: 'A', reason: 'unknown_component' },
    ]);
    expect(report.complete).toBe(false);
    expect(report.blockers.map((item) => item.kind)).toEqual([
      'invalid_endpoint',
      'invalid_endpoint',
      'duplicate_wire',
    ]);
  });

  it('reports missing explicit required power and return pins but leaves NC pins non-blocking', () => {
    const report = auditWiring(
      [
        {
          id: 'driver1',
          type: 'gate-driver-half-bridge',
          pins: ['VCC', 'GND', 'HIN', 'LIN', 'NC'],
          requiredPins: ['VCC', 'GND', 'HIN', 'LIN'],
          optionalPins: ['NC'],
          ncPins: ['NC'],
          powerPins: ['VCC'],
          groundPins: ['GND'],
        },
        { id: 'supply', type: 'power-supply', pins: ['+'] },
      ],
      [],
      [wire('driver1', 'VCC', 'supply', '+')],
    );

    expect(report.parts[0].missing_required_pins).toEqual(['GND', 'HIN', 'LIN']);
    expect(report.parts[0].nc_pins).toEqual(['NC']);
    expect(report.power_path_gaps[0]).toMatchObject({
      component_id: 'driver1',
      missing_ground_pins: ['GND'],
    });
    expect(report.blockers).toHaveLength(3);
  });

  it('validates known board pins and reports shared-pin fanout as a warning', () => {
    const report = auditWiring(
      [{ id: 'led1', type: 'led', pins: ['A', 'C'] }],
      [{ id: 'uno', type: 'arduino-uno', pins: ['13', 'GND.1'] }],
      [
        wire('uno', '13', 'led1', 'A'),
        wire('uno', '13', 'led1', 'A'),
        wire('uno', 'BAD', 'led1', 'C'),
      ],
    );

    expect(report.invalid_endpoints).toHaveLength(1);
    expect(report.multi_wired_pins).toEqual([
      { component_id: 'uno', pin: '13', wire_count: 2 },
      { component_id: 'led1', pin: 'A', wire_count: 2 },
    ]);
    expect(report.warnings.some((item) => item.kind === 'multiple_wires_on_pin')).toBe(true);
  });
});

describe('bounded wiring audits', () => {
  it('pages real audit blockers without hiding the full summary', () => {
    const parts = Array.from({ length: 100 }, (_, i) => ({
      id: `part-${i}`,
      type: 'sensor',
      pins: ['VCC', 'GND', 'OUT', 'SCL', 'SDA', 'IRQ', 'STAT', 'EN', 'NC', 'P1'],
    }));
    const full = auditWiring(parts, [], []);
    expect(JSON.stringify(full).length).toBeGreaterThan(120_000);
    const first = pageWiringAudit(full);
    expect(JSON.stringify(first).length).toBeLessThan(60_000);
    expect(first.complete).toBe(false);
    expect(first.summary).toEqual(full.summary);
    const pages = first.pagination as Record<string, { next_offset: number | null; total: number }>;
    const all = [...(first.blockers as unknown[])];
    let next = pages.blockers.next_offset;
    while (next !== null) {
      const page = pageWiringAudit(full, 'blockers', next, 100);
      all.push(...(page.blockers as unknown[]));
      next = (page.pagination as typeof pages).blockers.next_offset;
    }
    expect(all).toEqual(full.blockers);
  });
});
