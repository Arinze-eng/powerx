/** Read already-published solver data. This module never starts a solve. */
import type { ElectricalSnapshot } from '../../store/useElectricalStore';
import { PASSIVE_PRESETS } from './componentToSpice';
import { readSpan } from './waveformStats';

export type LiveMeasurementValue =
  | { available: true; value: number }
  | { available: false; reason: string };
export type LiveMeasurementMode = 'instantaneous' | 'periodic-rms' | 'unavailable';
export interface LivePinMeasurement {
  pin: string;
  net?: string;
  voltage: LiveMeasurementValue;
}
export interface LivePartMeasurement {
  mode: LiveMeasurementMode;
  /** Meaning of the legacy periodic-rms mode, including multi-frequency captures. */
  windowDescription?: string;
  /** SPICE reference node, which may be assigned by the netlist's ground hints. */
  reference: 'SPICE ground (node 0)';
  /** A match checks canvas/deck inputs, not changing MCU pad states. */
  freshness: 'canvas-matched' | 'latest-captured' | 'stale';
  pins: LivePinMeasurement[];
  terminals?: { positive: string; negative: string };
  voltage: LiveMeasurementValue;
  current: LiveMeasurementValue;
  power: LiveMeasurementValue;
  /** Limits of the emitted model, not a diagnosis of the physical device. */
  modelLimitation?: string;
}
export interface LiveMeasurementContext {
  metadataId?: string;
  pinNames?: readonly string[];
  /** measurementTopology(currentCanvas); omit when the canvas is not available. */
  topology?: string;
}
const unavailable = (reason: string): LiveMeasurementValue => ({ available: false, reason });
const value = (n: number): LiveMeasurementValue =>
  Number.isFinite(n) ? { available: true, value: n } : unavailable('Invalid solver value');

// Keep only one parsed deck. Live snapshots often update many times per
// second while their loaded component stamps stay unchanged.
let lastDeck: string | undefined;
let lastCards = new Map<string, string[][]>();
function stampedCards(deck: string, name: string): string[][] {
  if (deck !== lastDeck) {
    lastDeck = deck;
    lastCards = new Map();
    for (const line of deck.split(/\r?\n/)) {
      const fields = line.trim().split(/\s+/);
      const key = fields[0]?.toLowerCase();
      if (!key) continue;
      const entries = lastCards.get(key) ?? [];
      entries.push(fields);
      lastCards.set(key, entries);
    }
  }
  return lastCards.get(name.toLowerCase()) ?? [];
}

/** Time-average simultaneous products using the same trapezoid convention as the meters. */
function integral(
  time: number[],
  x: number[],
  y: number[],
  span: { from: number; to: number },
): number | null {
  if (
    time.length < 2 ||
    x.length !== time.length ||
    y.length !== time.length ||
    time[0]! > span.from ||
    time[time.length - 1]! < span.to
  )
    return null;
  let sum = 0,
    duration = 0;
  for (let i = 0; i < time.length; i++) {
    if (
      !Number.isFinite(time[i]) ||
      !Number.isFinite(x[i]) ||
      !Number.isFinite(y[i]) ||
      (i > 0 && time[i]! < time[i - 1]!)
    )
      return null;
    if (!i) continue;
    const t0 = time[i - 1]!,
      t1 = time[i]!;
    if (t1 <= t0 || t1 <= span.from || t0 >= span.to) continue;
    const a = Math.max(t0, span.from),
      b = Math.min(t1, span.to),
      dt = b - a;
    const interp = (v0: number, v1: number, t: number) => v0 + ((v1 - v0) * (t - t0)) / (t1 - t0);
    const xa = interp(x[i - 1]!, x[i]!, a),
      xb = interp(x[i - 1]!, x[i]!, b);
    const ya = interp(y[i - 1]!, y[i]!, a),
      yb = interp(y[i - 1]!, y[i]!, b);
    sum += (dt * (xa * ya + xb * yb)) / 2;
    duration += dt;
  }
  if (!(duration > 0) || Math.abs(duration - (span.to - span.from)) > (span.to - span.from) * 1e-8)
    return null;
  const result = sum / duration;
  return Number.isFinite(result) ? result : null;
}

/**
 * Read the latest capture. A matching topology verifies the canvas inputs, not
 * MCU edge timing. With no context, only pin voltages discoverable in the
 * snapshot are returned and freshness is explicitly latest-captured.
 */
export function readLiveMeasurements(
  componentId: string,
  snapshot: ElectricalSnapshot,
  context: LiveMeasurementContext = {},
): LivePartMeasurement {
  const freshness =
    context.topology !== undefined
      ? snapshot.measurementTopology !== undefined &&
        context.topology === snapshot.measurementTopology
        ? 'canvas-matched'
        : 'stale'
      : 'latest-captured';
  const waveform = snapshot.timeWaveforms;
  const periodic =
    snapshot.analysisMode === 'tran' &&
    snapshot.stepAtS === undefined &&
    waveform?.period !== undefined &&
    !waveform.oneShot;
  let mode: LiveMeasurementMode = periodic ? 'periodic-rms' : 'instantaneous';
  let fault: string | undefined;
  if (!snapshot.pinNetMap.size) fault = 'No solved capture';
  else if (freshness === 'stale')
    fault = 'Canvas changed since this capture or the solve is unavailable';
  else if (!snapshot.converged || snapshot.error) fault = 'Solver did not converge';
  else if (snapshot.measurementInvalidated) fault = 'Solver work failed after this capture';
  else if (snapshot.measurementSynthetic) fault = 'PWM approximation or mixed capture is not simultaneous';
  else if (snapshot.stepAtS !== undefined) fault = 'Followed-step measurement unavailable';
  else if (snapshot.analysisMode === 'ac') fault = 'AC frequency-domain vectors are not supported';
  else if (snapshot.analysisMode === 'tran' && !periodic && snapshot.stepAtS === undefined)
    fault = 'Transient capture does not provide a supported sampled window';
  let span: { from: number; to: number } | null = null;
  if (periodic && waveform) {
    if (
      !Number.isFinite(waveform.period) ||
      !(waveform.period! > 0) ||
      waveform.time.length < 2 ||
      waveform.time[waveform.time.length - 1]! - waveform.time[0]! < waveform.period! * (1 - 1e-6)
    )
      fault ??= 'Incomplete sampled waveform';
    else span = readSpan(waveform.time, waveform.period);
    if (!span) fault ??= 'Incomplete sampled waveform';
  }
  if (fault) mode = 'unavailable';
  const names = Array.from(
    new Set([
      ...(context.pinNames ?? []),
      ...Array.from(snapshot.pinNetMap.keys())
        .filter((k) => k.startsWith(`${componentId}:`))
        .map((k) => k.slice(componentId.length + 1)),
    ]),
  );
  const waveFor = (net: string): number[] | undefined =>
    net === '0' && waveform ? waveform.time.map(() => 0) : waveform?.nodes.get(net);
  const scalarFor = (net: string): number | undefined =>
    net === '0' ? 0 : snapshot.nodeVoltages[net];
  const getNet = (pin: string) => snapshot.pinNetMap.get(`${componentId}:${pin}`);
  const pinReading = (pin: string): LivePinMeasurement => {
    const net = getNet(pin);
    if (fault) return { pin, net, voltage: unavailable(fault) };
    if (!net) return { pin, voltage: unavailable('Pin is unwired') };
    if (!snapshot.sourcedNets.has(net))
      return { pin, net, voltage: unavailable('Net is not backed by a solver element') };
    if (net !== '0' && (!snapshot.floatingNets || snapshot.floatingNets.has(net)))
      return { pin, net, voltage: unavailable('No verified DC reference to SPICE ground') };
    if (periodic && waveform && span) {
      const samples = waveFor(net);
      const meanSquare = samples && integral(waveform.time, samples, samples, span);
      return {
        pin,
        net,
        voltage:
          meanSquare == null || meanSquare < 0
            ? unavailable('Missing or invalid waveform')
            : value(Math.sqrt(meanSquare)),
      };
    }
    return { pin, net, voltage: value(scalarFor(net) ?? NaN) };
  };
  const pins = names.map(pinReading);
  const result: LivePartMeasurement = {
    mode,
    ...(mode === 'periodic-rms' ? { windowDescription: 'AC+DC RMS and mean power over the sampled capture window; multiple frequencies may not share a common period.' } : {}),
    reference: 'SPICE ground (node 0)',
    freshness,
    pins,
    voltage: unavailable(fault ?? 'Unsupported two-terminal component'),
    current: unavailable(fault ?? 'Unsupported two-terminal component'),
    power: unavailable(fault ?? 'Unsupported two-terminal component'),
  };
  const meta = context.metadataId ?? '';
  if (meta === 'ptc-ruef090')
    result.modelLimitation = 'Fixed resistance model; PTC trip and reset are not simulated.';
  if (meta === 'fuse-5x20')
    result.modelLimitation = 'Fixed resistance model; fuse blowing is not simulated.';
  if (meta === 'incandescent-lamp-230v')
    result.modelLimitation = 'Fixed hot-resistance model; cold-start inrush, thermal behavior and burnout are not simulated.';
  const resistor =
    meta === 'resistor' ||
    meta === 'resistor-us' ||
    meta === 'analog-resistor' ||
    ['current-shunt-10m', 'ptc-ruef090', 'fuse-5x20'].includes(meta) ||
    PASSIVE_PRESETS[meta] === 'resistor';
  const ammeter = meta === 'instr-ammeter';
  const led = meta === 'led';
  const lamp = meta === 'incandescent-lamp-230v';
  const fan = meta === 'dc-fan';
  const generator = meta === 'signal-generator';
  const supply = meta === 'power-supply';
  const battery = ['battery-9v', 'battery-aa', 'battery-coin-cell', 'battery-pack-4aaa', 'battery-12v-sla', 'battery-24v-sla', 'battery-48v-sla'].includes(meta);
  if (!resistor && !ammeter && !led && !lamp && !fan && !generator && !supply && !battery) return result;
  const firstWired = (choices: string[]) => choices.find((pin) => getNet(pin)) ?? choices[0]!;
  const positive = generator ? firstWired(['SIG', '+']) : supply ? firstWired(['+', 'SIG', 'VCC']) : battery ? firstWired(['+', 'VCC']) : ammeter
    ? 'A+'
    : led
      ? 'A'
      : fan
        ? 'VCC'
        : meta === 'analog-resistor'
          ? 'A'
          : '1';
  const negative = generator || supply || battery ? firstWired(['−', '-', 'GND']) : ammeter
    ? 'A-'
    : led
      ? 'C'
      : fan
        ? 'GND'
        : meta === 'analog-resistor'
          ? 'B'
          : '2';
  result.terminals = { positive, negative };
  const fail = (reason: string) => {
    result.voltage = unavailable(reason);
    result.current = unavailable(reason);
    result.power = unavailable(reason);
    return result;
  };
  if (fault) return fail(fault);
  const a = getNet(positive),
    b = getNet(negative);
  if (!a || !b) return fail('Both terminals must be wired');
  if (!snapshot.sourcedNets.has(a) || !snapshot.sourcedNets.has(b))
    return fail('Net is not backed by a solver element');
  // Differential voltage across a verified two-terminal stamp remains
  // meaningful even when the whole circuit floats relative to SPICE ground.
  // Match exact emitted cards, not a guessed property or a similarly named internal resistor.
  const deck = snapshot.measurementNetlist ?? '';
  const find = (name: string) => stampedCards(deck, name);
  let resistance: number | undefined;
  let branchName = `v_${componentId}_sense`.toLowerCase();
  let branchSign = 1;
  if (resistor) {
    const matches = find(`R_${componentId}`),
      card = matches[0];
    if (
      matches.length !== 1 ||
      !card ||
      card.length !== 4 ||
      card[1]?.toLowerCase() !== a.toLowerCase() ||
      card[2]?.toLowerCase() !== b.toLowerCase()
    )
      return fail('Matching resistor stamp unavailable');
    resistance = Number(card[3]);
    if (
      !Number.isFinite(resistance) ||
      !(resistance > 0) ||
      (meta === 'ptc-ruef090' && resistance !== 0.15) ||
      (meta === 'fuse-5x20' && resistance !== 0.05)
    )
      return fail('Invalid resistor stamp');
  } else if (generator || battery || supply) {
    // SPICE voltage-source current is positive from its first node to its
    // second. A supply senses current in the opposite direction at its output.
    const sources = find(`V_${componentId}`);
    const source = sources[0];
    branchName = `v_${componentId}`.toLowerCase();
    if (sources.length !== 1 || !source || source.length < 4) return fail('Matching source stamp unavailable');
    const same = (left: string | undefined, right: string) => left?.toLowerCase() === right.toLowerCase();
    if (generator) {
      if (!same(source[1], a) || !same(source[2], b)) return fail('Matching generator stamp unavailable');
    } else if (battery) {
      const mid = `${componentId}_int`;
      const series = find(`R_${componentId}_esr`);
      if (!same(source[1], a) || !same(source[2], mid) || series.length !== 1 ||
          !same(series[0]?.[1], mid) || !same(series[0]?.[2], b)) return fail('Matching battery stamp unavailable');
    } else {
      const mid = `${componentId}_int`, output = `${componentId}_a`;
      const series = find(`R_${componentId}_out`), controlled = find(`B_${componentId}`);
      if (!same(source[1], output) || !same(source[2], a) || source[3]?.toLowerCase() !== 'dc' || Number(source[4]) !== 0 ||
          series.length !== 1 || !same(series[0]?.[1], mid) || !same(series[0]?.[2], output) ||
          controlled.length !== 1 || !same(controlled[0]?.[1], mid) || !same(controlled[0]?.[2], b))
        return fail('Matching supply stamp unavailable');
      branchSign = -1;
    }
  } else {
    // The source's SPICE branch current flows from its first node to its
    // second. Verify the complete series path before treating it as terminal current.
    const sense = find(`V_${componentId}_sense`);
    const mid = (
      ammeter
        ? `amm_${componentId}_mid`
        : fan
          ? `${componentId}_winding`
          : `${componentId}_sense_mid`
    ).toLowerCase();
    const seriesName = ammeter
      ? `R_${componentId}_shunt`
      : led
        ? `D_${componentId}`
        : fan
          ? `R_${componentId}_winding`
          : `R_${componentId}`;
    const series = find(seriesName);
    const card = series[0];
    const seriesValue = card?.[3]?.toLowerCase();
    const validSeriesValue = led
      ? /^led_(red|orange|green|yellow|blue|white|purple)$/.test(seriesValue ?? '')
      : ammeter
        ? seriesValue === '1m'
        : Number.isFinite(Number(seriesValue)) &&
          Number(seriesValue) > 0 &&
          (!fan || Number(seriesValue) === 62.5);
    if (
      sense.length !== 1 ||
      series.length !== 1 ||
      sense[0]?.length !== 5 ||
      card?.length !== 4 ||
      sense[0]?.[1]?.toLowerCase() !== a.toLowerCase() ||
      sense[0]?.[2]?.toLowerCase() !== mid ||
      sense[0]?.[3]?.toLowerCase() !== 'dc' ||
      Number(sense[0]?.[4]) !== 0 ||
      card?.[1]?.toLowerCase() !== mid ||
      card?.[2]?.toLowerCase() !== b.toLowerCase() ||
      !validSeriesValue
    )
      return fail('Matching series sense stamp unavailable');
  }
  if (periodic && waveform && span) {
    const av = waveFor(a),
      bv = waveFor(b);
    if (!av || !bv || av.length !== bv.length) return fail('Missing or invalid voltage waveform');
    const v = av.map((n, i) => n - bv[i]!);
    const i =
      resistance !== undefined
        ? v.map((n) => n / resistance!)
        : waveform.branches.get(branchName)?.map((sample) => sample * branchSign);
    const vv = integral(waveform.time, v, v, span);
    if (vv === null || vv < 0) return fail('Missing or invalid voltage waveform');
    result.voltage = value(Math.sqrt(vv));
    if (!i) {
      result.current = unavailable('Current waveform unavailable');
      result.power = unavailable('Current waveform unavailable');
      return result;
    }
    const ii = integral(waveform.time, i, i, span),
      vi = integral(waveform.time, v, i, span);
    result.current =
      ii === null || ii < 0
        ? unavailable('Missing or invalid current waveform')
        : value(Math.sqrt(ii));
    result.power = vi === null ? unavailable('Missing or invalid current waveform') : value(vi);
  } else {
    const va = scalarFor(a),
      vb = scalarFor(b);
    if (!Number.isFinite(va) || !Number.isFinite(vb))
      return fail('Missing or invalid node voltage');
    const v = va! - vb!;
    result.voltage = value(v);
    const i =
      resistance !== undefined
        ? v / resistance
        : snapshot.branchCurrents[branchName] === undefined
          ? undefined
          : snapshot.branchCurrents[branchName]! * branchSign;
    result.current = value(i ?? NaN);
    result.power = value(i === undefined ? NaN : v * i);
  }
  return result;
}
