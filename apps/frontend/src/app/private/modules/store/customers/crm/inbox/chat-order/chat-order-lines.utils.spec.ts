import {
  lineFromDraft,
  lineNote,
  manualLine,
  mergeLines,
  paymentAmounts,
  paymentsIssue,
  reviewRequests,
  touch,
  withProduct,
} from './chat-order-lines.utils';
import type { ChatOrderDraftLine } from './chat-order.interface';

const draftLine = (extra: Partial<ChatOrderDraftLine> = {}): ChatOrderDraftLine => ({
  key: '10-0',
  phrase: 'dos hamburguesas sin cebolla',
  message_id: 10,
  product_text: 'hamburguesa',
  variant_text: null,
  quantity: 2,
  note: 'sin cebolla',
  status: 'doubtful',
  additions: [],
  candidates: [
    { product_id: 1, name: 'Hamburguesa clásica', score: 86, variant_id: null, option_ids: [], unmatched_additions: [], review_additions: [] },
    { product_id: 2, name: 'Hamburguesa doble', score: 84, variant_id: 21, option_ids: [5], unmatched_additions: ['tocineta'], review_additions: [] },
  ],
  ...extra,
});

describe('chat order lines (QUI-1312)', () => {
  it('the best option comes chosen and another one changes with a tap', () => {
    const line = lineFromDraft(draftLine());
    expect(line.product_id).toBe(1);
    const other = withProduct(line, 2);
    expect([other.product_id, other.variant_id, other.option_ids]).toEqual([2, 21, [5]]);
    expect(lineNote(other)).toBe('sin cebolla, tocineta');
  });

  it('what was not found keeps the words of the customer and has no product', () => {
    const line = lineFromDraft(draftLine({ status: 'not_found', candidates: [], product_text: 'malteada' }));
    expect(line.product_id).toBeNull();
    expect(line.phrase).toBe('dos hamburguesas sin cebolla');
  });

  it('an add-on to review stays in the note until the person chooses', () => {
    const [first] = draftLine().candidates;
    const line = lineFromDraft(
      draftLine({ candidates: [{ ...first, option_ids: [5], unmatched_additions: ['doble queso'], review_additions: ['doble queso'] }] }),
    );
    expect(reviewRequests(line)).toEqual(['doble queso']);
    expect(lineNote(line)).toBe('sin cebolla, doble queso');
    expect(reviewRequests({ ...line, touched: touch(line, 'options') })).toEqual([]);
  });

  it('a new reading keeps what the person changed and updates the rest', () => {
    const line = lineFromDraft(draftLine());
    const edited = { ...withProduct(line, 2), note: 'bien asada' };
    edited.touched = touch(edited, 'note');
    const [merged] = mergeLines([edited], [], [draftLine({ quantity: 3, message_id: 12, phrase: 'mejor tres' })]);
    expect(merged.quantity).toBe(3);
    expect(merged.phrase).toBe('mejor tres');
    expect(merged.product_id).toBe(2);
    expect(lineNote(merged)).toBe('bien asada');
  });

  it('a quantity typed by hand wins over the new reading', () => {
    const line = lineFromDraft(draftLine());
    const edited = { ...line, quantity: 5, touched: touch(line, 'quantity') };
    expect(mergeLines([edited], [], [draftLine({ quantity: 3 })])[0].quantity).toBe(5);
  });

  it('a removed line does not come back, but a new request of the same product does', () => {
    const line = lineFromDraft(draftLine());
    expect(mergeLines([], [line], [draftLine()])).toEqual([]);
    const again = draftLine({ key: '11-0', message_id: 11, phrase: 'y otra hamburguesa', quantity: 1 });
    expect(mergeLines([], [line], [draftLine(), again]).map((l) => l.phrase)).toEqual(['y otra hamburguesa']);
  });

  it('of two equal products only the removed one stays out', () => {
    const onion = draftLine({ phrase: 'una sin cebolla', quantity: 1 });
    const full = draftLine({ key: '10-1', phrase: 'una con todo', note: 'con todo', quantity: 1 });
    const again = mergeLines([lineFromDraft(onion)], [lineFromDraft(full)], [onion, full]);
    expect(again.map((l) => l.note)).toEqual(['sin cebolla']);
    const other = mergeLines([lineFromDraft(full)], [lineFromDraft(onion)], [onion, full]);
    expect(other.map((l) => l.note)).toEqual(['con todo']);
  });

  it('a weak match shows its options without choosing one', () => {
    const [first] = draftLine().candidates;
    const line = lineFromDraft(draftLine({ candidates: [{ ...first, score: 46 }] }));
    expect(line.product_id).toBeNull();
    expect(line.candidates.length).toBe(1);
  });

  it('the price tier applied by hand survives a new reading', () => {
    const tier = { id: 7, name: 'Mayorista' } as ReturnType<typeof lineFromDraft>['price_tier'];
    const line = { ...lineFromDraft(draftLine()), price_tier: tier };
    expect(mergeLines([line], [], [draftLine({ quantity: 3 })])[0].price_tier).toBe(tier);
  });

  it('lines added by hand stay; untouched lines of a removed message leave', () => {
    const manual = withProduct(manualLine('manual-1'), 9);
    const merged = mergeLines([lineFromDraft(draftLine()), manual], [], []);
    expect(merged.map((l) => l.key)).toEqual(['manual-1']);
  });

  it('two equal requests stay as two lines with their own key', () => {
    const merged = mergeLines([lineFromDraft(draftLine())], [], [draftLine(), draftLine()]);
    expect(merged.length).toBe(2);
    expect(new Set(merged.map((l) => l.key)).size).toBe(2);
  });

  it('a split payment gives the rest of the total to the last method', () => {
    const rows = [
      { method_id: 1, amount: 20000 },
      { method_id: 7, amount: null },
    ];
    expect(paymentAmounts(rows, 45000.5)).toEqual([20000, 25000.5]);
    expect(paymentsIssue(rows, 45000.5)).toBeNull();
    expect(paymentsIssue(rows, 20000)).toContain('sumar el total');
    expect(paymentsIssue([rows[0], { method_id: null, amount: null }], 45000)).toContain('método');
    expect(paymentsIssue([{ method_id: null, amount: null }], 45000)).toBeNull();
  });
});
