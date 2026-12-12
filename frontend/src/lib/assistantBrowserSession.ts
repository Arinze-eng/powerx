/** Strict allowlist for live browser session/device operations. */
import type { AssistantBrowserResult } from './assistantJobsApi';

export const SESSION_KIND = 'session_v1' as const;
export type SessionToolClass = 'read' | 'write';
export type SessionToolName =
  | 'start_simulation'
  | 'stop_simulation'
  | 'read_serial'
  | 'write_serial'
  | 'control_button';

export const BROWSER_SESSION_TOOLS: Record<
  SessionToolName,
  { class: SessionToolClass; effect: string }
> = {
  start_simulation: {
    class: 'write',
    effect: "Start the compiled project's simulation in your linked browser.",
  },
  stop_simulation: {
    class: 'write',
    effect: 'Stop the running simulation in your linked browser.',
  },
  read_serial: {
    class: 'read',
    effect: 'Read the serial output buffer. Nothing is changed.',
  },
  write_serial: {
    class: 'write',
    effect: 'Type this text into the serial input of the running simulation.',
  },
  control_button: {
    class: 'write',
    effect: 'Press or release this pushbutton on the canvas.',
  },
};

export interface AssistantBrowserSessionStep {
  id: string;
  revision: string;
  seconds: 3;
  kind: typeof SESSION_KIND;
  name: SessionToolName;
  arguments: Record<string, unknown>;
  class: SessionToolClass;
  args_digest?: string;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const hasOnly = (value: Record<string, unknown>, keys: string[]) =>
  Object.keys(value).every((key) => keys.includes(key));
const validId = (value: unknown) =>
  typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);
const validAscii = (value: unknown) =>
  typeof value === 'string' &&
  value.length >= 1 &&
  value.length <= 512 &&
  /^[\x20-\x7e]+$/.test(value);

export function validSessionArguments(
  name: string,
  value: unknown,
): value is Record<string, unknown> {
  if (!isObject(value)) return false;
  switch (name) {
    case 'start_simulation':
    case 'stop_simulation':
      return hasOnly(value, []) && Object.keys(value).length === 0;
    case 'read_serial':
      return (
        hasOnly(value, ['max_chars']) &&
        (value.max_chars === undefined ||
          (Number.isSafeInteger(value.max_chars) &&
            typeof value.max_chars === 'number' &&
            value.max_chars >= 1 &&
            value.max_chars <= 8000))
      );
    case 'write_serial':
      return (
        hasOnly(value, ['text', 'newline']) &&
        validAscii(value.text) &&
        (value.newline === undefined || typeof value.newline === 'boolean')
      );
    case 'control_button':
      return (
        hasOnly(value, ['component_id', 'action']) &&
        validId(value.component_id) &&
        (value.action === 'press' || value.action === 'release')
      );
    default:
      return false;
  }
}

export function validSessionStep(value: unknown): value is AssistantBrowserSessionStep {
  if (!isObject(value)) return false;
  const name = value.name;
  if (
    typeof name !== 'string' ||
    !Object.prototype.hasOwnProperty.call(BROWSER_SESSION_TOOLS, name)
  )
    return false;
  const spec = BROWSER_SESSION_TOOLS[name as SessionToolName];
  const expected =
    spec.class === 'write'
      ? ['id', 'revision', 'seconds', 'kind', 'name', 'arguments', 'class', 'args_digest']
      : ['id', 'revision', 'seconds', 'kind', 'name', 'arguments', 'class'];
  return (
    hasOnly(value, expected) &&
    typeof value.id === 'string' &&
    /^[a-f0-9]{32}$/.test(value.id) &&
    typeof value.revision === 'string' &&
    /^[a-f0-9]{32}$/.test(value.revision) &&
    value.seconds === 3 &&
    value.kind === SESSION_KIND &&
    value.class === spec.class &&
    validSessionArguments(name, value.arguments) &&
    (spec.class === 'read' ||
      (typeof value.args_digest === 'string' && /^[a-f0-9]{64}$/.test(value.args_digest)))
  );
}

/** Dispatches only a validated registry tool and never returns partial JSON. */
export async function runAssistantBrowserSession(
  step: unknown,
  current: () => boolean,
  signal: AbortSignal,
  confirmed = false,
): Promise<AssistantBrowserResult> {
  const stale = (): AssistantBrowserResult => ({
    ok: false,
    error:
      'The linked browser source changed or the operation was interrupted; the result is unknown.',
  });
  if (!validSessionStep(step))
    return { ok: false, error: 'Unsupported browser session operation.' };
  if (step.class === 'write' && !confirmed)
    return { ok: false, error: 'This browser session write has not been confirmed.' };
  if (signal.aborted || !current()) return stale();
  try {
    const { executeAssistantTool } = await import('../components/assistant/assistantTools');
    if (signal.aborted || !current()) return stale();
    const outcome = await new Promise<Awaited<ReturnType<typeof executeAssistantTool>>>(
      (resolve, reject) => {
        const stop = () => reject(new Error('Interrupted'));
        if (signal.aborted) {
          stop();
          return;
        }
        signal.addEventListener('abort', stop, { once: true });
        executeAssistantTool(step.name, JSON.stringify(step.arguments))
          .then(resolve, reject)
          .finally(() => signal.removeEventListener('abort', stop));
      },
    );
    if (signal.aborted || !current()) return stale();
    if (!outcome || typeof outcome.ok !== 'boolean' || !isObject(outcome.data)) {
      return { ok: false, error: 'The browser session operation returned an invalid result.' };
    }
    // Tool-level failures (e.g. no mounted pushbutton) are normal outcomes for
    // the model. The transport succeeded, so preserve the complete data object.
    const data_json = JSON.stringify(outcome.data);
    if (
      typeof data_json !== 'string' ||
      new TextEncoder().encode(data_json).length > 12000 ||
      !isObject(JSON.parse(data_json))
    ) {
      return {
        ok: false,
        error: 'The browser session result exceeded the size limit or was invalid.',
      };
    }
    return { ok: true, data_json };
  } catch {
    return signal.aborted || !current()
      ? stale()
      : { ok: false, error: 'The browser session operation failed.' };
  }
}
