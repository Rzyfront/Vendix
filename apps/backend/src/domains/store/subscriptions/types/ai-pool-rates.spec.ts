import { approxMessagesText, deriveAiPoolLimits, evaluateAiPool, aiPoolShortWindow } from './ai-pool';
import {
  AI_POOL_DEFAULT_RATES,
  aiPoolRatesView,
  aiPoolUseTokens,
  parseAiPoolRates,
} from './ai-pool-rates';
import {
  addToAiPoolBreakdown,
  aiPoolDetailDays,
  aiPoolDetailItems,
  aiPoolKindOf,
  emptyAiPoolBreakdown,
  parseAiPoolBreakdown,
  splitWhole,
} from './ai-pool-detail';

/** QUI-1477 — equivalences and breakdown of the single AI balance. */
describe('AI pool rates (QUI-1477)', () => {
  it('starts with the equivalences of the ticket', () => {
    const rates = AI_POOL_DEFAULT_RATES;
    expect(aiPoolUseTokens(rates, 'image', 1)).toBe(350_000);
    expect(aiPoolUseTokens(rates, 'voice', 60)).toBe(320_000);
    expect(aiPoolUseTokens(rates, 'dictation', 60)).toBe(6_400);
    expect(aiPoolUseTokens(rates, 'classification', 1)).toBe(1_600);
  });

  it('charges the seconds of voice, not whole minutes, and nothing for nothing', () => {
    expect(aiPoolUseTokens(AI_POOL_DEFAULT_RATES, 'voice', 1.5)).toBe(8_000);
    for (const amount of [0, -3, Number.NaN])
      expect(aiPoolUseTokens(AI_POOL_DEFAULT_RATES, 'voice', amount)).toBe(0);
  });

  it('a stored value that is missing or invalid keeps its default', () => {
    expect(
      parseAiPoolRates({ image: 500_000, voice_minute: -1, dictation_minute: '9' }),
    ).toEqual({ ...AI_POOL_DEFAULT_RATES, image: 500_000 });
    for (const raw of [null, [], 'x', 3])
      expect(parseAiPoolRates(raw)).toEqual(AI_POOL_DEFAULT_RATES);
  });

  it('tells the rates in approximate messages', () => {
    expect(
      aiPoolRatesView(AI_POOL_DEFAULT_RATES).map((r) => [r.kind, r.unit, r.approx_messages]),
    ).toEqual([
      ['image', 'image', 1.8],
      ['voice', 'minute', 1.6],
      ['dictation', 'minute', 0],
      ['classification', 'call', 0],
    ]);
    expect(approxMessagesText(350_000)).toBe('unos 2 mensajes');
    expect(approxMessagesText(320_000)).toBe('1 mensaje y medio');
    expect(approxMessagesText(200_000)).toBe('1 mensaje');
    expect(approxMessagesText(500_000)).toBe('unos 2 mensajes y medio');
    expect(approxMessagesText(1_600)).toBe('menos de medio mensaje');
  });
});

describe('room for an image (QUI-1477)', () => {
  const periods = {
    monthStartsAt: new Date('2026-12-01T00:00:00Z'),
    monthEndsAt: new Date('2027-01-01T00:00:00Z'),
    weekStartsAt: new Date('2026-12-01T00:00:00Z'),
    weekEndsAt: new Date('2026-12-08T00:00:00Z'),
  };
  const status = (monthly: number, used: number) =>
    evaluateAiPool(
      deriveAiPoolLimits('esencial', monthly),
      { month: used, week: used, window: { tokens: used, startedAt: periods.monthStartsAt } },
      periods,
    );

  it('names the window where it does not fit', () => {
    expect(aiPoolShortWindow(status(50_000_000, 9_700_000), 350_000)?.key).toBe('window');
    expect(aiPoolShortWindow(status(50_000_000, 9_650_000), 350_000)).toBeNull();
  });

  it('a small custom plan can still use its fresh window', () => {
    expect(aiPoolShortWindow(status(1_000_000, 0), 350_000)).toBeNull();
    expect(aiPoolShortWindow(status(1_000_000, 1), 350_000)?.key).toBe('window');
  });
});

describe('AI pool breakdown (QUI-1477)', () => {
  it('classifies every use', () => {
    expect(aiPoolKindOf('vexi_storefront', 'conversations')).toBe('storefront');
    expect(aiPoolKindOf('vex_assistant', 'conversations')).toBe('chat');
    expect(aiPoolKindOf('rut_scanner', 'async_queue')).toBe('document');
    expect(aiPoolKindOf('product_image_generator', 'async_queue')).toBe('image');
    expect(aiPoolKindOf('vexi_voice_stt', 'realtime_voice')).toBe('voice');
    expect(aiPoolKindOf('product_description', 'text_generation')).toBe('other');
    expect(aiPoolKindOf(null, null)).toBe('other');
  });

  it('whole parts always add up to the total', () => {
    expect(splitWhole(100, [1, 1, 1])).toEqual([34, 33, 33]);
    expect(splitWhole(7, [0, 5, 2]).reduce((a, b) => a + b, 0)).toBe(7);
    expect(splitWhole(10, [0, 0])).toEqual([0, 0]);
  });

  it('items go from most to least, add up to 100 % and count minutes of voice', () => {
    const items = aiPoolDetailItems(
      parseAiPoolBreakdown({
        since: '1',
        't:chat': '600',
        'q:chat': '4',
        't:voice': '300',
        'q:voice': '90000',
        't:image': '100',
        'q:image': '2',
      }),
    );
    expect(items).toEqual([
      { kind: 'chat', quantity: 4, unit: 'message', tokens: 600, percent: 60 },
      { kind: 'voice', quantity: 1.5, unit: 'minute', tokens: 300, percent: 30 },
      { kind: 'image', quantity: 2, unit: 'image', tokens: 100, percent: 10 },
    ]);
  });

  it('days run from the first use to today in Colombia, quiet days in 0', () => {
    const breakdown = emptyAiPoolBreakdown();
    addToAiPoolBreakdown(breakdown, {
      kind: 'chat',
      day: '2026-12-30',
      who: '1',
      tokens: 10,
      quantity: 1,
    });
    // 03:00 UTC of the 2nd is still the 1st in Colombia.
    expect(aiPoolDetailDays(breakdown, new Date('2027-01-02T03:00:00Z'))).toEqual([
      { date: '2026-12-30', tokens: 10, messages: 1 },
      { date: '2026-12-31', tokens: 0, messages: 0 },
      { date: '2027-01-01', tokens: 0, messages: 0 },
    ]);
  });
});
