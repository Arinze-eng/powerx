import { describe, expect, it } from 'vitest';
import { auditWiring, newlyUnwiredPartIds } from '../components/assistant/assistantWiring';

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
});
