// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { resetDesignLoop } from '../components/assistant/designLoop';
afterEach(resetDesignLoop);

it('accepts the reference through the assistant tool and rejects malformed input without replacing the spec', async () => {
  const { executeAssistantTool } = await import('../components/assistant/assistantTools');
  const { getSpec } = await import('../components/assistant/designLoop');
  const spec = { component_id: 'load', quantity: 'voltage', pin: '1', reference_pin: '2', min: 1 };
  const result = await executeAssistantTool('set_spec', JSON.stringify({ targets: [spec] }));
  expect(result.ok).toBe(true);
  expect(getSpec()[0]).toMatchObject(spec);
  const rejected = await executeAssistantTool('set_spec', JSON.stringify({ targets: [{ ...spec, reference_pin: '' }] }));
  expect(rejected.ok).toBe(false);
  expect(getSpec()[0]).toMatchObject(spec);
});
