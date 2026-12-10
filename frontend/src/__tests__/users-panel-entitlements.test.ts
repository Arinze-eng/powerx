/** @vitest-environment jsdom */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const m = vi.hoisted(() => ({ users: vi.fn(), payments: vi.fn(), daily: vi.fn(), reveals: vi.fn(), grant: vi.fn(), revoke: vi.fn(), bulk: vi.fn() }));
vi.mock('../lib/authApi', () => ({ authApi: { adminUsers: m.users, adminReveals: m.reveals }, AuthError: class AuthError extends Error {} }));
vi.mock('../lib/creditsApi', () => ({ creditsApi: { adminPayments: m.payments, adminGetDailyFree: m.daily, adminGrantEntitlement: m.grant, adminRevokeEntitlement: m.revoke, adminSetAllEsp32: m.bulk } }));
import { UsersPanel } from '../components/admin/UsersPanel';

const user = { id: 'u1', name: 'User', email: 'user@example.test', phone: '', role: 'user', blocked: false, lastSeen: null, createdAt: null, recoveryConfirmed: true, credits: 0, esp32CompileAccess: false, esp32CompileExpiresAt: null };
const viewer = { ...user, id: 'admin', recoveryCodeConfirmed: true, role: 'admin' as const };
const response = (u: Omit<typeof user, 'esp32CompileExpiresAt'> & { esp32CompileExpiresAt: string | null } = user) => ({ users: [u], stats: { total: 1, blocked: 0, active7: 0 } });
let root: Root;
let container: HTMLDivElement;
const button = (text: string) => Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes(text))!;
async function click(text: string) { await act(async () => button(text).click()); }
beforeEach(() => {
  vi.resetAllMocks(); vi.spyOn(window, 'confirm').mockReturnValue(true); Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  m.users.mockResolvedValue(response()); m.payments.mockResolvedValue({ payments: [] });
  m.daily.mockResolvedValue({ dailyFreeCredits: 0 }); m.reveals.mockResolvedValue({ reveals: [] });
  container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });
async function render() {
  await act(async () => { root.render(createElement(UsersPanel, { viewer })); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
}
const active = { active: true, expiresAt: '2030-01-01T00:00:00Z', source: 'admin' };
const inactive = { active: false, expiresAt: null, source: null };

it('updates grants and revocations from verified responses and refreshes from server', async () => {
  m.grant.mockResolvedValue({ entitlements: { esp32_compile: active } });
  m.revoke.mockResolvedValue({ entitlements: { esp32_compile: inactive } });
  await render();
  await click('ESP32 · Grant');
  expect(m.grant).toHaveBeenCalledWith('u1', 'esp32_compile', expect.any(String));
  expect(container.textContent).toContain('ESP32 compile access is active');
  expect(container.textContent).not.toContain('Granted 30 days');
  expect(button('ESP32 · Revoke')).toBeTruthy();
  await click('ESP32 · Revoke');
  expect(container.textContent).toContain('Revoked ESP32');
  expect(button('ESP32 · Grant')).toBeTruthy();
  m.users.mockResolvedValue(response({ ...user, esp32CompileAccess: true, esp32CompileExpiresAt: active.expiresAt }));
  await click('Refresh');
  expect(button('ESP32 · Revoke')).toBeTruthy();
});

it('does not report success or change state for an incomplete or contradictory response', async () => {
  m.grant.mockResolvedValueOnce({ entitlements: {} }).mockResolvedValueOnce({ entitlements: { esp32_compile: inactive } });
  await render();
  await click('ESP32 · Grant');
  expect(container.textContent).toContain('Could not verify ESP32 compile access');
  expect(container.textContent).not.toContain('Granted 30 days');
  expect(button('ESP32 · Grant')).toBeTruthy();
  await click('ESP32 · Grant');
  expect(container.textContent).toContain('Could not verify ESP32 compile access');
  expect(button('ESP32 · Grant')).toBeTruthy();
});

it('does not let a stale list request overwrite a completed grant', async () => {
  m.grant.mockResolvedValue({ entitlements: { esp32_compile: active } });
  await render();
  let resolve!: (value: ReturnType<typeof response>) => void;
  m.users.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
  await click('Refresh');
  await click('ESP32 · Grant');
  await act(async () => resolve(response()));
  expect(button('ESP32 · Revoke')).toBeTruthy();
  m.users.mockResolvedValue(response());
  await click('Refresh');
  expect(button('ESP32 · Grant')).toBeTruthy();
});


it('confirms bulk actions, reports results and refreshes all visible users', async () => {
  m.bulk.mockResolvedValue({ changed: 12 });
  await render();
  await click('Allow all');
  expect(m.bulk).toHaveBeenCalledWith(true);
  expect(container.textContent).toContain('Updated 12 account records');
  expect(m.users).toHaveBeenCalledTimes(2);
  await click('Suspend all');
  expect(window.confirm).toHaveBeenLastCalledWith(expect.stringContaining('including paid users'));
  expect(m.bulk).toHaveBeenLastCalledWith(false);
});

it('does not call bulk API after cancellation and surfaces failures', async () => {
  vi.mocked(window.confirm).mockReturnValueOnce(false);
  m.bulk.mockRejectedValue(new Error('Unavailable'));
  await render();
  await click('Suspend all');
  expect(m.bulk).not.toHaveBeenCalled();
  await click('Allow all');
  expect(container.textContent).toContain('Unavailable');
});


it('does not promise 30 days when an individual grant restores a short paid entitlement', async () => {
  m.grant.mockResolvedValue({ entitlements: { esp32_compile: { active: true, expiresAt: '2030-01-02T00:00:00Z', source: 'payment' } } });
  await render();
  await click('ESP32 · Grant');
  expect(container.textContent).toContain('ESP32 compile access is active');
  expect(container.textContent).not.toContain('Granted 30 days');
});


it('refreshes access after a bulk grant even if payment history fails', async () => {
  m.bulk.mockResolvedValue({ changed: 1 });
  await render();
  m.payments.mockRejectedValue(new Error('Payments unavailable'));
  m.users.mockResolvedValue(response({ ...user, esp32CompileAccess: true, esp32CompileExpiresAt: active.expiresAt }));
  await click('Allow all');
  expect(button('ESP32 · Revoke')).toBeTruthy();
  expect(container.textContent).toContain('Updated 1 account record');
  expect(container.textContent).not.toContain('Could not load users');
});

it('distinguishes a committed bulk update from a failed list refresh', async () => {
  m.bulk.mockResolvedValue({ changed: 0 });
  await render();
  m.users.mockRejectedValue(new Error('Users unavailable'));
  await click('Allow all');
  expect(container.textContent).toContain('Updated 0 account records');
  expect(container.textContent).toContain('Could not refresh the user list');
});
