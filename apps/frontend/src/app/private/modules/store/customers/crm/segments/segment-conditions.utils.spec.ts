import { GroupDraft, usedFieldValues, withMissingOptions } from './segments.utils';
import {
  ConditionLabels,
  SEGMENT_TEMPLATES,
  conditionsFromFilter,
  draftFromTemplate,
  filterFromConditions,
  newCondition,
  segmentSentence,
} from './segment-conditions.utils';

const labels: ConditionLabels = {
  tags: new Map([['4', 'Mayorista']]),
  stages: new Map([['12', 'Negociación']]),
  ads: new Map([['7', 'Black Friday']]),
  adCampaigns: new Map([['3', 'Navidad']]),
  money: (amount) => `$${amount.toLocaleString('es-CO')}`,
};

describe('segment conditions (QUI-1134)', () => {
  it('builds «inactive for more than 60 days» from its template without typing anything', () => {
    const template = SEGMENT_TEMPLATES.find((item) => item.key === 'inactive')!;
    const draft = draftFromTemplate(template);
    expect(filterFromConditions(draft)).toEqual({
      op: 'and',
      rules: [{ field: 'last_order_at', cmp: 'older_than_days', value: 60 }],
    });
    expect(segmentSentence(draft, labels)).toBe('Clientes que no compran hace más de 60 días.');
  });

  it('offers the six frequent templates and all of them produce a valid filter', () => {
    expect(SEGMENT_TEMPLATES.map((item) => item.key)).toEqual([
      'new',
      'frequent',
      'inactive',
      'vip',
      'birthday',
      'abandoned_cart',
    ]);
    for (const template of SEGMENT_TEMPLATES) {
      expect(filterFromConditions(draftFromTemplate(template))).not.toBeNull();
    }
  });

  it('summarizes several conditions in one business sentence', () => {
    const draft = {
      op: 'and' as const,
      conditions: [
        newCondition('city', 'Bogotá'),
        newCondition('orders_at_least', '3'),
        newCondition('bought_within_days', '90'),
      ],
    };
    expect(segmentSentence(draft, labels)).toBe(
      'Clientes que viven en Bogotá, compraron al menos 3 veces y compraron en los últimos 90 días.',
    );
    expect(segmentSentence({ ...draft, op: 'or' }, labels)).toContain(' o compraron en los últimos 90 días.');
  });

  it('names tags, stages and amounts in the sentence', () => {
    const draft = {
      op: 'and' as const,
      conditions: [
        newCondition('has_tag', '4'),
        newCondition('stage', '12'),
        newCondition('spent_at_least', '500000'),
      ],
    };
    expect(segmentSentence(draft, labels)).toBe(
      `Clientes que tienen la etiqueta «Mayorista», están en la etapa «Negociación» y gastaron al menos ${labels.money(500000)}.`,
    );
  });

  it('leaves the filter empty while a condition is incomplete', () => {
    const draft = { op: 'and' as const, conditions: [newCondition('has_tag', ''), newCondition('inactive_days', '0')] };
    expect(filterFromConditions(draft)).toBeNull();
    expect(segmentSentence(draft, labels)).toBe('Elige al menos una condición para ver a quién incluye.');
    expect(filterFromConditions({ op: 'and', conditions: [] })).toBeNull();
  });

  it('reopens a saved segment with the same conditions it was created with', () => {
    const draft = {
      op: 'or' as const,
      conditions: [
        newCondition('orders_at_least', '3'),
        newCondition('spent_at_least', '250000'),
        newCondition('inactive_days', '60'),
        newCondition('bought_within_days', '30'),
        newCondition('never_bought'),
        newCondition('new_within_days', '15'),
        newCondition('has_tag', '4'),
        newCondition('without_tag', '5'),
        newCondition('stage', '12'),
        newCondition('city', 'Riohacha'),
        newCondition('birthday', 'next_month'),
        newCondition('abandoned_cart', '7'),
        newCondition('rfm', 'En riesgo'),
      ],
    };
    const filter = filterFromConditions(draft)!;
    const reopened = conditionsFromFilter(filter)!;
    expect(reopened.op).toBe('or');
    expect(reopened.conditions.map(({ kind, value }) => ({ kind, value }))).toEqual(
      draft.conditions.map(({ kind, value }) => ({ kind, value })),
    );
    expect(filterFromConditions(reopened)).toEqual(filter);
  });

  it('sends segments it cannot show as guided conditions to the advanced builder', () => {
    expect(
      conditionsFromFilter({ op: 'and', rules: [{ field: 'total_spent', cmp: 'lte', value: 10 }] }),
    ).toBeNull();
    expect(
      conditionsFromFilter({
        op: 'and',
        rules: [{ op: 'or', rules: [{ field: 'tag', cmp: 'eq', value: 4 }] }],
      }),
    ).toBeNull();
    expect(conditionsFromFilter({ op: 'and', rules: [] })).toBeNull();
  });

  it('maps «llegó por el anuncio / la campaña» to meta_ad / meta_ad_campaign rules and back (QUI-1216)', () => {
    const draft = {
      op: 'and' as const,
      conditions: [newCondition('from_ad', '7'), newCondition('from_ad_campaign', '3')],
    };
    const filter = filterFromConditions(draft);
    expect(filter).toEqual({
      op: 'and',
      rules: [
        { field: 'meta_ad', cmp: 'eq', value: 7 },
        { field: 'meta_ad_campaign', cmp: 'eq', value: 3 },
      ],
    });
    expect(conditionsFromFilter(filter)?.conditions.map((c) => [c.kind, c.value])).toEqual([
      ['from_ad', '7'],
      ['from_ad_campaign', '3'],
    ]);
    expect(segmentSentence(draft, labels)).toBe(
      'Clientes que llegaron por el anuncio «Black Friday» y llegaron por la campaña «Navidad».',
    );
    expect(filterFromConditions({ op: 'and', conditions: [newCondition('from_ad')] })).toBeNull();
  });
});

describe('saved ad rules whose ad or campaign was deleted (QUI-1216)', () => {
  const draft: GroupDraft = {
    uid: 1,
    op: 'and',
    rules: [{ uid: 2, field: 'meta_ad_campaign', cmp: 'eq', value: '9', value2: '', multi: [] }],
    groups: [
      {
        uid: 3,
        op: 'or',
        rules: [{ uid: 4, field: 'meta_ad_campaign', cmp: 'in', value: '', value2: '', multi: ['3', '8'] }],
        groups: [],
      },
    ],
  };

  it('collects the values a field uses anywhere in the draft', () => {
    expect(usedFieldValues(draft, 'meta_ad_campaign')).toEqual(['9', '3', '8']);
    expect(usedFieldValues(draft, 'meta_ad')).toEqual([]);
  });

  it('keeps an option for each used id that no longer exists', () => {
    const options = [{ value: '3', label: 'Navidad' }];
    expect(withMissingOptions(options, ['9', '3', '8', ''], '(campaña eliminada)')).toEqual([
      { value: '3', label: 'Navidad' },
      { value: '9', label: '(campaña eliminada)' },
      { value: '8', label: '(campaña eliminada)' },
    ]);
    expect(withMissingOptions(options, [], '(campaña eliminada)')).toEqual(options);
  });
});
