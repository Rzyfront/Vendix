import { AI_POOL_TZ_OFFSET_MS } from './ai-pool';
import type { AiPoolUse } from './ai-pool-rates';

/**
 * QUI-1477 — what the month of the store's AI pool was spent on. The breakdown
 * lives next to the month counter and is written by the same atomic script, so
 * it always adds up to it.
 *
 * Pure data + pure functions: no Nest, no Redis.
 */
export const AI_POOL_KINDS = [
  'chat',
  'storefront',
  'image',
  'voice',
  'document',
  'other',
] as const;
export type AiPoolKind = (typeof AI_POOL_KINDS)[number];

export type AiPoolKindUnit = 'message' | 'image' | 'minute' | 'file';

const KIND_UNITS: Record<AiPoolKind, AiPoolKindUnit> = {
  chat: 'message',
  storefront: 'message',
  image: 'image',
  voice: 'minute',
  document: 'file',
  other: 'message',
};

export const AI_POOL_USE_KINDS: Record<AiPoolUse, AiPoolKind> = {
  image: 'image',
  voice: 'voice',
  dictation: 'voice',
  classification: 'other',
};

/** What a charge was for. Everything but `kind` is optional. */
export interface AiPoolUseDetail {
  kind: AiPoolKind;
  /** Images, or milliseconds of voice; the other kinds count `messageId`. */
  quantity?: number;
  /** Calls of the same message or file share it and count once. */
  messageId?: string;
  /** Person who used it; without one it was an automatic process. */
  userId?: number | null;
}

/** The kinds counted by their own quantity instead of by message. */
export function isMeasuredAiPoolKind(kind: AiPoolKind): boolean {
  return kind === 'image' || kind === 'voice';
}

/** Kind of an engine call, from its app and its feature category. */
export function aiPoolKindOf(
  appKey: string | null | undefined,
  category: string | null | undefined,
): AiPoolKind {
  if (appKey === 'vexi_storefront') return 'storefront';
  if (/_image_(generator|enhancer)$/.test(appKey ?? '')) return 'image';
  switch (category) {
    case 'conversations':
    case 'streaming_chat':
    case 'tool_agents':
    case 'vex_agent':
      return 'chat';
    case 'async_queue':
      return 'document';
    case 'realtime_voice':
      return 'voice';
    default:
      return 'other';
  }
}

/** `YYYY-MM-DD` of the Colombian day. */
export function aiPoolDay(at: Date): string {
  return new Date(at.getTime() + AI_POOL_TZ_OFFSET_MS).toISOString().slice(0, 10);
}

export const AI_POOL_STORE_CUSTOMERS = 'store';
export const AI_POOL_AUTOMATIC = 'auto';

/** Who a charge belongs to in the breakdown by person. */
export function aiPoolWho(
  kind: AiPoolKind,
  userId: number | null | undefined,
): string {
  if (kind === 'storefront') return AI_POOL_STORE_CUSTOMERS;
  return userId ? String(userId) : AI_POOL_AUTOMATIC;
}

/** The month broken down, before names and percentages. */
export interface AiPoolBreakdown {
  kinds: Map<AiPoolKind, { tokens: number; quantity: number }>;
  days: Map<string, { tokens: number; messages: number }>;
  people: Map<string, number>;
}

export function emptyAiPoolBreakdown(): AiPoolBreakdown {
  return { kinds: new Map(), days: new Map(), people: new Map() };
}

export function addToAiPoolBreakdown(
  out: AiPoolBreakdown,
  row: {
    kind: AiPoolKind;
    day: string;
    who: string;
    tokens: number;
    quantity: number;
  },
): void {
  const kind = out.kinds.get(row.kind) ?? { tokens: 0, quantity: 0 };
  kind.tokens += row.tokens;
  kind.quantity += row.quantity;
  out.kinds.set(row.kind, kind);
  const day = out.days.get(row.day) ?? { tokens: 0, messages: 0 };
  day.tokens += row.tokens;
  if (row.kind === 'chat' || row.kind === 'storefront') day.messages += row.quantity;
  out.days.set(row.day, day);
  out.people.set(row.who, (out.people.get(row.who) ?? 0) + row.tokens);
}

/** Redis hash (`t:`, `q:`, `d:`, `m:`, `u:`) → breakdown. */
export function parseAiPoolBreakdown(hash: Record<string, string>): AiPoolBreakdown {
  const out = emptyAiPoolBreakdown();
  for (const [field, raw] of Object.entries(hash)) {
    const value = parseInt(raw, 10);
    if (!Number.isFinite(value) || value <= 0) continue;
    const name = field.slice(2);
    const prefix = field.slice(0, 2);
    if (prefix === 't:' || prefix === 'q:') {
      const kind = (AI_POOL_KINDS as readonly string[]).includes(name)
        ? (name as AiPoolKind)
        : 'other';
      const entry = out.kinds.get(kind) ?? { tokens: 0, quantity: 0 };
      if (prefix === 't:') entry.tokens += value;
      else entry.quantity += value;
      out.kinds.set(kind, entry);
    } else if (prefix === 'd:' || prefix === 'm:') {
      const entry = out.days.get(name) ?? { tokens: 0, messages: 0 };
      if (prefix === 'd:') entry.tokens += value;
      else entry.messages += value;
      out.days.set(name, entry);
    } else if (prefix === 'u:') {
      out.people.set(name, (out.people.get(name) ?? 0) + value);
    }
  }
  return out;
}

/**
 * Splits `total` in whole parts proportional to `weights` (largest remainder):
 * the parts always add up to `total`.
 */
export function splitWhole(total: number, weights: number[]): number[] {
  const sum = weights.reduce((acc, w) => acc + Math.max(0, w), 0);
  if (sum <= 0 || total <= 0) return weights.map(() => 0);
  const exact = weights.map((w) => (Math.max(0, w) / sum) * total);
  const parts = exact.map(Math.floor);
  let rest = total - parts.reduce((acc, p) => acc + p, 0);
  const order = exact
    .map((value, index) => ({ index, fraction: value - Math.floor(value) }))
    .sort((a, b) => b.fraction - a.fraction || a.index - b.index);
  for (const { index } of order) {
    if (rest <= 0) break;
    parts[index] += 1;
    rest -= 1;
  }
  return parts;
}

export interface AiPoolDetailItem {
  kind: AiPoolKind;
  quantity: number;
  unit: AiPoolKindUnit;
  tokens: number;
  /** Whole share of what was spent in the month; the items add up to 100. */
  percent: number;
}

export function aiPoolDetailItems(breakdown: AiPoolBreakdown): AiPoolDetailItem[] {
  const rows = [...breakdown.kinds.entries()]
    .filter(([, value]) => value.tokens > 0)
    .sort((a, b) => b[1].tokens - a[1].tokens);
  const percents = splitWhole(100, rows.map(([, value]) => value.tokens));
  return rows.map(([kind, value], i) => ({
    kind,
    quantity:
      kind === 'voice'
        ? Math.round(value.quantity / 6_000) / 10
        : value.quantity,
    unit: KIND_UNITS[kind],
    tokens: value.tokens,
    percent: percents[i],
  }));
}

export interface AiPoolDetailDay {
  date: string;
  tokens: number;
  messages: number;
}

/** Every day from the first one with use to today; quiet days in 0. */
export function aiPoolDetailDays(
  breakdown: AiPoolBreakdown,
  now: Date,
): AiPoolDetailDay[] {
  const used = [...breakdown.days.keys()].sort();
  if (used.length === 0) return [];
  const today = aiPoolDay(now);
  const last = used[used.length - 1] > today ? used[used.length - 1] : today;
  const out: AiPoolDetailDay[] = [];
  for (
    let at = Date.parse(`${used[0]}T00:00:00Z`);
    at <= Date.parse(`${last}T00:00:00Z`);
    at += 24 * 60 * 60 * 1000
  ) {
    const date = new Date(at).toISOString().slice(0, 10);
    const day = breakdown.days.get(date);
    out.push({ date, tokens: day?.tokens ?? 0, messages: day?.messages ?? 0 });
  }
  return out;
}
