import type {
  AiPoolStatusView,
  AiPoolWindowView,
} from '../../../core/services/subscription-access.service';

/** Test data (invented). */
export function aiWindow(
  key: AiPoolWindowView['key'],
  percent: number,
  level: AiPoolWindowView['level'] = 'ok',
  resets_at: string | null = '2026-12-28T16:20:00',
): AiPoolWindowView {
  return {
    key,
    tokens_used: percent * 100_000,
    tokens_cap: 10_000_000,
    approx_messages_used: Math.floor(percent / 2),
    approx_messages_cap: 50,
    percent,
    level,
    resets_at,
  };
}

export function aiPool(
  windows: AiPoolWindowView[],
  extra: Partial<AiPoolStatusView> = {},
): AiPoolStatusView {
  return {
    tier: 'esencial',
    tier_label: 'IA Esencial',
    tier_icon: 'sparkles',
    windows,
    level: 'ok',
    paused_by: null,
    paused_until: null,
    warning: null,
    source: 'plan',
    ...extra,
  };
}
