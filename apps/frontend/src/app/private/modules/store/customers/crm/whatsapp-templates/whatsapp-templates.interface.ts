import {
  WaTemplateCategory,
  WaTemplateDesign,
  WaTemplateIssue,
  WaTemplateStatus,
} from '../../../../../../shared/constants/whatsapp-templates';

/** Row returned by `store/customers/crm/whatsapp-templates`. */
export interface WaTemplateRow {
  id: number;
  name: string;
  language: string;
  category: WaTemplateCategory;
  status: WaTemplateStatus;
  design: WaTemplateDesign;
  /** `variable_bindings[i]` binds `{{i+1}}` of the body; '' = fixed text (the example). */
  variable_bindings: string[];
  rejection_reason: string | null;
  /** Why campaigns cannot send it yet; `null` = usable once approved. */
  campaign_blocker: string | null;
  /** False when it uses Meta pieces the editor cannot hold (edit it in Meta). */
  editable_in_vendix: boolean;
  meta_template_id: string | null;
  submitted_at: string | null;
  synced_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface WaTemplateListQuery {
  status?: WaTemplateStatus | '';
  category?: WaTemplateCategory | '';
  search?: string;
}

export interface SaveWaTemplate {
  design: WaTemplateDesign;
  variable_bindings: string[];
}

export interface WaTemplateSyncResult {
  created: number;
  updated: number;
}

/** Validation issues the API may attach to a 400 answer. */
export function readWaTemplateIssues(error: unknown): WaTemplateIssue[] {
  const body = (error as { error?: Record<string, unknown> } | null)?.error;
  const details = body?.['details'] as Record<string, unknown> | undefined;
  const raw = body?.['issues'] ?? details?.['issues'];
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (item): item is WaTemplateIssue =>
        !!item && typeof item.field === 'string' && typeof item.message === 'string',
    )
    .map((item) => ({ field: item.field, message: item.message }));
}
