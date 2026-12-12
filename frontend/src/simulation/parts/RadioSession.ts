/** A single editor workspace's radio rendezvous. Never shared by identity strings. */
export class RadioSession {
  private values = new Map<symbol, unknown>();
  private members = new Set<{ boardId: string | null; reset: () => void; dispose: () => void }>();
  private closed = false;

  get<T>(key: symbol, create: () => T): T {
    if (this.closed) throw new Error('Radio session is closed');
    if (!this.values.has(key)) this.values.set(key, create());
    return this.values.get(key) as T;
  }

  track(boardId: string | null, reset: () => void, dispose: () => void): () => void {
    if (this.closed) {
      dispose();
      return () => {};
    }
    const member = { boardId, reset, dispose };
    this.members.add(member);
    return () => {
      if (this.members.delete(member)) dispose();
    };
  }

  resetBoard(boardId: string): void {
    for (const member of [...this.members]) {
      if (member.boardId !== boardId) continue;
      try {
        member.reset();
      } catch (e) {
        console.error('[radio] reset failed', e);
      }
    }
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    const members = [...this.members];
    this.members.clear();
    this.values.clear();
    for (const member of members) {
      try {
        member.dispose();
      } catch (e) {
        console.error('[radio] cleanup failed', e);
      }
    }
  }
}

export interface RadioAttachment {
  session: RadioSession;
  boardId: string | null;
  isActive?: () => boolean;
}
