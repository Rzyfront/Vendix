import {
  WaTemplateCategory,
  WaTemplateDesign,
  WaTemplateBindings,
  WaTemplateHeaderFormat,
  WaTemplateIssue,
  WaTemplateStatus,
} from '../../../../../../../shared/constants/whatsapp-templates';

/** Row returned by `store/customers/crm/whatsapp-templates`. */
export interface WaTemplateRow {
  id: number;
  name: string;
  language: string;
  category: WaTemplateCategory;
  status: WaTemplateStatus;
  design: WaTemplateDesign;
  /** Token per parameter (dotted keys); '' = fixed text (the example). */
  variable_bindings: WaTemplateBindings;
  rejection_reason: string | null;
  /** Why Vendix cannot send it automatically; `null` = usable once approved. */
  send_blocker: string | null;
  /** Same value as `send_blocker`, kept for compatibility. */
  campaign_blocker?: string | null;
  metrics?: WaTemplateMetrics;
  /** False when it uses Meta pieces the editor cannot hold (edit it in Meta). */
  editable_in_vendix: boolean;
  /** QUI-1199 (D8): Vendix switch; an inactive template is not sent. Meta does not see it. */
  is_active: boolean;
  meta_template_id: string | null;
  submitted_at: string | null;
  synced_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface WaTemplateMetrics {
  sent: number;
  delivered: number;
  read: number;
  failed: number;
}

/** Result of uploading the media of a header. */
export interface WaTemplateMediaUpload {
  format: Exclude<WaTemplateHeaderFormat, 'TEXT'>;
  media_handle: string;
  media_key: string;
  media_url: string;
  filename: string;
}

export interface WaTemplateListQuery {
  status?: WaTemplateStatus | '';
  category?: WaTemplateCategory | '';
  search?: string;
}

export interface SaveWaTemplate {
  design: WaTemplateDesign;
  variable_bindings: WaTemplateBindings;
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
