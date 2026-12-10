/**
 * Identify the electrical inputs of a published solve without serializing
 * arbitrary component properties (which can contain large images or files).
 * Simulator store updates replace property objects, wire endpoints and burnt
 * sets immutably. Geometry and serial output do not alter the electrical deck.
 */
const identities = new WeakMap<object, number>();
let nextIdentity = 1;

function identity(value: object | undefined): number {
  if (!value) return 0;
  let id = identities.get(value);
  if (id === undefined) {
    id = nextIdentity++;
    identities.set(value, id);
  }
  return id;
}

export function circuitReadoutSignature(state: {
  components: ReadonlyArray<{ id: string; metadataId: string; properties: Record<string, unknown> }>;
  wires: ReadonlyArray<{
    id: string;
    start: { componentId: string; pinName: string };
    end: { componentId: string; pinName: string };
  }>;
  boards: ReadonlyArray<{ id: string; boardKind: string; running?: boolean }>;
  burntComponents?: ReadonlySet<string>;
  hydrationSeq?: number;
}): string {
  return JSON.stringify({
    components: state.components.map(({ id, metadataId, properties }) => [id, metadataId, identity(properties)]),
    wires: state.wires.map(({ id, start, end }) => [id, start.componentId, start.pinName, end.componentId, end.pinName]),
    boards: state.boards.map(({ id, boardKind, running }) => [id, boardKind, !!running]),
    burnt: [...(state.burntComponents ?? [])].sort(),
    hydrationSeq: state.hydrationSeq ?? null,
  });
}
