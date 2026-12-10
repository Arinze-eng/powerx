/** @vitest-environment jsdom */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ config: vi.fn(), get: vi.fn(), put: vi.fn() }));
vi.mock('../lib/aiApi', () => ({
  adminApi: {
    config: mocks.config,
    compilerSettings: mocks.get,
    updateCompilerSettings: mocks.put,
  },
  adminLogin: vi.fn(),
  adminSignOut: vi.fn(),
  getAdminToken: () => 'admin-token',
  ApiError: class ApiError extends Error {
    status = 0;
  },
}));
vi.mock('../lib/authApi', () => ({ authApi: { me: async () => ({ user: null }) } }));
vi.mock('../components/admin/UsersPanel', () => ({ UsersPanel: () => null }));
import { AdminPage } from '../pages/AdminPage';

let root: Root;
let container: HTMLDivElement;
const server = { compiler_location: 'server', browser_available: false };
beforeEach(() => {
  vi.resetAllMocks();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  mocks.config.mockResolvedValue({
    settings: {
      model: '',
      system_prompt: '',
      rate_limit_per_minute: 30,
      execution_location: 'browser',
    },
    endpoints: [],
    models: [],
    context_sources: [],
    legacy_model: { model_id: '', in_use: false },
  });
  mocks.get.mockResolvedValue(server);
  mocks.put.mockResolvedValue(server);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

async function render() {
  await act(async () => root.render(createElement(AdminPage)));
}
function card() {
  return Array.from(container.querySelectorAll('form')).find((f) =>
    f.textContent?.includes('ESP32 compiler location'),
  )!;
}
function button(text: string) {
  return Array.from(card().querySelectorAll('button')).find((b) => b.textContent?.includes(text))!;
}
async function click(element: HTMLButtonElement) {
  await act(async () => element.click());
}

it('shows unavailable browser and saves the separate server setting only', async () => {
  await render();
  const form = card();
  const select = form.querySelector('select')!;
  expect(select.value).toBe('server');
  expect(select.querySelector('option[value="browser"]')?.disabled).toBe(true);
  expect(form.textContent).toContain('ESP32 GitHub Actions is not configured');
  await act(async () => {
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  expect(mocks.put).toHaveBeenCalledWith('server');
  expect(container.textContent).toContain('PowerX task execution');
});

it('retries a failed GET and clears the error when it succeeds without writing', async () => {
  mocks.get.mockRejectedValueOnce(new Error('Compiler settings database is unavailable.'));
  await render();
  expect(card().textContent).toContain('Compiler settings database is unavailable.');
  expect(card().querySelector('select')).toBeNull();
  expect(mocks.put).not.toHaveBeenCalled();
  await click(button('Retry loading compiler settings'));
  expect(mocks.get).toHaveBeenCalledTimes(2);
  expect(mocks.put).not.toHaveBeenCalled();
  expect(card().querySelector('select')?.value).toBe('server');
  expect(card().querySelector('[role="alert"]')).toBeNull();
});

it('explicitly restores server when a stored browser setting makes GET fail, including PUT errors', async () => {
  mocks.get.mockRejectedValueOnce(
    new Error('Stored browser compiler setting is not available in this build.'),
  );
  mocks.put.mockRejectedValueOnce(new Error('Database unavailable'));
  await render();
  expect(card().textContent).toContain('current compiler setting could not be read');
  expect(mocks.put).not.toHaveBeenCalled();
  await click(button('Restore server compiler setting'));
  expect(mocks.put).toHaveBeenCalledWith('server');
  expect(card().textContent).toContain('Database unavailable');
  expect(card().querySelector('select')).toBeNull();
  await click(button('Restore server compiler setting'));
  expect(mocks.put).toHaveBeenCalledTimes(2);
  expect(card().querySelector('select')?.value).toBe('server');
  expect(card().querySelector('[role="alert"]')).toBeNull();
});

it('never enables browser when this build lacks the browser compiler, even if stored', async () => {
  mocks.get.mockResolvedValueOnce({ compiler_location: 'browser', browser_available: false });
  await render();
  const select = card().querySelector('select')!;
  expect(select.value).toBe('browser');
  expect(select.querySelector('option[value="browser"]')?.disabled).toBe(true);
  expect(card().textContent).toContain('GitHub Actions is selected but not configured');
  expect(button('Save compiler setting').disabled).toBe(true);
  await act(async () => {
    card().dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  });
  expect(mocks.put).not.toHaveBeenCalled();
  await act(async () => {
    select.value = 'server';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await click(button('Save compiler setting'));
  expect(mocks.put).toHaveBeenCalledWith('server');
  expect(card().querySelector('select')?.value).toBe('server');
});

it('keeps retry available after repeated failed reads and does not write', async () => {
  mocks.get.mockRejectedValue(new Error('Read failed'));
  await render();
  await click(button('Retry loading compiler settings'));
  expect(mocks.get).toHaveBeenCalledTimes(2);
  expect(card().textContent).toContain('Read failed');
  expect(button('Retry loading compiler settings').disabled).toBe(false);
  expect(mocks.put).not.toHaveBeenCalled();
});

it('disables both recovery actions while a restore is pending', async () => {
  mocks.get.mockRejectedValueOnce(new Error('Read failed'));
  let resolve!: (value: typeof server) => void;
  mocks.put.mockReturnValueOnce(
    new Promise((r) => {
      resolve = r;
    }),
  );
  await render();
  await click(button('Restore server compiler setting'));
  expect(button('Retry loading compiler settings').disabled).toBe(true);
  expect(button('Saving').disabled).toBe(true);
  await act(async () => resolve(server));
  expect(card().querySelector('select')?.value).toBe('server');
});

it('enables browser and saves it only when this build provides the browser compiler', async () => {
  mocks.get.mockResolvedValue({ compiler_location: 'server', browser_available: true });
  mocks.put.mockResolvedValueOnce({ compiler_location: 'browser', browser_available: true });
  await render();
  const select = card().querySelector('select')!;
  expect(select.querySelector<HTMLOptionElement>('option[value="browser"]')?.disabled).toBe(false);
  expect(card().textContent).toContain('ESP32 GitHub Actions is configured');
  await act(async () => {
    select.value = 'browser';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await click(button('Save compiler setting'));
  expect(mocks.put).toHaveBeenCalledWith('browser');
  expect(card().querySelector('select')?.value).toBe('browser');
});


it('reports Raspberry Pi Actions configuration without enabling the ESP32 runner', async () => {
  mocks.get.mockResolvedValue({ ...server, raspberry_pi_actions_configured: true });
  await render();
  expect(card().textContent).toContain('Raspberry Pi uses its own GitHub Actions workflow');
  expect(card().querySelector<HTMLOptionElement>('option[value="browser"]')?.disabled).toBe(true);
});
