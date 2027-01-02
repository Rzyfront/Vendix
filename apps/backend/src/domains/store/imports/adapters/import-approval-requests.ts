import type { ModuleRef } from '@nestjs/core';
import { WorkflowEngineService } from '../../workflows/engine/workflow-engine.service';
import type { GateRequestCanceller } from '../../workflows/gates/gate-resolution';

/**
 * The approvals service, asked for when a request has to be closed:
 * `WorkflowsModule` imports half of the store (products and inventory
 * included), so the importer does not import it back. `null` when the
 * application runs without it.
 */
export function importApprovalRequests(moduleRef: Pick<ModuleRef, 'get'>): GateRequestCanceller | null {
  try {
    return moduleRef.get(WorkflowEngineService, { strict: false });
  } catch {
    return null;
  }
}
