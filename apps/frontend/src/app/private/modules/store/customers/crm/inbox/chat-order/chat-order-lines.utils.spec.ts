import {
  lineFromDraft,
  lineNote,
  manualLine,
  mergeLines,
  noteSays,
  partialAmount,
  paymentAmounts,
  paymentMismatch,
  paymentsIssue,
  returnedLines,
  reviewRequests,
  stillPending,
  touch,
  unappliedRequests,
  unmatchedRequests,
  withProduct,
} from './chat-order-lines.utils';
import type { ChatOrderLine } from './chat-order-lines.utils';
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
    { product_id: 1, name: 'Hamburguesa clásica', score: 86, variant_id: null, option_ids: [], matched_additions: [], unmatched_additions: [], review_additions: [] },
    { product_id: 2, name: 'Hamburguesa doble', score: 84, variant_id: 21, option_ids: [5], matched_additions: [{ option_id: 5, text: 'queso' }], unmatched_additions: ['tocineta'], review_additions: [] },
  ],
  ...extra,
});

/** The line takes everything that was read for it. */
const all = (line: ChatOrderLine) => ({ product_name: null, option_ids: line.option_ids, option_names: [] as string[] });

describe('chat order lines (QUI-1312)', () => {
  it('the best option comes chosen and another one changes with a tap', () => {
    const line = lineFromDraft(draftLine());
    expect(line.product_id).toBe(1);
    const other = withProduct(line, 2);
    expect([other.product_id, other.variant_id, other.option_ids]).toEqual([2, 21, [5]]);
    expect(lineNote(other, all(other))).toBe('sin cebolla, tocineta');
  });

  it('what was not found keeps the words of the customer and has no product', () => {
    const line = lineFromDraft(draftLine({ status: 'not_found', candidates: [], product_text: 'malteada' }));
    expect(line.product_id).toBeNull();
    expect(line.phrase).toBe('dos hamburguesas sin cebolla');
  });

  it('an add-on to review stays in the note until the person chooses', () => {
    const [first] = draftLine().candidates;
    const line = lineFromDraft(
      draftLine({ candidates: [{ ...first, option_ids: [5], matched_additions: [{ option_id: 5, text: 'doble queso' }], unmatched_additions: ['doble queso'], review_additions: ['doble queso'] }] }),
    );
    expect(reviewRequests(line, all(line))).toEqual(['doble queso']);
    expect(lineNote(line, all(line))).toBe('sin cebolla, doble queso');
    expect(reviewRequests({ ...line, touched: touch(line, 'options') }, all(line))).toEqual([]);
  });

  it('an add-on found that the line does not take goes to the note and to review', () => {
    const [first] = draftLine().candidates;
    const line = lineFromDraft(
      draftLine({
        note: null,
        candidates: [{
          ...first,
          option_ids: [5, 6],
          matched_additions: [{ option_id: 5, text: 'bbq' }, { option_id: 6, text: 'rosada' }],
        }],
      }),
    );
    const taken = { product_name: 'Alitas', option_ids: [5], option_names: ['BBQ'] };
    expect(reviewRequests(line, taken)).toEqual(['rosada']);
    expect(lineNote(line, taken)).toBe('rosada');
    expect(lineNote(line, { ...taken, option_ids: [] })).toBe('bbq, rosada');
    expect(lineNote(line, all(line))).toBe('');
  });

  it('the product it already has is only confirmed, with everything of the line', () => {
    const line: ChatOrderLine = {
      ...withProduct(lineFromDraft(draftLine()), 2),
      variant_id: 22,
      option_ids: [5, 6],
      option_notes: [{ option_id: 6, note: 'aparte' }],
      note: 'bien asada',
      measure: { label: '300 g', request: { quantity: 300 } },
      touched: ['options', 'note', 'quantity'],
    };
    expect(withProduct(line, 2)).toEqual({ ...line, touched: ['options', 'note', 'quantity', 'product'] });
    expect(withProduct(line, 1).option_ids).toEqual([]);
  });

  it('an add-on to review stays until the choice answers it, also after a new reading', () => {
    const [first] = draftLine().candidates;
    const draft = draftLine({
      additions: ['doble queso'],
      candidates: [{ ...first, option_ids: [5], matched_additions: [{ option_id: 5, text: 'doble queso' }], unmatched_additions: ['doble queso'], review_additions: ['doble queso'] }],
    });
    const line = lineFromDraft(draft);
    const taking = (option_ids: number[], ...option_names: string[]) => ({ product_name: 'Hamburguesa', option_ids, option_names });
    const before = taking([5], 'Queso');
    expect(stillPending(line, before, taking([5, 8], 'Queso', 'Medio'))).toEqual(['doble queso']);
    expect(stillPending(line, before, taking([9], 'Queso doble'))).toEqual([]);
    const chosen = { ...line, touched: touch(line, 'options'), pending_additions: ['doble queso'] };
    expect(lineNote(chosen, before)).toBe('sin cebolla, doble queso');
    expect(reviewRequests(mergeLines([chosen], [], [draft])[0], before)).toEqual(['doble queso']);
    const [gone] = mergeLines([chosen], [], [draftLine()]);
    expect(reviewRequests(gone, before)).toEqual([]);
  });

  it('the variant the name of the product already says is not missing', () => {
    const missing = (name: string, variant: string) =>
      unmatchedRequests(lineFromDraft(draftLine({ variant_text: variant })), { product_name: name, option_ids: [], option_names: [] });
    expect(missing('Coca Cola 1.5L', '1.5')).toEqual([]);
    expect(missing('Coca Cola 1,5 L', '1.5l')).toEqual([]);
    expect(missing('Pizza Grande', 'grande')).toEqual([]);
    expect(missing('Coca Cola 1.5L', '5')).toEqual(['5']);
    expect(missing('Coca Cola 2.5L', '1.5')).toEqual(['1.5']);
    expect(missing('Camiseta', 'M')).toEqual(['M']);
    expect(missing('Agua con gas', 'sin gas')).toEqual(['sin gas']);
    expect(missing('Agua sin gas', 'con gas')).toEqual(['con gas']);
    expect(missing('Agua sin gas', 'gas')).toEqual(['gas']);
  });

  it('a new reading keeps what the person changed and updates the rest', () => {
    const line = lineFromDraft(draftLine());
    const edited = { ...withProduct(line, 2), note: 'bien asada' };
    edited.touched = touch(edited, 'note');
    const [merged] = mergeLines([edited], [], [draftLine({ quantity: 3, message_id: 12, phrase: 'mejor tres' })]);
    expect(merged.quantity).toBe(3);
    expect(merged.phrase).toBe('mejor tres');
    expect(merged.product_id).toBe(2);
    expect(lineNote(merged, all(merged))).toBe('bien asada');
  });

  it('a quantity typed by hand wins over the new reading', () => {
    const line = lineFromDraft(draftLine());
    const edited = { ...line, quantity: 5, touched: touch(line, 'quantity') };
    expect(mergeLines([edited], [], [draftLine({ quantity: 3 })])[0].quantity).toBe(5);
  });

  describe('what is new about a field changed by hand is told, not lost', () => {
    const [first] = draftLine().candidates;
    const QUESO = { option_id: 5, text: 'queso' };
    const base = draftLine({ additions: ['queso'], candidates: [{ ...first, option_ids: [5], matched_additions: [QUESO] }] });
    const taking = (...names: string[]) => ({ product_name: 'Hamburguesa', option_ids: names.map((_, i) => 5 + i), option_names: names });
    const again = (change: Partial<ChatOrderLine>, next: Partial<ChatOrderDraftLine>) => {
      const line = { ...lineFromDraft(base), ...change };
      return mergeLines([line], [], [{ ...base, ...next }])[0];
    };

    it('the quantity, until it is the one asked for or it is settled', () => {
      const line = again({ quantity: 4, touched: ['quantity'] }, { quantity: 3 });
      expect(line.quantity).toBe(4);
      expect(unappliedRequests(line, taking('Queso')).asks).toEqual(['3 unidades']);
      expect(unappliedRequests({ ...line, quantity: 3 }, taking('Queso')).asks).toEqual([]);
      expect(unappliedRequests({ ...line, settled: line.read }, taking('Queso')).asks).toEqual([]);
      // Another reading that says the same does not hide it.
      const [later] = mergeLines([line], [], [{ ...base, quantity: 3 }]);
      expect(unappliedRequests(later, taking('Queso')).asks).toEqual(['3 unidades']);
    });

    it('the same reading as before says nothing', () => {
      const line = again({ quantity: 4, note: 'bien asada', option_ids: [], touched: ['quantity', 'note', 'options'] }, {});
      expect(unappliedRequests(line, taking())).toEqual({ asks: [], gone: [] });
    });

    it('an add-on and a size, and the add-on they no longer want', () => {
      const more = again({ touched: ['options'] }, {
        additions: ['queso', 'tocineta'],
        variant_text: 'grande',
        candidates: [{ ...first, variant_id: 21, option_ids: [5, 6], matched_additions: [QUESO, { option_id: 6, text: 'tocineta' }] }],
      });
      expect(unappliedRequests(more, taking('Queso')).asks).toEqual(['tocineta']);
      expect(lineNote(more, taking('Queso'))).toBe('sin cebolla, grande');
      const sized = { ...more, variant_id: 20 };
      expect(unappliedRequests(sized, taking('Queso')).asks).toEqual(['grande', 'tocineta']);
      expect(unappliedRequests({ ...sized, variant_id: 21 }, taking('Queso', 'Tocineta')).asks).toEqual([]);
      const less = again({ touched: ['options'] }, { additions: [], candidates: [first] });
      expect(unappliedRequests(less, taking('Queso')).gone).toEqual(['queso']);
      expect(unappliedRequests(less, taking()).gone).toEqual([]);
    });

    it('the note, and never says an add-on is in a note that does not have it', () => {
      const line = again({ note: 'bien asada', touched: ['note'] }, {
        note: 'sin cebolla, sin tomate',
        additions: ['queso', 'jalapeño'],
        candidates: [{ ...first, option_ids: [5], matched_additions: [QUESO], unmatched_additions: ['jalapeño'] }],
      });
      expect(lineNote(line, taking('Queso'))).toBe('bien asada');
      expect(unappliedRequests(line, taking('Queso')).asks).toEqual(['sin tomate']);
      expect(unmatchedRequests(line, taking('Queso'))).toEqual(['jalapeño']);
      expect(noteSays(line.note, 'jalapeño')).toBeFalse();
      expect(noteSays('sin cebolla', 'cebolla')).toBeFalse();
      const typed = again({ note: 'sin cebolla y bien asada', touched: ['note'] }, { note: 'con todo' });
      expect(unappliedRequests(typed, taking('Queso'))).toEqual({ asks: ['con todo'], gone: ['sin cebolla'] });
    });

    it('choosing the add-ons keeps in the note what the store does not have', () => {
      const line = lineFromDraft({
        ...base,
        candidates: [{ ...first, unmatched_additions: ['jalapeño', 'doble queso'], review_additions: ['doble queso'] }],
      });
      expect(lineNote({ ...line, touched: ['options'] }, taking('Queso'))).toBe('sin cebolla, jalapeño');
    });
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

  it('a changed line that is no longer asked for stays, but asks if it goes', () => {
    const coke = draftLine({ key: '10-1', phrase: 'una coca', product_text: 'coca', candidates: [{ ...draftLine().candidates[0], product_id: 3 }] });
    const lemonade = draftLine({ key: '11-0', message_id: 11, phrase: 'mejor una limonada', product_text: 'limonada', candidates: [{ ...draftLine().candidates[0], product_id: 4 }] });
    const chosen = withProduct(lineFromDraft(coke), 3);
    const changed = mergeLines([lineFromDraft(draftLine()), chosen], [], [draftLine(), lemonade]);
    expect(changed.map((l) => [l.product_text, l.dropped])).toEqual([['hamburguesa', null], ['limonada', null], ['coca', 'ask']]);
    // Still undecided after another reading; once kept it is not asked again.
    expect(mergeLines([changed[2]], [], [])[0].dropped).toBe('ask');
    expect(mergeLines([{ ...changed[2], dropped: 'keep' }], [], [])[0].dropped).toBe('keep');
    // The messages ask for it again: nothing to decide.
    const [back] = mergeLines([{ ...changed[2], dropped: 'keep' }], [], [coke]);
    expect([back.product_id, back.dropped]).toEqual([3, null]);
    expect(mergeLines([withProduct(manualLine('manual-1'), 9)], [], [])[0].dropped).toBeNull();
  });

  it('a removed product that another message asks for again is named', () => {
    const removed = [lineFromDraft(draftLine())];
    const again = mergeLines([], removed, [draftLine(), draftLine({ key: '12-1', message_id: 12 })]);
    expect(again.length).toBe(1);
    expect(returnedLines([], removed, again)).toEqual(['hamburguesa']);
    expect(returnedLines(again, removed, again)).toEqual([]);
    expect(returnedLines([], [], again)).toEqual([]);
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

  it('a split that does not add up to the total is said, short or over', () => {
    const rows = [
      { method_id: 1, amount: 20000 },
      { method_id: 7, amount: 30000 },
    ];
    expect(paymentMismatch(rows, 60000)).toEqual({ said: 30000, rest: 40000 });
    expect(paymentMismatch(rows, 45000)).toEqual({ said: 30000, rest: 25000 });
    expect(paymentMismatch(rows, 50000)).toBeNull();
    expect(paymentMismatch([rows[0], { method_id: 7, amount: null }], 60000)).toBeNull();
    expect(paymentMismatch([rows[1]], 60000)).toBeNull();
    // What stops the order is said first.
    expect(paymentMismatch(rows, 20000)).toBeNull();
  });

  it('a single payment for less than the total keeps its amount', () => {
    expect(partialAmount([{ method_id: 7, amount: 50000 }], 80000)).toBe(50000);
    expect(partialAmount([{ method_id: 7, amount: 80000 }], 80000)).toBeNull();
    expect(partialAmount([{ method_id: 7, amount: null }], 80000)).toBeNull();
    expect(partialAmount([{ method_id: 7, amount: 5 }, { method_id: 1, amount: null }], 80000)).toBeNull();
  });
});
