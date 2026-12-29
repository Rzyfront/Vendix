import { AI_POOL_TOKENS_PER_MESSAGE } from './ai-pool';

/**
 * QUI-1477 — what the uses that are not measured in tokens take from the
 * store's single AI pool. The super admin changes them without a release
 * (`platform_settings`, key `ai_pool_rates`); a change only applies to what is
 * spent afterwards. Chat and document reading keep spending their real tokens;
 * searches and the voice of the device spend nothing.
 *
 * Pure data + pure functions: no Nest, no Prisma.
 */
export const AI_POOL_RATES_SETTINGS_KEY = 'ai_pool_rates';

export interface AiPoolRates {
  /** One image created or edited. */
  image: number;
  /** One minute of generated voice (or of a live voice session). */
  voice_minute: number;
  /** One minute of dictation. */
  dictation_minute: number;
  /** One classification. */
  classification: number;
}

export const AI_POOL_RATE_FIELDS = [
  'image',
  'voice_minute',
  'dictation_minute',
  'classification',
] as const satisfies ReadonlyArray<keyof AiPoolRates>;

export const AI_POOL_DEFAULT_RATES: Readonly<AiPoolRates> = {
  image: 350_000,
  voice_minute: 320_000,
  dictation_minute: 6_400,
  classification: 1_600,
};

/** One whole Esencial month: anything above is a typing mistake. */
export const AI_POOL_RATE_MAX = 50_000_000;

export function isAiPoolRate(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= AI_POOL_RATE_MAX
  );
}

/** Stored value → rates; a missing or invalid field keeps its default. */
export function parseAiPoolRates(raw: unknown): AiPoolRates {
  const stored =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const rates: AiPoolRates = { ...AI_POOL_DEFAULT_RATES };
  for (const field of AI_POOL_RATE_FIELDS) {
    const value = stored[field];
    if (isAiPoolRate(value)) rates[field] = value;
  }
  return rates;
}

/** A use with an equivalence. Voice and dictation are measured in seconds. */
export type AiPoolUse = 'image' | 'voice' | 'dictation' | 'classification';

/** Tokens of `amount` images, seconds or classifications, rounded up. */
export function aiPoolUseTokens(
  rates: AiPoolRates,
  use: AiPoolUse,
  amount: number,
): number {
  if (!Number.isFinite(amount) || amount <= 0) return 0;
  switch (use) {
    case 'image':
      return Math.ceil(rates.image * amount);
    case 'voice':
      return Math.ceil((rates.voice_minute * amount) / 60);
    case 'dictation':
      return Math.ceil((rates.dictation_minute * amount) / 60);
    case 'classification':
      return Math.ceil(rates.classification * amount);
  }
}

export interface AiPoolRateView {
  kind: AiPoolUse;
  unit: 'image' | 'minute' | 'call';
  tokens: number;
  /** Presentation only, one decimal. */
  approx_messages: number;
}

/** The equivalences as every screen reads them. */
export function aiPoolRatesView(rates: AiPoolRates): AiPoolRateView[] {
  const row = (
    kind: AiPoolUse,
    unit: AiPoolRateView['unit'],
    tokens: number,
  ): AiPoolRateView => ({
    kind,
    unit,
    tokens,
    approx_messages: Math.round((tokens / AI_POOL_TOKENS_PER_MESSAGE) * 10) / 10,
  });
  return [
    row('image', 'image', rates.image),
    row('voice', 'minute', rates.voice_minute),
    row('dictation', 'minute', rates.dictation_minute),
    row('classification', 'call', rates.classification),
  ];
}
