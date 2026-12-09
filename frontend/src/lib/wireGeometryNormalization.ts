import type { Wire } from '../types/wire';

// A transaction is emitted only by the store's explicitly tagged render-settle
// recalculation, immediately around its wire write. It is not a generic timer
// or store-change notification. Observers must still validate both snapshots.
type Observer = () => ((writtenWiresJson: string) => void) | undefined;
const observers = new Set<Observer>();

export function observeWireGeometryNormalization(observer: Observer): () => void {
  observers.add(observer);
  return () => { observers.delete(observer); };
}

export function beginWireGeometryNormalization(): ((writtenWiresJson: string) => void) | null {
  const finishers: Array<(writtenWiresJson: string) => void> = [];
  for (const observer of observers) {
    try {
      const finish = observer();
      if (finish) finishers.push(finish);
    } catch { /* An observer must not break wire rendering. */ }
  }
  if (finishers.length === 0) return null;
  return (writtenWiresJson) => {
    for (const finish of finishers) {
      try { finish(writtenWiresJson); } catch { /* Fail closed. */ }
    }
  };
}

/** Compare complete snapshots, allowing render-cache endpoints and system-owned routes. */
export function isOnlyAutoWireGeometryChange(before: string, after: string): boolean {
  try {
    const a = JSON.parse(before);
    const b = JSON.parse(after);
    if (typeof a.wires_json !== 'string' || typeof b.wires_json !== 'string') return false;
    const oldWires: Wire[] = JSON.parse(a.wires_json);
    const newWires: Wire[] = JSON.parse(b.wires_json);
    if (!Array.isArray(oldWires) || !Array.isArray(newWires) || oldWires.length !== newWires.length) return false;
    for (let i = 0; i < oldWires.length; i++) {
      const oldWire = oldWires[i];
      const newWire = newWires[i];
      if (JSON.stringify(oldWire) === JSON.stringify(newWire)) continue;
      if (!oldWire.start || !oldWire.end || !newWire.start || !newWire.end) return false;
      // Endpoint positions are render caches on every wire. Only system-owned
      // auto routes may also have waypoints normalized; hand routes must keep
      // their exact authored waypoints and every other property unchanged.
      const isAuto = oldWire.autoRouted === true && newWire.autoRouted === true;
      const restored = {
        ...newWire,
        start: { ...newWire.start, x: oldWire.start.x, y: oldWire.start.y },
        end: { ...newWire.end, x: oldWire.end.x, y: oldWire.end.y },
        ...(isAuto ? { waypoints: oldWire.waypoints } : {}),
      };
      if (JSON.stringify(restored) !== JSON.stringify(oldWire)) return false;
    }
    b.wires_json = a.wires_json;
    return JSON.stringify(a) === JSON.stringify(b);
  } catch { return false; }
}

export interface GeometrySyncContext {
  draft: object | null;
  loaded: { draft: object; version: number; exampleId: string | null } | null;
  owner: string | null;
  token: string | null;
  version: number;
  liveVersion: number | null;
  projectId: string | null;
  originProjectId: string | null;
  exampleId: string | null;
  recovering: boolean;
  running: boolean;
  expected: string;
  fingerprint: string;
}

export function isGeometrySyncContextSafe(c: GeometrySyncContext): boolean {
  return !!c.loaded && !!c.draft && c.loaded.draft === c.draft && !!c.owner && c.token === c.owner &&
    c.version === c.loaded.version && c.liveVersion === c.loaded.version &&
    c.projectId === c.originProjectId && c.exampleId === c.loaded.exampleId && !c.recovering && !c.running;
}

export function canRebaseGeometry(
  before: GeometrySyncContext, after: GeometrySyncContext, actualWiresJson: string, writtenWiresJson: string,
): boolean {
  return isGeometrySyncContextSafe(before) && isGeometrySyncContextSafe(after) &&
    before.loaded === after.loaded && before.draft === after.draft && before.owner === after.owner &&
    before.expected === before.fingerprint && after.expected === before.expected &&
    actualWiresJson === writtenWiresJson && isOnlyAutoWireGeometryChange(before.fingerprint, after.fingerprint);
}
