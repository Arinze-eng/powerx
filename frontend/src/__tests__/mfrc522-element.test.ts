// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import metadata from '../../public/components-metadata.json';
import overrides from '../../../scripts/component-overrides.json';
import { Mfrc522Element } from '../velxio-elements/mfrc522-element';
import { tagOwnsPointer } from '../utils/partOwnsPointer';
import { PartSimulationRegistry } from '../simulation/parts/PartSimulationRegistry';
import { PROPERTY_CHANGE_EVENT } from '../simulation/parts/partUtils';
import '../simulation/parts/Mfrc522Part';

describe('MFRC522 element', () => {
  it('has a wireable catalog and a live persisted card control', () => {
    expect(metadata.components.find((x) => x.id === 'mfrc522')).toEqual(
      overrides._customComponents.find((x) => x.id === 'mfrc522'),
    );
    const el = document.createElement('velxio-mfrc522') as Mfrc522Element;
    document.body.append(el);
    expect(el.pinInfo.map((x) => x.name)).toEqual([
      'SDA',
      'SCK',
      'MOSI',
      'MISO',
      'IRQ',
      'GND',
      'RST',
      '3.3V',
    ]);
    expect(tagOwnsPointer(el.tagName)).toBe(true);
    const listener = vi.fn();
    window.addEventListener(PROPERTY_CHANGE_EVENT, listener);
    const cleanup = PartSimulationRegistry.get('mfrc522')!.attachEvents!(
      el,
      {} as never,
      () => null,
      'reader',
    );
    el.shadowRoot!.querySelector('button')!.click();
    expect(el.present).toBe(false);
    expect(listener.mock.calls[0][0].detail).toEqual({
      componentId: 'reader',
      propName: 'present',
      value: false,
    });
    cleanup();
    el.shadowRoot!.querySelector('button')!.click();
    expect(listener).toHaveBeenCalledTimes(1);
    window.removeEventListener(PROPERTY_CHANGE_EVENT, listener);
    el.remove();
  });
});
