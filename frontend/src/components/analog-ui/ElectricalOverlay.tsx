/** Read-only voltage labels for hovered or explicitly selected wires. */
import { useMemo } from 'react';
import { useElectricalStore } from '../../store/useElectricalStore';
import { useSimulatorStore } from '../../store/useSimulatorStore';
import { readSpan, spanStats } from '../../simulation/spice/waveformStats';
import { cssVar } from '../../lib/theme';
import { useResolvedTheme } from '../../hooks/useTheme';
import { isSeatWire } from '../../utils/breadboardNets';
import { getRenderedPoints } from '../../utils/wireHitDetection';
import { circuitReadoutSignature } from '../../simulation/spice/circuitReadoutSignature';

function formatV(v: number): string {
  if (v === 0) return '0.00V';
  const abs = Math.abs(v);
  if (abs < 1e-3) return `${(v * 1e6).toFixed(0)}uV`;
  if (abs < 1) return `${(v * 1e3).toFixed(1)}mV`;
  if (abs < 100) return `${v.toFixed(2)}V`;
  return `${v.toFixed(1)}V`;
}

interface ElectricalOverlayProps {
  /** Wire currently under the cursor (canvas-level hit test). */
  hoveredWireId?: string | null;
  /** A tap/click selection also reveals this wire, including ground. */
  selectedWireId?: string | null;
  /** Component under the cursor — reveals every wire touching it. */
  hoveredComponentId?: string | null;
  /** Board under the cursor — same, for wires landing on board pins. */
  hoveredBoardId?: string | null;
}

export function ElectricalOverlay({
  hoveredWireId = null,
  selectedWireId = null,
  hoveredComponentId = null,
  hoveredBoardId = null,
}: ElectricalOverlayProps = {}) {
  const nodeVoltages = useElectricalStore((s) => s.nodeVoltages);
  const converged = useElectricalStore((s) => s.converged);
  const error = useElectricalStore((s) => s.error);
  const solveMs = useElectricalStore((s) => s.lastSolveMs);
  const analysisMode = useElectricalStore((s) => s.analysisMode);
  const timeWaveforms = useElectricalStore((s) => s.timeWaveforms);
  const pinNetMap = useElectricalStore((s) => s.pinNetMap);
  const measurementSynthetic = useElectricalStore((s) => s.measurementSynthetic);
  const measurementInvalidated = useElectricalStore((s) => s.measurementInvalidated);
  const floatingNets = useElectricalStore((s) => s.floatingNets);
  const stepAtS = useElectricalStore((s) => s.stepAtS);
  const solvedSignature = useElectricalStore((s) => s.circuitReadoutSignature);

  const wires = useSimulatorStore((s) => s.wires);
  const components = useSimulatorStore((s) => s.components);
  // Serial updates replace boards frequently but do not affect the netlist.
  const boardsKey = useSimulatorStore((s) =>
    JSON.stringify(
      s.boards.map(({ id, boardKind, running }) => ({ id, boardKind, running: !!running })),
    ),
  );
  const burntComponents = useSimulatorStore((s) => s.burntComponents);
  const hydrationSeq = useSimulatorStore((s) => s.hydrationSeq);
  const currentSignature = useMemo(
    () =>
      circuitReadoutSignature({
        components,
        wires,
        boards: JSON.parse(boardsKey),
        burntComponents,
        hydrationSeq,
      }),
    [components, wires, boardsKey, burntComponents, hydrationSeq],
  );
  const valid = converged && !error && !measurementSynthetic && !measurementInvalidated && stepAtS === undefined && !!solvedSignature && solvedSignature === currentSignature;

  // The SEATED boards' ids only, as one string: the boards array itself is
  // replaced on every serial flush, and the label memo must not rebuild at
  // that rate. (An unseated board's bb wires, a Wokwi import's, keep labels.)
  const boardIdsKey = useSimulatorStore((s) =>
    s.boards
      .filter((b) => b.seatedOn)
      .map((b) => b.id)
      .join('\u0000'),
  );

  const labels = useMemo(() => {
    // The stretch the meters read (whole periods, after settling), so a wire
    // label and a voltmeter on the same net agree (velxio/velxio-prod#100).
    const span = timeWaveforms ? readSpan(timeWaveforms.time, timeWaveforms.period) : null;
    const followingStep = stepAtS !== undefined;
    const period = timeWaveforms?.period;
    const periodicComplete = period !== undefined && Number.isFinite(period) && period > 0 &&
      !!timeWaveforms && timeWaveforms.time.length >= 2 &&
      timeWaveforms.time[timeWaveforms.time.length - 1]! - timeWaveforms.time[0]! >= period * (1 - 1e-6);

    // A board plugged into a breadboard owns one zero-length seat wire per
    // pin: labelling them would sprout a label on every pin of the board.
    // (boardIdsKey lists the seated boards only.)
    // A seated PART's seat wires keep theirs: hovering the part is how its
    // node voltages are read (its legs have no other wire of their own).
    const boardIds = new Set(boardIdsKey ? boardIdsKey.split('\u0000') : []);
    return wires
      .filter(
        (w) =>
          !(
            isSeatWire(w) &&
            (boardIds.has(w.start.componentId) || boardIds.has(w.end.componentId))
          ) || w.id === selectedWireId,
      )
      .map((w) => {
        // Anchor on the longest rendered segment, not the midpoint of the
        // endpoints (which may lie far away from a routed wire).
        const points = getRenderedPoints(w);
        let a = points[0]!;
        let b = points[1] ?? a;
        let longest = -1;
        for (let i = 1; i < points.length; i++) {
          const p = points[i - 1]!;
          const q = points[i]!;
          const length = Math.abs(q.x - p.x) + Math.abs(q.y - p.y);
          if (length > longest) {
            a = p;
            b = q;
            longest = length;
          }
        }
        const mx = (a.x + b.x) / 2;
        const my = (a.y + b.y) / 2;
        // Ask the solver which net this wire sits on. Re-deriving it here
        // from wires + boards looked equivalent and was not: any disagreement
        // with the netlist (an unlisted board GND pin, a wire with a length)
        // shifts the auto-generated n<N> names and the label then reports a
        // NEIGHBOURING net's voltage. An endpoint absent from the map means
        // the netlist did not place that pin, so there is nothing to show.
        const netName =
          pinNetMap.get(`${w.start.componentId}:${w.start.pinName}`) ??
          pinNetMap.get(`${w.end.componentId}:${w.end.pinName}`);
        const samples = netName ? timeWaveforms?.nodes.get(netName) : undefined;
        const stats =
          samples && span && timeWaveforms ? spanStats(timeWaveforms.time, samples, span) : null;
        const ac = !followingStep && stats !== null && stats.max - stats.min > 1e-4;
        // Ground has no ngspice vector. Only infer it when a successful solve
        // actually placed the endpoint on net 0, never from a missing vector.
        const displayV =
          netName === '0' && Object.keys(nodeVoltages).length > 0
            ? 0
            : analysisMode === 'ac' || (analysisMode === 'tran' && !followingStep && (!periodicComplete || !samples || !stats))
              ? undefined
              : ac
                ? stats!.rms
                : netName
                  ? nodeVoltages[netName]
                  : undefined;
        return {
          id: w.id,
          x: mx,
          y: my,
          v: valid && Number.isFinite(displayV) ? displayV : undefined,
          netName,
          ac,
          instantaneous: followingStep,
          autoReference: !!netName && netName !== '0' && !!floatingNets?.has(netName),
          // Endpoint owners, so hovering a part can reveal its wires.
          a: w.start.componentId,
          b: w.end.componentId,
        };
      });
  }, [
    wires,
    boardIdsKey,
    pinNetMap,
    nodeVoltages,
    timeWaveforms,
    analysisMode,
    stepAtS,
    floatingNets,
    valid,
    selectedWireId,
  ]);

  // Hover gate kept in its own memo so the label list above does not rebuild
  // every time the cursor moves.
  const visibleLabels = useMemo(() => {
    if (!hoveredWireId && !selectedWireId && !hoveredComponentId && !hoveredBoardId) return [];
    return labels.filter(
      (l) =>
        l.id === selectedWireId ||
        (l.netName !== '0' &&
          (l.id === hoveredWireId ||
            (hoveredComponentId !== null &&
              (l.a === hoveredComponentId || l.b === hoveredComponentId)) ||
            (hoveredBoardId !== null && (l.a === hoveredBoardId || l.b === hoveredBoardId)))),
    );
  }, [labels, hoveredWireId, selectedWireId, hoveredComponentId, hoveredBoardId]);

  const modeBadge = analysisMode === 'op' ? 'DC' : 'AC';
  // SVG attributes cannot take a CSS custom property, so the overlay resolves
  // its tokens here. `theme` is read purely to re-resolve them when the user
  // switches appearance — cssVar caches per theme.
  const theme = useResolvedTheme();
  const probe = useMemo(
    () => ({
      labelBg: cssVar('--color-canvas-label-bg'),
      dc: cssVar('--color-probe-dc'),
      dcDim: cssVar('--color-probe-dc-dim'),
      ac: cssVar('--color-probe-ac'),
      error: cssVar('--color-probe-error'),
      errorDim: cssVar('--color-probe-error-dim'),
    }),
    [theme],
  );
  const badgeColor = analysisMode === 'op' ? probe.dcDim : probe.ac;

  const summaryLines: string[] = [];
  if (error) summaryLines.push(`Warning: ${error}`);
  else if (!converged) summaryLines.push('Warning: did not converge');
  else if (measurementSynthetic) summaryLines.push('PWM voltage unavailable');
  else if (stepAtS !== undefined) summaryLines.push('Step voltage unavailable');
  else if (!valid) summaryLines.push('Awaiting current solve');
  else {
    const n = Object.keys(nodeVoltages).length;
    summaryLines.push(`${n} nets | ${solveMs.toFixed(0)} ms`);
  }

  return (
    <svg
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        width: '100%',
        height: '100%',
        pointerEvents: 'none',
        zIndex: 20,
      }}
    >
      {/* Summary pill with AC/DC badge */}
      <g transform="translate(12, 12)">
        <rect
          x={0}
          y={0}
          rx={4}
          ry={4}
          width={250}
          height={24}
          fill={probe.labelBg}
          stroke={error ? probe.errorDim : badgeColor}
        />
        <rect
          x={4}
          y={4}
          rx={2}
          ry={2}
          width={22}
          height={16}
          fill={badgeColor}
          opacity={0.2}
          stroke={badgeColor}
        />
        <text
          x={15}
          y={16}
          fontSize={10}
          fill={badgeColor}
          fontFamily="monospace"
          textAnchor="middle"
          fontWeight="bold"
        >
          {modeBadge}
        </text>
        <text
          x={32}
          y={17}
          fontSize={11}
          fill={error ? probe.error : probe.dcDim}
          fontFamily="monospace"
        >
          SPICE {summaryLines.join(' ')}
        </text>
      </g>

      {/* Offset above the wire, away from its selection/drag handles. */}
      {visibleLabels.map((l) => {
        const text =
          l.v === undefined
            ? 'Voltage unavailable'
            : `${formatV(l.v)} ${l.ac ? 'AC+DC RMS (sampled window)' : l.instantaneous ? 'instant' : 'DC'}${l.autoReference ? ' · auto ref' : ''}`;
        const width = text.length * 6.2 + 12;
        return (
          <g key={l.id} transform={`translate(${l.x}, ${l.y - 16})`}>
            <rect
              x={-width / 2}
              y={-10}
              rx={3}
              ry={3}
              width={width}
              height={18}
              fill={probe.labelBg}
              stroke={l.ac ? probe.ac : probe.dcDim}
              strokeWidth={0.5}
            />
            <text
              x={0}
              y={4}
              textAnchor="middle"
              fontSize={10}
              fontFamily="monospace"
              fill={l.ac ? probe.ac : probe.dc}
            >
              {text}
            </text>
          </g>
        );
      })}
    </svg>
  );
}
