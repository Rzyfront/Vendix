import type { FiscalResponsibility, ToolPreview } from './interfaces/tool.interface';

/**
 * FV0 · TV0.3 (R4, A4 · RV0.5) — emitted by `AIToolRegistry` right after a
 * CONFIRMED fiscal or accounting write (`fiscalResponsibility` declared)
 * returns without failure. One event per applied write, whatever the path:
 * single confirmation, plan step or batch step (all redeem through the same
 * choke point). `VexFiscalAuditService` turns it into one `audit_logs` row.
 */
export const FISCAL_WRITE_APPLIED_EVENT = 'ai.agent.fiscal_write_applied';

export interface FiscalWriteAppliedEvent {
  tool: string;
  domain: string;
  fiscalResponsibility: FiscalResponsibility;
  irreversible: boolean;
  args: Record<string, unknown>;
  /** Preview computed right before the handler ran (the "before → after" projection). */
  preview: ToolPreview | null;
  /** Raw handler output (string); parsed and redacted by the audit writer. */
  output: string;
  user_id?: number;
  store_id?: number;
  organization_id?: number;
  conversation_id?: number;
  agent_key?: string;
}

/** A handler that resolved `{error}` did not apply anything: no audit row. */
export function isAppliedOutput(output: unknown): boolean {
  if (typeof output !== 'string') return true;
  try {
    const parsed = JSON.parse(output);
    return !(
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      typeof (parsed as { error?: unknown }).error === 'string' &&
      (parsed as { applied?: unknown }).applied !== true
    );
  } catch {
    return true;
  }
}
