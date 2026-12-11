/** Strict browser read-only protocol. Never dispatch a name outside this fence. */
import type { AssistantBrowserResult } from './assistantJobsApi';
import { probe, scope } from '../components/assistant/analogMeasurementSchema';

const categories = ['boards', 'sensors', 'displays', 'input', 'output', 'motors', 'communication', 'connectivity', 'passive', 'logic', 'analog', 'electromech', 'other'];
export type ReadOnlyName = 'list_parts' | 'describe_part' | 'list_boards' | 'audit_wiring' | 'read_live_measurements' | 'probe_voltage' | 'inspect_waveform';
export interface AssistantReadOnlyStep { id: string; revision: string; seconds: 3; kind: 'readonly_v1'; name: ReadOnlyName; arguments: Record<string, unknown> }
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const fields = (v: Record<string, unknown>, allowed: string[]) => Object.keys(v).every(k => allowed.includes(k));
const query = (v: unknown) => v === undefined || (typeof v === 'string' && v.length <= 160 && /^[A-Za-z0-9 ._+/%-]*$/.test(v));
const id = (v: unknown) => typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(v);
const integer = (v: unknown, min: number, max = Number.MAX_SAFE_INTEGER) => v === undefined || (Number.isSafeInteger(v) && (v as number) >= min && (v as number) <= max);

export function validReadOnlyStep(value: unknown): value is AssistantReadOnlyStep {
  if (!object(value) || !fields(value, ['id', 'revision', 'seconds', 'kind', 'name', 'arguments']) ||
      typeof value.id !== 'string' || !value.id || typeof value.revision !== 'string' || !value.revision ||
      value.kind !== 'readonly_v1' || value.seconds !== 3 || !object(value.arguments)) return false;
  const a = value.arguments;
  switch (value.name) {
    case 'list_parts': return fields(a, ['query', 'category', 'limit']) && query(a.query) &&
      (a.category === undefined || (typeof a.category === 'string' && categories.includes(a.category))) && integer(a.limit, 1, 60);
    case 'list_boards': return fields(a, ['query']) && query(a.query);
    case 'describe_part': return fields(a, ['type']) && id(a.type);
    case 'read_live_measurements': return fields(a, ['component_id']) && id(a.component_id);
    case 'audit_wiring': return fields(a, []);
    case 'probe_voltage': return probe.safeParse(a).success;
    case 'inspect_waveform': return scope.safeParse(a).success;
    default: return false;
  }
}

/** Checks the source both before and after dispatch. Never return partial JSON. */
export async function runAssistantBrowserReadOnly(step: unknown, current: () => boolean, signal: AbortSignal): Promise<AssistantBrowserResult> {
  const stale = (): AssistantBrowserResult => ({ ok: false, error: 'The read-only browser source changed or the operation was interrupted; the result is unknown.' });
  if (!validReadOnlyStep(step)) return { ok: false, error: 'Unsupported browser read-only request.' };
  if (signal.aborted || !current()) return stale();
  let changed = false;
  const unsubscribe: Array<() => void> = [];
  try {
    const [{ executeAssistantTool }, { useSimulatorStore }, { useElectricalStore }, { useEditorStore }, { useProjectStore }] = await Promise.all([
      import('../components/assistant/assistantTools'), import('../store/useSimulatorStore'),
      import('../store/useElectricalStore'), import('../store/useEditorStore'), import('../store/useProjectStore'),
    ]);
    if (signal.aborted || !current()) return stale();
    // Detect even edits that are subsequently undone; in-flight audits can await pin registration.
    for (const store of [useSimulatorStore, useElectricalStore, useEditorStore, useProjectStore])
      unsubscribe.push(store.subscribe(() => { changed = true; }));
    // Keep a literal switch even though validation already narrows the input.
    let operation;
    switch (step.name) {
      case 'list_parts': case 'describe_part': case 'list_boards': case 'audit_wiring': case 'read_live_measurements':
        operation = executeAssistantTool(step.name, JSON.stringify(step.arguments)); break;
      case 'probe_voltage': case 'inspect_waveform': {
        const { runAssistantMeasurement } = await import('../components/assistant/assistantMeasurements');
        if (signal.aborted || changed || !current()) return stale();
        operation = runAssistantMeasurement(step.name, step.arguments, signal); break;
      }
      default: return { ok: false, error: 'Unsupported browser read-only request.' };
    }
    const outcome = await new Promise<Awaited<typeof operation>>((resolve, reject) => {
      const stop = () => reject(new Error('Interrupted'));
      if (signal.aborted) { stop(); return; }
      signal.addEventListener('abort', stop, { once: true });
      operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
    });
    if (signal.aborted || changed || !current()) return stale();
    if (!outcome.ok) {
      if (step.name === 'probe_voltage' || step.name === 'inspect_waveform') {
        const status = object(outcome.data) ? outcome.data.status : undefined;
        const known = ['invalid_input', 'browser_required', 'busy', 'budget_exceeded', 'unmeasurable', 'incomplete', 'stale', 'solver_error', 'cancelled'];
        const label = typeof status === 'string' && known.includes(status) ? status : 'unknown';
        return { ok: false, error: `Browser analog measurement failed (${label}); the reading is unknown. Firmware GPIO is not simulated.` };
      }
      return { ok: false, error: 'The browser read-only operation failed.' };
    }
    if (!object(outcome.data)) return { ok: false, error: 'The browser read-only result was invalid.' };
    const data_json = JSON.stringify(outcome.data);
    if (typeof data_json !== 'string' || new TextEncoder().encode(data_json).length > 12000 || !object(JSON.parse(data_json)))
      return { ok: false, error: 'The browser read-only result exceeded the size limit or was invalid.' };
    return { ok: true, data_json };
  } catch { return signal.aborted || changed || !current() ? stale() : { ok: false, error: 'The browser read-only operation failed.' }; }
  finally { unsubscribe.forEach(stop => stop()); }
}
