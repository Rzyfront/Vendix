/**
 * cuotas-ia-planes S10 (R32) — Vex and Vexi are on in EVERY plan: their
 * limit is the store's AI token pool, never a plan switch. Applied when the
 * plan in force is resolved, so no plan row is rewritten and a plan created
 * tomorrow is covered too. Partner restrictions still apply afterwards.
 *
 * Pure functions: no Nest, no Prisma.
 */

/** Plan features behind the two assistants (legacy JSON keys). */
export const ALWAYS_ON_AGENT_FEATURES = [
  'vex_agent', // Vex
  'streaming_chat', // Vexi (agent switch)
  'tool_agents', // Vexi's tool loop
] as const;

/** Agents whose `agent` capability row is always on. */
export const ALWAYS_ON_AGENT_KEYS = ['vex', 'vexi'] as const;

/** Features with the assistants switched on; every other key untouched. */
export function withAgentsOn<T extends Record<string, unknown>>(features: T): T {
  const out: Record<string, unknown> = { ...features };
  for (const key of ALWAYS_ON_AGENT_FEATURES) {
    const current = out[key];
    out[key] = {
      ...(current && typeof current === 'object' ? current : {}),
      enabled: true,
    };
  }
  return out as T;
}

/** Entitlement rows with the assistants' `agent` row switched on. */
export function withAgentRowsOn<
  R extends { agent_key: string; capability_key: string; enabled: boolean },
>(rows: R[]): R[] {
  return rows.map((row) =>
    row.capability_key === 'agent' &&
    (ALWAYS_ON_AGENT_KEYS as readonly string[]).includes(row.agent_key)
      ? { ...row, enabled: true }
      : row,
  );
}
