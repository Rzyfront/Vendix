jest.mock('../../../../../ai-engine/ai-engine.service', () => ({ AIEngineService: class {} }));

import {
  cleanOccurredAt,
  normalizeClassification,
  normalizeNoticeExtraction,
  normalizeReceiptReading,
} from './payment-ai.schemas';

describe('payment-ai normalizers', () => {
  it('normalizes a receipt reading', () => {
    expect(
      normalizeReceiptReading({
        amount: 150000,
        currency: 'COP',
        occurred_at: '2026-12-08T14:30',
        bank: '  Bancolombia ',
        payer_name: '',
        reference: 'R-1',
        destination_account_last4: '000-123 4567',
        scheduled: 'true',
        edit_signals: ['a', 2, 'x'.repeat(300), 'b', 'c', 'd', 'e'],
        confidence: 87.6,
      }),
    ).toEqual({
      amount: 150000,
      currency: 'COP',
      occurred_at: '2026-12-08T14:30',
      bank: 'Bancolombia',
      payer_name: null,
      reference: 'R-1',
      destination_account_last4: '4567',
      scheduled: false,
      edit_signals: ['a', 'x'.repeat(120), 'b', 'c', 'd'],
      confidence: 88,
    });
  });

  it('rejects invalid values', () => {
    const r = normalizeReceiptReading({
      amount: -5,
      currency: 'cop',
      occurred_at: '2026-02-31',
      destination_account_last4: '12',
      confidence: 'alta',
      scheduled: true,
    });
    expect(r).toMatchObject({
      amount: null,
      currency: null,
      occurred_at: null,
      destination_account_last4: null,
      confidence: null,
      scheduled: true,
      edit_signals: [],
    });
    expect(normalizeReceiptReading({ amount: Infinity }).amount).toBeNull();
    expect(normalizeReceiptReading('garbage').amount).toBeNull();
    expect(normalizeReceiptReading({ confidence: 400 }).confidence).toBe(100);
    expect(normalizeReceiptReading({ bank: 'y'.repeat(500) }).bank).toHaveLength(200);
  });

  it('validates occurred_at shape and real dates', () => {
    expect(cleanOccurredAt('2026-12-08')).toBe('2026-12-08');
    expect(cleanOccurredAt('2026-12-08T25:00')).toBeNull();
    expect(cleanOccurredAt('2026-12-08 10:00')).toBeNull();
    expect(cleanOccurredAt('2026-13-01')).toBeNull();
  });

  it('normalizes a notice extraction with strict boolean', () => {
    expect(normalizeNoticeExtraction({ is_transfer_received: 1, amount: 10 }).is_transfer_received).toBe(false);
    expect(normalizeNoticeExtraction({ is_transfer_received: true, amount: 10 })).toMatchObject({
      is_transfer_received: true,
      amount: 10,
    });
  });

  it('normalizes a classification', () => {
    expect(normalizeClassification({ verdict: 'CONSISTENT', confidence: 85, reason: ' ok ' })).toEqual({
      verdict: 'CONSISTENT',
      confidence: 0.85,
      reason: 'ok',
    });
    expect(normalizeClassification({ verdict: 'CONSISTENT', confidence: 0.4 })?.confidence).toBe(0.4);
    expect(normalizeClassification({ verdict: 'CONSISTENT', confidence: 900 })?.confidence).toBe(1);
    expect(normalizeClassification({ verdict: 'MAYBE', confidence: 1 })).toBeNull();
  });
});
