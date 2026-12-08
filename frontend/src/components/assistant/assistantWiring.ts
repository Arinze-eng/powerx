export interface WiringEndpoint {
  componentId: string;
  pinName: string;
}

export interface WiringLike {
  start: WiringEndpoint;
  end: WiringEndpoint;
}

export interface WiringPart {
  id: string;
  type: string;
  pins: readonly string[];
}

export interface WiringBoard {
  id: string;
  type: string;
}

/**
 * Compare the live pin inventory with wire endpoints. This is a diagnostic,
 * not a rule that every pin must be connected: unused GPIOs, NC pins and spare
 * IC inputs are normal. The assistant uses the report to identify missing
 * circuit connections in context.
 */
export function auditWiring(
  parts: readonly WiringPart[],
  boards: readonly WiringBoard[],
  wires: readonly WiringLike[],
) {
  const connected = new Map<string, Set<string>>();
  const ensure = (id: string) => {
    let pins = connected.get(id);
    if (!pins) connected.set(id, (pins = new Set()));
    return pins;
  };

  for (const wire of wires) {
    ensure(wire.start.componentId).add(wire.start.pinName);
    ensure(wire.end.componentId).add(wire.end.pinName);
  }

  const auditedParts = parts.map((part) => {
    const used = connected.get(part.id) ?? new Set<string>();
    const wiredPins = part.pins.filter((pin) => used.has(pin));
    const unwiredPins = part.pins.filter((pin) => !used.has(pin));
    return {
      id: part.id,
      type: part.type,
      pin_metadata_available: part.pins.length > 0,
      connected: used.size > 0,
      wired_pins: wiredPins,
      unwired_pins: unwiredPins,
    };
  });

  return {
    summary: {
      parts: parts.length,
      boards: boards.length,
      wires: wires.length,
      parts_with_no_wires: auditedParts.filter((part) => !part.connected).length,
    },
    unconnected_parts: auditedParts.filter((part) => !part.connected),
    parts: auditedParts,
    boards: boards.map((board) => ({
      id: board.id,
      type: board.type,
      wired_pins: [...(connected.get(board.id) ?? new Set<string>())],
    })),
  };
}

/**
 * Identify newly-placed wireable parts that have no wire at all. Used as a
 * bounded final guard: if the model tries to finish with one of these still
 * isolated, the assistant gets another opportunity to connect it.
 */
export function newlyUnwiredPartIds(
  initialPartIds: ReadonlySet<string>,
  currentPartIds: readonly string[],
  wireablePartIds: ReadonlySet<string>,
  wires: readonly WiringLike[],
): string[] {
  const connected = new Set<string>();
  for (const wire of wires) {
    connected.add(wire.start.componentId);
    connected.add(wire.end.componentId);
  }
  return currentPartIds.filter(
    (id) => !initialPartIds.has(id) && wireablePartIds.has(id) && !connected.has(id),
  );
}
