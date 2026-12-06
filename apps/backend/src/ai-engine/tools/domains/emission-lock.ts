import { VendixHttpException } from '../../../common/errors';
import type {
  PlanEmissionDocument,
  PlanEmissionFamily,
} from '../../../domains/store/subscriptions/services/plan-emission-gate.service';
import type { ToolExecutionContext, ToolPreview } from '../interfaces/tool.interface';

/**
 * FV0 · TV0.5 (R5, R10, A3 · RV0.7) — the plan lock every N3 tool (emit,
 * accept or reject before the DIAN, transmit payroll) runs FIRST in its
 * `preview()`. The same `PlanEmissionGateService` the screens use, so a store
 * whose plan has no electronic emission gets the same code
 * (`PLAN_MODULE_NOT_INCLUDED`) and the same text as the UI, and the preview
 * ends `error`: the registry never mints a confirmation token for it.
 */
export interface EmissionPlanGate {
  assertIncludes(
    family: PlanEmissionFamily,
    context: { organization_id?: number | null; store_id?: number | null },
    opts?: { document?: PlanEmissionDocument; document_number?: string | null },
  ): Promise<void>;
}

/** `null` when emission is allowed; an `error` preview with the UI text otherwise. */
export async function emissionLockPreview(
  gate: EmissionPlanGate | undefined,
  input: {
    family: PlanEmissionFamily;
    document: PlanEmissionDocument;
    context: ToolExecutionContext;
    target: string;
    document_number?: string | null;
  },
): Promise<ToolPreview | null> {
  if (!gate) return null;
  try {
    await gate.assertIncludes(
      input.family,
      {
        organization_id: input.context.organization_id ?? null,
        store_id: input.context.store_id ?? null,
      },
      { document: input.document, document_number: input.document_number },
    );
    return null;
  } catch (error) {
    if (!(error instanceof VendixHttpException)) throw error;
    const message = (error.getResponse() as { message?: unknown })?.message;
    return {
      status: 'error',
      target: input.target,
      changes: [],
      message: typeof message === 'string' && message ? message : error.message,
      errorCode: error.errorCode,
    };
  }
}
