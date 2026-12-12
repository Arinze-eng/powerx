import { attachSpiDevice } from '../buses';
import { PartSimulationRegistry } from './PartSimulationRegistry';
import { emitPropertyChange } from './partUtils';
import { Mfrc522, parseUid } from './mfrc522';

PartSimulationRegistry.register('mfrc522', {
  attachEvents: (element, _simulator, _getPin, componentId, getResolver) => {
    const el = element as HTMLElement & { uid?: string; present?: boolean };
    const model = new Mfrc522();
    const update = () => {
      const uid = parseUid(el.uid ?? 'DE AD BE EF');
      model.setCard(!!uid && el.present !== false, uid ?? [0xde, 0xad, 0xbe, 0xef]);
    };
    const onInput = () => {
      update();
      emitPropertyChange(componentId, 'present', el.present !== false);
    };
    update();
    el.addEventListener('input', onInput);
    const reset = getResolver?.('RST');
    const syncReset = () => model.setReset(reset?.getCurrentState() === 'LOW');
    syncReset();
    const unsubscribe = reset?.onChange(syncReset);
    const handle = attachSpiDevice(
      {
        owner: componentId,
        componentId,
        pins: { cs: 'SDA', sck: 'SCK', mosi: 'MOSI', miso: 'MISO' },
        modes: [0],
        csWhenFloating: 'deselected',
      },
      model,
    );
    return () => {
      handle.dispose();
      unsubscribe?.();
      el.removeEventListener('input', onInput);
    };
  },
});
