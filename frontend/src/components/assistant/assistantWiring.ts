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
  /** Explicit electrical contract supplied by the component registry when available. */
  requiredPins?: readonly string[];
  optionalPins?: readonly string[];
  ncPins?: readonly string[];
  powerPins?: readonly string[];
  groundPins?: readonly string[];
}

export interface WiringBoard {
  id: string;
  type: string;
  /** Boards may omit this in older callers; omitted metadata is not treated as invalid. */
  pins?: readonly string[];
}

export interface WiringPinReport {
  id: string;
  type: string;
  pin_metadata_available: boolean;
  connected: boolean;
  wired_pins: string[];
  unwired_pins: string[];
  required_pins: string[];
  missing_required_pins: string[];
  optional_pins: string[];
  nc_pins: string[];
  power_pins: string[];
  ground_pins: string[];
}

const NC_RE = /^(?:NC|N\.C\.?)(?:[._-]\d+)?$/i;
const POWER_RE =
  /^(?:VCC|VDD|VSS|VIN|VOUT|VM|VBAT|VBUS|3V3|5V|12V|24V|48V|V\+|V-?|\+?BATT(?:ERY)?[+-]?|\+|-)$/i;
const GROUND_RE = /^(?:GND|GROUND|0V|VSS|COM|B-|BAT-|V-)(?:[._-]\d+)?$/i;

// Functional pins that the generic IC-name heuristic cannot infer reliably.
const POWER_IC_PIN_CONTRACTS: Record<
  string,
  { required: string[]; power: string[]; ground: string[] }
> = {
  'ic-lm317': { required: ['IN', 'OUT', 'ADJ'], power: ['IN'], ground: [] },
  'ic-ina180a1': { required: ['IN+', 'IN-', 'VS', 'OUT', 'GND'], power: ['VS'], ground: ['GND'] },
  'ic-tps22919': { required: ['VIN', 'VOUT', 'ON', 'GND'], power: ['VIN'], ground: ['GND'] },
  'ic-mcp100-300': { required: ['VDD', 'VSS', 'RESET'], power: ['VDD'], ground: ['VSS'] },
  'ic-icl7660': {
    required: ['V+', 'VOUT', 'GND', 'CAP+', 'CAP-'],
    power: ['V+'],
    ground: ['GND'],
  },
};

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function endpointKey(endpoint: WiringEndpoint): string {
  return `${endpoint.componentId}\u0000${endpoint.pinName}`;
}

function wireKey(wire: WiringLike): string {
  const a = endpointKey(wire.start);
  const b = endpointKey(wire.end);
  return a < b ? `${a}\u0001${b}` : `${b}\u0001${a}`;
}

/**
 * Conservative defaults for live component metadata. The executor can override these
 * with registry-specific contracts. We require every pin on small passives and explicit
 * power/return pins on larger modules, while leaving GPIOs and optional signal pins as
 * review items rather than false blocking errors.
 */
export function inferPinContract(type: string, pins: readonly string[]) {
  const normalizedType = type.toLowerCase();
  const ncPins = pins.filter((pin) => NC_RE.test(pin));
  const contract = Object.prototype.hasOwnProperty.call(POWER_IC_PIN_CONTRACTS, normalizedType)
    ? POWER_IC_PIN_CONTRACTS[normalizedType]
    : undefined;
  if (contract) {
    const requiredPins = pins.filter((pin) => contract.required.includes(pin));
    return {
      requiredPins,
      ncPins,
      optionalPins: pins.filter((pin) => !requiredPins.includes(pin)),
      powerPins: pins.filter((pin) => contract.power.includes(pin)),
      groundPins: pins.filter((pin) => contract.ground.includes(pin)),
    };
  }
  const powerPins = pins.filter((pin) => POWER_RE.test(pin) && !GROUND_RE.test(pin));
  const groundPins = pins.filter((pin) => GROUND_RE.test(pin));
  const optionalPins = pins.filter(
    (pin) =>
      NC_RE.test(pin) ||
      /^(?:INT|IRQ|STAT|PROG|AREF|RESET|EN|ENABLE|SENSE|FAULT)(?:[._-]\d+)?$/i.test(pin),
  );
  const nonNcPins = pins.filter((pin) => !ncPins.includes(pin));
  const passiveLike =
    pins.length <= 4 ||
    /(?:resistor|capacitor|inductor|diode|led|fuse|battery|solar|transformer|motor|switch|button|relay|shunt|thermistor)/i.test(
      normalizedType,
    );

  let requiredPins: string[];
  if (passiveLike) {
    requiredPins = nonNcPins.filter((pin) => !optionalPins.includes(pin));
  } else {
    // Power and return pins are never optional. For common sensor/module buses,
    // require the actual data pins too; interrupt/status pins remain optional.
    const signalPins = pins.filter((pin) =>
      /^(?:SDA|SCL|SCK|MOSI|MISO|CS|RX|TX|OUT|AO|DO|SIG|IN|GATE|D|S|SOURCE|DRAIN|A|K|ANODE|CATHODE|HIN|LIN|HO|LO|COM|NO|NC)$/i.test(
        pin,
      ),
    );
    requiredPins = unique([...powerPins, ...groundPins, ...signalPins]).filter(
      (pin) => !optionalPins.includes(pin) && !ncPins.includes(pin),
    );
  }

  return { requiredPins, optionalPins, ncPins, powerPins, groundPins };
}

/**
 * Compare the live pin inventory with wire endpoints. This is intentionally stricter
 * than a simple "has any wire" check: invalid endpoints, duplicate wires, missing
 * required pins, and incomplete power/return paths are explicit blockers. Unused GPIOs,
 * NC pins, and documented optional/spare pins remain non-blocking review items.
 */
export function auditWiring(
  parts: readonly WiringPart[],
  boards: readonly WiringBoard[],
  wires: readonly WiringLike[],
) {
  const connected = new Map<string, Set<string>>();
  const endpointCounts = new Map<string, number>();
  const knownPins = new Map<string, Set<string> | undefined>();
  for (const part of parts) knownPins.set(part.id, new Set(part.pins));
  for (const board of boards) knownPins.set(board.id, board.pins ? new Set(board.pins) : undefined);

  const ensure = (id: string) => {
    let pins = connected.get(id);
    if (!pins) connected.set(id, (pins = new Set()));
    return pins;
  };

  const invalid_endpoints: Array<Record<string, unknown>> = [];
  for (const wire of wires) {
    for (const endpoint of [wire.start, wire.end]) {
      ensure(endpoint.componentId).add(endpoint.pinName);
      const key = endpointKey(endpoint);
      endpointCounts.set(key, (endpointCounts.get(key) ?? 0) + 1);
      const pinSet = knownPins.get(endpoint.componentId);
      const reason = !knownPins.has(endpoint.componentId)
        ? 'unknown_component'
        : pinSet && !pinSet.has(endpoint.pinName)
          ? 'unknown_pin'
          : undefined;
      if (reason) invalid_endpoints.push({ ...endpoint, reason });
    }
  }

  const duplicate_wires: Array<Record<string, unknown>> = [];
  const seenWires = new Set<string>();
  for (const wire of wires) {
    const key = wireKey(wire);
    if (seenWires.has(key)) duplicate_wires.push({ ...wire, reason: 'duplicate_wire' });
    else seenWires.add(key);
  }

  const multi_wired_pins = [...endpointCounts.entries()]
    .filter(([, count]) => count > 1)
    .map(([key, count]) => {
      const [componentId, pinName] = key.split('\u0000');
      return { component_id: componentId, pin: pinName, wire_count: count };
    });

  const auditedParts: WiringPinReport[] = parts.map((part) => {
    const used = connected.get(part.id) ?? new Set<string>();
    const inferred = inferPinContract(part.type, part.pins);
    const requiredPins = unique(part.requiredPins ?? inferred.requiredPins).filter((pin) =>
      part.pins.includes(pin),
    );
    const optionalPins = unique(part.optionalPins ?? inferred.optionalPins).filter((pin) =>
      part.pins.includes(pin),
    );
    const ncPins = unique(part.ncPins ?? inferred.ncPins).filter((pin) => part.pins.includes(pin));
    const powerPins = unique(part.powerPins ?? inferred.powerPins).filter((pin) =>
      part.pins.includes(pin),
    );
    const groundPins = unique(part.groundPins ?? inferred.groundPins).filter((pin) =>
      part.pins.includes(pin),
    );
    const wiredPins = part.pins.filter((pin) => used.has(pin));
    const unwiredPins = part.pins.filter((pin) => !used.has(pin));
    return {
      id: part.id,
      type: part.type,
      pin_metadata_available: part.pins.length > 0,
      connected: used.size > 0,
      wired_pins: wiredPins,
      unwired_pins: unwiredPins,
      required_pins: requiredPins,
      missing_required_pins: requiredPins.filter((pin) => !used.has(pin)),
      optional_pins: optionalPins,
      nc_pins: ncPins,
      power_pins: powerPins,
      ground_pins: groundPins,
    };
  });

  const auditedBoards = boards.map((board) => ({
    id: board.id,
    type: board.type,
    pin_metadata_available: Boolean(board.pins?.length),
    wired_pins: [...(connected.get(board.id) ?? new Set<string>())].filter(
      (pin) => !board.pins || board.pins.includes(pin),
    ),
    unwired_pins:
      board.pins?.filter((pin) => !(connected.get(board.id) ?? new Set()).has(pin)) ?? [],
  }));
  const missingRequired = auditedParts.filter((part) => part.missing_required_pins.length > 0);
  const powerPathGaps = auditedParts
    .filter((part) => part.power_pins.length > 0 && part.ground_pins.length > 0)
    .filter(
      (part) =>
        part.power_pins.some((pin) => !part.wired_pins.includes(pin)) ||
        part.ground_pins.some((pin) => !part.wired_pins.includes(pin)),
    )
    .map((part) => ({
      component_id: part.id,
      type: part.type,
      missing_power_pins: part.missing_required_pins.filter((pin) => part.power_pins.includes(pin)),
      missing_ground_pins: part.missing_required_pins.filter((pin) =>
        part.ground_pins.includes(pin),
      ),
      message: 'Power and return/ground connections must both be present for this component.',
    }));

  const blockers = [
    ...invalid_endpoints.map((item) => ({ kind: 'invalid_endpoint', ...item })),
    ...duplicate_wires.map((item) => ({ kind: 'duplicate_wire', ...item })),
    ...missingRequired.flatMap((part) =>
      part.missing_required_pins.map((pin) => ({
        kind: 'missing_required_pin',
        component_id: part.id,
        type: part.type,
        pin,
      })),
    ),
  ];

  return {
    summary: {
      parts: parts.length,
      boards: boards.length,
      wires: wires.length,
      parts_with_no_wires: auditedParts.filter((part) => !part.connected).length,
      missing_required_connections: blockers.filter((item) => item.kind === 'missing_required_pin')
        .length,
      invalid_endpoints: invalid_endpoints.length,
      duplicate_wires: duplicate_wires.length,
      blocking_issues: blockers.length,
    },
    complete: blockers.length === 0,
    blockers,
    warnings: [
      ...multi_wired_pins.map((item) => ({
        kind: 'multiple_wires_on_pin',
        ...item,
        message:
          'Multiple wires on a pin can be intentional for shared rails; verify the net is intended.',
      })),
      ...auditedParts.flatMap((part) =>
        part.unwired_pins
          .filter((pin) => !part.missing_required_pins.includes(pin) && !part.nc_pins.includes(pin))
          .map((pin) => ({
            kind: 'unwired_optional_or_signal_pin',
            component_id: part.id,
            type: part.type,
            pin,
            message:
              'Review this unwired pin against the circuit intent; do not connect it merely to silence the audit.',
          })),
      ),
    ],
    power_path_gaps: powerPathGaps,
    invalid_endpoints,
    duplicate_wires,
    multi_wired_pins,
    unconnected_parts: auditedParts.filter((part) => !part.connected),
    parts: auditedParts,
    boards: auditedBoards,
  };
}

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

/** Paginate all audit arrays without changing the full-circuit summary or
 * completeness. Never split JSON strings or silently present a partial audit
 * as complete. The cap leaves headroom for JSON escaping and server limits. */
export function pageWiringAudit(
  audit: ReturnType<typeof auditWiring>,
  section: string = 'all',
  offset = 0,
  limit = 20,
) {
  const sections = [
    'blockers',
    'warnings',
    'power_path_gaps',
    'invalid_endpoints',
    'duplicate_wires',
    'multi_wired_pins',
    'unconnected_parts',
    'parts',
    'boards',
  ] as const;
  if (section !== 'all' && !sections.includes(section as (typeof sections)[number]))
    throw new Error('Unknown audit section.');
  if (section === 'all' && offset !== 0) throw new Error('Choose one audit section to use offset.');
  if (
    !Number.isInteger(offset) ||
    offset < 0 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100
  )
    throw new Error('Audit offset must be nonnegative and limit must be 1–100.');
  const out: Record<string, unknown> = {
    summary: audit.summary,
    complete: audit.complete,
    note: 'Full-circuit summary; arrays are paginated. Fetch all blocker pages before claiming an audit is complete.',
  };
  const pages: Record<
    string,
    {
      offset: number;
      total: number;
      returned: number;
      next_offset: number | null;
      oversized_item: boolean;
    }
  > = {};
  let budget = 40_000;
  for (const key of sections) {
    const values = audit[key];
    const start = section === key ? offset : 0;
    const selected = section === 'all' || section === key;
    const page: unknown[] = [];
    if (selected) {
      for (const item of values.slice(start, start + limit)) {
        const size = JSON.stringify(item).length + 1;
        if (size > budget) break;
        page.push(item);
        budget -= size;
      }
      out[key] = page;
    }
    pages[key] = {
      offset: start,
      total: values.length,
      returned: page.length,
      next_offset:
        selected && page.length > 0 && start + page.length < values.length
          ? start + page.length
          : null,
      oversized_item: selected && start < values.length && page.length === 0,
    };
  }
  out.pagination = pages;
  return out;
}
