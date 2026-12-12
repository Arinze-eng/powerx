/** @vitest-environment jsdom */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BROWSER_SESSION_TOOLS,
  SESSION_KIND,
  runAssistantBrowserSession,
  validSessionArguments,
  validSessionStep,
} from '../lib/assistantBrowserSession';

const fixture = JSON.parse(
  readFileSync(resolve(process.cwd(), '../backend/tests/fixtures/browser_tools.json'), 'utf8'),
) as {
  kind: string;
  tools: Record<string, { class: string }>;
  cases: Array<{ tool: string; arguments: Record<string, unknown>; valid: boolean }>;
};

afterEach(() => vi.restoreAllMocks());

describe('browser session allowlist', () => {
  it('matches the backend registry fixture and validates its argument cases', () => {
    expect(SESSION_KIND).toBe(fixture.kind);
    const registry = Object.fromEntries(
      Object.entries(BROWSER_SESSION_TOOLS).map(([name, spec]) => [
        name,
        { class: spec.class },
      ]),
    );
    expect(registry).toEqual(fixture.tools);

    for (const testCase of fixture.cases) {
      // JavaScript JSON.parse cannot distinguish a JSON integer (`1`) from a
      // decimal spelling (`1.0`). The backend parser rejects the latter before
      // it creates a browser step, so it cannot reach this object validator.
      if (testCase.tool === 'read_serial' && testCase.arguments.max_chars === 1 && !testCase.valid)
        continue;
      expect(
        validSessionArguments(testCase.tool, testCase.arguments),
        `${testCase.tool}: ${JSON.stringify(testCase.arguments)}`,
      ).toBe(testCase.valid);
    }
  });

  it('validates the exact session step shape and requires a digest for writes only', () => {
    const write = {
      id: 'a'.repeat(32),
      revision: 'b'.repeat(32),
      seconds: 3,
      kind: 'session_v1',
      name: 'write_serial',
      arguments: { text: 'go', newline: false },
      class: 'write',
      args_digest: 'a'.repeat(64),
    };
    const read = {
      id: 'c'.repeat(32),
      revision: 'd'.repeat(32),
      seconds: 3,
      kind: 'session_v1',
      name: 'read_serial',
      arguments: { max_chars: 100 },
      class: 'read',
    };
    expect(validSessionStep(write)).toBe(true);
    expect(validSessionStep(read)).toBe(true);
    expect(validSessionStep({ ...write, args_digest: 'bad' })).toBe(false);
    expect(validSessionStep({ ...write, extra: true })).toBe(false);
    expect(validSessionStep({ ...read, args_digest: 'a'.repeat(64) })).toBe(false);
    expect(validSessionStep({ ...read, class: 'write' })).toBe(false);
  });

  it('dispatches only validated steps and returns complete bounded JSON on success', async () => {
    const executeAssistantTool = vi
      .fn()
      .mockResolvedValue({ ok: true, data: { serial: 'ready', truncated: false } });
    vi.doMock('../components/assistant/assistantTools', () => ({ executeAssistantTool }));
    const step = {
      id: 'e'.repeat(32),
      revision: 'f'.repeat(32),
      seconds: 3,
      kind: 'session_v1',
      name: 'read_serial',
      arguments: { max_chars: 50 },
      class: 'read',
    };
    const result = await runAssistantBrowserSession(step, () => true, new AbortController().signal);
    expect(result).toEqual({ ok: true, data_json: '{"serial":"ready","truncated":false}' });
    expect(executeAssistantTool).toHaveBeenCalledWith('read_serial', '{"max_chars":50}');

    executeAssistantTool.mockClear();
    const invalid = await runAssistantBrowserSession(
      { ...step, name: 'unknown' },
      () => true,
      new AbortController().signal,
    );
    expect(invalid.ok).toBe(false);
    expect(executeAssistantTool).not.toHaveBeenCalled();
  });

  it('never dispatches a session write unless this exact call is confirmed', async () => {
    const executeAssistantTool = vi.fn();
    vi.doMock('../components/assistant/assistantTools', () => ({ executeAssistantTool }));
    const step = {
      id: 'a'.repeat(32), revision: 'b'.repeat(32), seconds: 3, kind: 'session_v1',
      name: 'write_serial', arguments: { text: 'go' }, class: 'write', args_digest: 'c'.repeat(64),
    };
    const unconfirmed = await runAssistantBrowserSession(step, () => true, new AbortController().signal);
    expect(unconfirmed).toMatchObject({ ok: false, error: expect.stringContaining('not been confirmed') });
    expect(executeAssistantTool).not.toHaveBeenCalled();
  });

  it('refuses dispatch when the source changes or the operation is aborted', async () => {
    const executeAssistantTool = vi.fn();
    vi.doMock('../components/assistant/assistantTools', () => ({ executeAssistantTool }));
    const step = {
      id: 'a'.repeat(32),
      revision: 'b'.repeat(32),
      seconds: 3,
      kind: 'session_v1',
      name: 'read_serial',
      arguments: {},
      class: 'read',
    };
    expect(
      (await runAssistantBrowserSession(step, () => false, new AbortController().signal)).ok,
    ).toBe(false);
    const controller = new AbortController();
    controller.abort();
    expect((await runAssistantBrowserSession(step, () => true, controller.signal)).ok).toBe(false);
    expect(executeAssistantTool).not.toHaveBeenCalled();
  });
});
