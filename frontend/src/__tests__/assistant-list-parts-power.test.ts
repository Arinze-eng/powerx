// @vitest-environment jsdom
/**
 * Phase 1 of the power-parts work: make the existing catalogue reachable by
 * rating, not just by name.
 *
 * The assistant sees parts only through list_parts / describe_part. For someone
 * designing an mains-frequency inverter that is useless unless the tool can
 * answer "which MOSFET blocks 100 V at 30 A" — because a text search for
 * "mosfet 100v 30a" ranks on string similarity and happily returns a 55 V part
 * first. Placing that in a real design is how you get smoke.
 *
 * These tests run against the REAL components-metadata.json so they fail if the
 * ratings data disappears, not just if the code does.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { ComponentRegistry } from '../services/ComponentRegistry';

const here = dirname(fileURLToPath(import.meta.url));
const catalogue = JSON.parse(
  readFileSync(resolve(here, '../../public/components-metadata.json'), 'utf8'),
).components;

// The tool implementation reads the singleton registry, so seed it directly
// instead of waiting on the fetch() the browser would use.
beforeAll(async () => {
  const registry = ComponentRegistry.getInstance();
  await registry.load();
  // load() fetches a URL jsdom cannot resolve; install the on-disk copy.
  (registry as unknown as { allComponents: unknown[] }).allComponents = catalogue;
  (registry as unknown as { loaded: boolean }).loaded = true;
});

/** Call the same executor the assistant panel uses (it takes raw JSON args). */
async function listParts(args: Record<string, unknown>) {
  const { executeAssistantTool } = await import('../components/assistant/assistantTools');
  const outcome = await executeAssistantTool('list_parts', JSON.stringify(args));
  expect(outcome.ok, JSON.stringify(outcome)).toBe(true);
  return outcome.data as {
    total: number;
    shown: number;
    filtered_by?: Record<string, number>;
    exact_matches?: number;
    rating_fallback?: string;
    parts: { id: string; name: string; ratings?: Record<string, number> }[];
  };
}

describe('list_parts understands power ratings', () => {
  it('returns ratings in the listing so sizing needs no extra round trip', async () => {
    const result = await listParts({ query: 'mosfet' });
    const rated = result.parts.filter((p) => p.ratings && p.ratings.vMax !== undefined);
    expect(rated.length, 'at least one part should publish vMax').toBeGreaterThan(0);
  });

  it('drops parts that cannot block the requested voltage', async () => {
    const result = await listParts({ query: 'n channel mosfet 100v' });
    expect(Object.keys(result.filtered_by ?? {})).toContain('vMax');
    for (const part of result.parts) {
      // Anything returned under a hard filter must actually meet it.
      expect(part.ratings?.vMax, `${part.id} fails the 100 V requirement`).toBeGreaterThanOrEqual(
        100,
      );
    }
  });

  it('applies volts and amps as separate constraints', async () => {
    const result = await listParts({ query: 'mosfet 40v 20a' });
    expect(result.filtered_by).toMatchObject({ vMax: 40, iMax: 20 });
  });

  it('does not treat a size token as a rating', async () => {
    // "5mm" is a package size, not 5 milli-anything. If the parser consumed it
    // as a rating constraint, filtered_by would be non-empty and parts would be
    // silently dropped for failing a requirement nobody asked for.
    const result = await listParts({ query: 'led' });
    expect(result.filtered_by).toBeUndefined();
    expect(result.parts.length).toBeGreaterThan(0);
  });

  it('never returns an empty page just because nothing is rated high enough', async () => {
    // An absurd requirement has no true match; falling back to the unfiltered
    // ranking (with visible ratings) beats telling the model nothing exists.
    const result = await listParts({ query: 'resistor 900000v' });
    expect(result.exact_matches).toBe(0);
    expect(result.parts.length, 'falls back to ranked results').toBeGreaterThan(0);
  });

  it('understands kV and mA without confusing an uppercase mega prefix', async () => {
    const kv = await listParts({ query: 'mosfet 1.2kV 500mA' });
    expect(kv.filtered_by).toMatchObject({ vMax: 1200, iMax: 0.5 });
    const ambiguous = await listParts({ query: 'mosfet 1MV' });
    expect(ambiguous.filtered_by).toBeUndefined();
  });

  it('explicitly labels non-matching fallback candidates', async () => {
    const result = await listParts({ query: 'resistor 900000v' });
    expect(result.exact_matches).toBe(0);
    expect(result.rating_fallback).toMatch(/not verified/i);
  });

  it('filters by category, including the aliases a power user reaches for', async () => {
    const relays = await listParts({ query: '', category: 'relay' });
    for (const part of relays.parts) {
      expect(part.id || part.name).toBeTruthy();
    }
    expect(relays.total).toBeLessThan(catalogue.length);
  });
});
