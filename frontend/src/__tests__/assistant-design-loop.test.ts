import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_FIX_ROUNDS,
  designFeedback,
  evaluateSpec,
  getSpec,
  isDesignLocked,
  isMutatingTool,
  lockIntentFromText,
  PROJECT_CHANGE_TOOLS,
  parseSpec,
  resetDesignLoop,
  setDesignLocked,
  setSpecTargets,
  summarizeIssues,
  type CheckReport,
  type SpecTarget,
} from '../components/assistant/designLoop';

const clean: CheckReport = {
  solved: true,
  converged: true,
  findings: [],
  parts: [],
  branch_currents_a: {},
  design_locked: false,
  spec: [],
  spec_misses: [],
};

afterEach(() => resetDesignLoop());

describe('lockIntentFromText', () => {
  it('reads a request to keep the design as is', () => {
    expect(lockIntentFromText('Keep the design as is and just tell me the readings')).toBe('lock');
    expect(lockIntentFromText('keep it unchanged')).toBe('lock');
    expect(lockIntentFromText("Don't change the circuit, only check it")).toBe('lock');
    expect(lockIntentFromText('Do not modify the parts.')).toBe('lock');
    expect(lockIntentFromText('freeze the design')).toBe('lock');
  });

  it('reads a request to unlock', () => {
    expect(lockIntentFromText('unlock the design')).toBe('unlock');
    expect(lockIntentFromText('OK you can change it now')).toBe('unlock');
  });

  it('ignores ordinary instructions', () => {
    expect(lockIntentFromText('keep the LED on pin 3')).toBeNull();
    expect(lockIntentFromText('add a 220 ohm resistor in series with the LED')).toBeNull();
    expect(lockIntentFromText('   ')).toBeNull();
  });

  it('checks lock before unlock', () => {
    expect(lockIntentFromText('keep the design as is, do not unlock anything')).toBe('lock');
  });
});

describe('lock state', () => {
  it('holds until reset', () => {
    setDesignLocked(true);
    expect(isDesignLocked()).toBe(true);
    resetDesignLoop();
    expect(isDesignLocked()).toBe(false);
  });

  it('marks only hardware tools as mutating', () => {
    for (const name of ['add_component', 'set_property', 'add_wire', 'remove_wire', 'add_board']) {
      expect(isMutatingTool(name)).toBe(true);
    }
    for (const name of ['electrical_check', 'set_spec', 'describe_part', 'write_file', 'compile', 'install_library']) {
      expect(isMutatingTool(name)).toBe(false);
    }
    expect(PROJECT_CHANGE_TOOLS.has('install_library')).toBe(true);
  });
});

describe('parseSpec', () => {
  it('accepts voltage with a pin and fills a label', () => {
    const r = parseSpec([{ component_id: 'reg1', pin: 'VOUT', quantity: 'voltage', min: 3.2, max: 3.4 }]);
    expect(r).toEqual({
      ok: true,
      targets: [
        {
          component_id: 'reg1',
          pin: 'VOUT',
          quantity: 'voltage',
          min: 3.2,
          max: 3.4,
          label: 'reg1.VOUT voltage',
        },
      ],
    });
  });

  it('accepts a resistor power with only a max', () => {
    const r = parseSpec([{ component_id: 'r1', quantity: 'power', max: 0.25 }]);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.targets[0]).toMatchObject({ quantity: 'power', max: 0.25, label: 'r1 power' });
  });

  it('rejects a voltage target without a pin', () => {
    const r = parseSpec([{ component_id: 'reg1', quantity: 'voltage', min: 3 }]);
    expect(r.ok).toBe(false);
  });

  it('rejects a target with no bound, bad quantity, min above max, or too many', () => {
    expect(parseSpec([{ component_id: 'r1', quantity: 'current' }]).ok).toBe(false);
    expect(parseSpec([{ component_id: 'r1', quantity: 'resistance', max: 1 }]).ok).toBe(false);
    expect(parseSpec([{ component_id: 'r1', quantity: 'current', min: 2, max: 1 }]).ok).toBe(false);
    expect(parseSpec([{ component_id: 'r1', quantity: 'current', min: 'lots' }]).ok).toBe(false);
    const many = Array.from({ length: 21 }, () => ({ component_id: 'r', quantity: 'power', max: 1 }));
    expect(parseSpec(many).ok).toBe(false);
  });

  it('accepts an empty list (clears the spec) and rejects non-arrays', () => {
    expect(parseSpec([])).toEqual({ ok: true, targets: [] });
    expect(parseSpec({}).ok).toBe(false);
  });
});

describe('evaluateSpec', () => {
  const v: SpecTarget = { component_id: 'reg1', pin: 'VOUT', quantity: 'voltage', min: 3.2, max: 3.4 };

  it('reports nothing when every target is met', () => {
    expect(evaluateSpec([v], () => ({ value: 3.3 }))).toEqual([]);
  });

  it('reports a low and a high miss', () => {
    const low = evaluateSpec([v], () => ({ value: 2.9 }));
    expect(low).toHaveLength(1);
    expect(low[0].message).toContain('2.9 V');
    expect(low[0].message).toContain('3.2 to 3.4');
    expect(evaluateSpec([v], () => ({ value: 3.6 }))).toHaveLength(1);
  });

  it('reports an unmeasured target with its reason', () => {
    const [miss] = evaluateSpec([v], () => ({ value: null, reason: 'pin VOUT is not wired' }));
    expect(miss.value).toBeNull();
    expect(miss.message).toContain('pin VOUT is not wired');
  });

  it('formats small currents in mA', () => {
    const cur: SpecTarget = { component_id: 'r1', quantity: 'current', max: 0.02 };
    const [miss] = evaluateSpec([cur], () => ({ value: 0.05 }));
    expect(miss.message).toContain('50 mA');
  });
});

describe('designFeedback', () => {
  it('is null for a solved, clean circuit with the spec met', () => {
    expect(designFeedback(clean, 0, MAX_FIX_ROUNDS)).toBeNull();
  });

  it('is null when nothing is solvable and no spec is set', () => {
    expect(designFeedback({ ...clean, solved: false, reason: 'nothing to analyse' }, 0, MAX_FIX_ROUNDS)).toBeNull();
  });

  it('lists errors, warnings and spec misses, and asks for a fix', () => {
    const report: CheckReport = {
      ...clean,
      findings: [
        { severity: 'error', code: 'short-circuit', component_id: 'b1', message: 'Supply shorted.' },
        { severity: 'warning', code: 'resistor-overpower', component_id: 'r1', message: 'Too hot.' },
      ],
      spec_misses: [
        { label: 'reg1.VOUT voltage', component_id: 'reg1', quantity: 'voltage', value: 2.9, message: 'reg1.VOUT voltage is 2.9 V, wanted 3.2 to 3.4.' },
      ],
    };
    const text = designFeedback(report, 1, MAX_FIX_ROUNDS) ?? '';
    expect(text).toContain('round 2 of 4');
    expect(text).toContain('ERROR [short-circuit] b1: Supply shorted.');
    expect(text).toContain('WARNING [resistor-overpower] r1: Too hot.');
    expect(text).toContain('SPEC MISS: reg1.VOUT voltage is 2.9 V');
    expect(text).toContain('Fix these with the tools');
  });

  it('explains simplified model limits instead of claiming they were verified', () => {
    const text = designFeedback({
      solved: true,
      converged: true,
      findings: [{ severity: 'warning', code: 'simplified-ptc-model', message: 'PTC trip is not simulated.' }],
      parts: [], branch_currents_a: {}, design_locked: false, spec: [], spec_misses: [],
    }, 0, 4)!;
    expect(text).toMatch(/simulator limitations, not proven component faults/i);
    expect(text).toMatch(/do not claim it was verified/i);
    expect(text).toMatch(/do not.*repeatedly edit/i);
  });

  it('tells the model not to change a locked design', () => {
    const text =
      designFeedback({ ...clean, design_locked: true, findings: [{ severity: 'error', code: 'x', message: 'y' }] }, 0, 4) ?? '';
    expect(text).toContain('locked by the user');
    expect(text).not.toContain('Fix these with the tools');
  });

  it('reports an unsolved circuit with a spec as a failure with its reason', () => {
    const text =
      designFeedback(
        { ...clean, solved: false, reason: 'the solver returned no result for this circuit.', spec: [{ component_id: 'r', quantity: 'power', max: 1 }] },
        0,
        4,
      ) ?? '';
    expect(text).toContain('could not be solved: the solver returned no result');
  });
});

describe('summarizeIssues', () => {
  it('lists errors before warnings, then the spec misses', () => {
    const lines = summarizeIssues({
      ...clean,
      findings: [
        { severity: 'warning', code: 'w', message: 'warn' },
        { severity: 'error', code: 'e', message: 'err' },
      ],
      spec_misses: [{ label: 'l', component_id: 'c', quantity: 'power', value: 2, max: 1, message: 'spec miss' }],
    });
    expect(lines).toEqual(['e: err', 'w: warn', 'spec miss']);
  });
});

describe('spec state', () => {
  it('stores and clears targets', () => {
    setSpecTargets([{ component_id: 'r', quantity: 'power', max: 1 }]);
    expect(getSpec()).toHaveLength(1);
    resetDesignLoop();
    expect(getSpec()).toEqual([]);
  });
});


it('bounds generated feedback while disclosing omitted issue counts', () => {
  const findings = Array.from({ length: 80 }, () => ({ severity: 'error' as const,
    code: 'E'.repeat(1000), component_id: 'I'.repeat(1000), message: 'x'.repeat(5000) }));
  const text = designFeedback({ ...clean, findings }, 0, 4)!;
  expect(text.length).toBeLessThan(60_000);
  expect(text).toContain('80 errors');
  expect(text).toContain('Re-run electrical_check');
});
