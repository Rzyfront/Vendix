import type { WorkflowApiKeyMeta, WorkflowSecretKind } from '../../../../../shared/workflows/contract/workflow-contract';

/** Row of `GET store/workflows/secrets`. The value is never part of it. */
export interface WorkflowSecretRow {
  id: number;
  name: string;
  description: string | null;
  /** QUI-1225: `secret` ({{secrets.NAME}}) or `api_key` (placed by the engine). */
  kind: WorkflowSecretKind;
  /** Only for `api_key`; never the value. */
  meta: WorkflowApiKeyMeta | null;
  last_used_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface CreateWorkflowSecretBody {
  name: string;
  value: string;
  description?: string;
  kind?: WorkflowSecretKind;
  /** Required when `kind` is `api_key`. */
  meta?: WorkflowApiKeyMeta;
}

/** `PUT store/workflows/secrets/:id`: only what changes. */
export interface UpdateWorkflowSecretBody {
  value?: string;
  description?: string;
  /** QUI-1225: an API key may change where its key goes and its allowed domain. */
  meta?: WorkflowApiKeyMeta;
}

/** A flow that still uses a secret (details of the 409 on delete). */
export interface WorkflowSecretUse {
  key: string;
  name: string;
}
