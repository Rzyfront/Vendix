import { isTrialPlan, pickTrialMirror } from './trial-mirror';
import { withAgentRowsOn, withAgentsOn } from './agents-always-on';

/** cuotas-ia-planes T5b — trial = Impulsa (R31, R34) and agents on (R32). */
describe('trial-mirror', () => {
  it('trial plans: default trial grant and trial* codes', () => {
    expect(isTrialPlan({ code: 'trial-default', is_default: true })).toBe(true);
    expect(isTrialPlan({ code: 'TRIALEXTEND', is_default: false })).toBe(true);
    expect(isTrialPlan({ code: 'x', is_default: true })).toBe(true);
    expect(isTrialPlan({ code: 'vendix-impulsa-monthly', is_default: false })).toBe(false);
    expect(isTrialPlan(null)).toBe(false);
  });

  it('the mirror is the monthly Impulsa, otherwise the first one', () => {
    expect(
      pickTrialMirror([
        { id: 1, billing_cycle: 'annual' },
        { id: 2, billing_cycle: 'monthly' },
      ]),
    ).toEqual({ id: 2, billing_cycle: 'monthly' });
    expect(pickTrialMirror([{ id: 3, billing_cycle: 'annual' }])).toEqual({
      id: 3,
      billing_cycle: 'annual',
    });
    expect(pickTrialMirror([])).toBeNull();
  });
});

describe('agents-always-on', () => {
  it('switches Vex and Vexi on and keeps their other settings', () => {
    const out = withAgentsOn({
      vex_agent: { enabled: false, monthly_tool_calls_cap: 5 },
      text_generation: { enabled: false },
    } as Record<string, unknown>);
    expect(out.vex_agent).toEqual({ enabled: true, monthly_tool_calls_cap: 5 });
    expect(out.streaming_chat).toEqual({ enabled: true });
    expect(out.tool_agents).toEqual({ enabled: true });
    expect(out.text_generation).toEqual({ enabled: false });
  });

  it('only the agent rows of vex and vexi', () => {
    const rows = withAgentRowsOn([
      { agent_key: 'vex', capability_key: 'agent', enabled: false },
      { agent_key: 'vexi', capability_key: 'agent', enabled: false },
      { agent_key: 'vexi', capability_key: 'voice_readout', enabled: false },
      { agent_key: 'other', capability_key: 'agent', enabled: false },
    ]);
    expect(rows.map((r) => r.enabled)).toEqual([true, true, false, false]);
  });
});
