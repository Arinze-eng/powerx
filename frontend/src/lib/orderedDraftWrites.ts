/** Serialize writes and deletes per account within this browser tab. */
const pending = new Map<string, Promise<void>>();

export function orderDraftWrite(account: string, task: () => Promise<void>): Promise<void> {
  const previous = pending.get(account) ?? Promise.resolve();
  const current = previous.catch(() => {}).then(task);
  pending.set(account, current);
  void current.finally(() => {
    if (pending.get(account) === current) pending.delete(account);
  }).catch(() => {});
  return current;
}

export async function waitForDraftWrites(account: string): Promise<void> {
  await pending.get(account)?.catch(() => {});
}
