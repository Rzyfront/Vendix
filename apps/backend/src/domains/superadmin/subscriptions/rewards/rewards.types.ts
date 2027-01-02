export const REWARD_KINDS = ['ai_topup', 'plan_days', 'plan_upgrade'] as const;
export type RewardKind = (typeof REWARD_KINDS)[number];

/** Days Vendix gives: more of the same plan, or of a better one. */
export const REWARD_DAYS = [15, 30] as const;

export const REWARD_NOTICE_STATUSES = [
  'pending',
  'sent',
  'failed',
  /** Nobody to write to. */
  'no_address',
  /** Vendix WhatsApp is off for the store. */
  'off',
  /** Nobody in the store connected their phone. */
  'not_linked',
  /** Meta has not approved the message yet. */
  'template_pending',
  /** Monthly limit of messages of the store. */
  'limit',
  /** Meta did not confirm: it may have arrived. */
  'unknown',
] as const;
export type RewardNoticeStatus = (typeof REWARD_NOTICE_STATUSES)[number];

export interface RewardNoticeResult {
  admin_email_status: RewardNoticeStatus;
  store_email_status: RewardNoticeStatus;
  whatsapp_status: RewardNoticeStatus;
}

export interface RewardView extends RewardNoticeResult {
  id: number;
  store: { id: number; name: string; organization_name: string | null };
  kind: RewardKind;
  summary: string;
  reason: string;
  valid_until: Date | null;
  granted_by: string | null;
  created_at: Date;
  /** When the owner closed the notice in the panel of the store. */
  seen_at: Date | null;
}
