import {
  GroupDraft,
  draftFromFilter,
  filterFromDraft,
  offeredOptions,
  operatorsOf,
  fieldDef,
  stageOptions,
  usedFieldValues,
  withMissingOptions,
} from './segments.utils';
import {
  ConditionLabels,
  SEGMENT_TEMPLATES,
  conditionsFromFilter,
  draftFromTemplate,
  filterFromConditions,
  newCondition,
  pipelineSegmentPreset,
  segmentSentence,
  stageSegmentPreset,
} from './segment-conditions.utils';

const labels: ConditionLabels = {
  tags: new Map([['4', 'Mayorista']]),
  stages: new Map([['12', 'Negociación']]),
  pipelines: new Map([['1', 'Ventas'], ['2', 'Postventa']]),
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
    const shape = (items: typeof draft.conditions) =>
      items.map(({ kind, value, values }) => ({ kind, value, values }));
    expect(shape(reopened.conditions)).toEqual(shape(draft.conditions));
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
    expect(conditionsFromFilter(filter)?.conditions.map((c) => [c.kind, c.values])).toEqual([
      ['from_ad', ['7']],
      ['from_ad_campaign', ['3']],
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

describe('segments by whole pipeline and several values (QUI-1480)', () => {
  it('counts only open opportunities unless the user adds won or lost ones', () => {
    const open = { op: 'and' as const, conditions: [newCondition('pipeline', '1')] };
    expect(filterFromConditions(open)?.rules).toEqual([{ field: 'pipeline', cmp: 'eq', value: 1 }]);
    expect(segmentSentence(open, labels)).toBe('Clientes que tienen una oportunidad abierta en el pipeline «Ventas».');

    const won = { op: 'and' as const, conditions: [newCondition('without_pipeline', ['1', '2'], ['won', 'open'])] };
    const filter = filterFromConditions(won);
    expect(filter?.rules).toEqual([
      { field: 'pipeline', cmp: 'not_in', value: [1, 2], statuses: ['open', 'won'] },
    ]);
    expect(segmentSentence(won, labels)).toBe(
      'Clientes que no tienen una oportunidad abierta o ganada en ninguno de los pipelines «Ventas» o «Postventa».',
    );
    expect(filterFromConditions(conditionsFromFilter(filter)!)).toEqual(filter);
  });

  it('takes several values and reopens them', () => {
    const draft = {
      op: 'and' as const,
      conditions: [newCondition('without_tag', ['4', '5']), newCondition('city', ['Cali', 'Pasto'])],
    };
    const filter = filterFromConditions(draft);
    expect(filter?.rules).toEqual([
      { field: 'tag', cmp: 'not_in', value: [4, 5] },
      { field: 'city', cmp: 'in', value: ['Cali', 'Pasto'] },
    ]);
    expect(filterFromConditions(conditionsFromFilter(filter)!)).toEqual(filter);
  });

  it('keeps the meaning of an old «stage is not X» and never offers it for new rules', () => {
    const old = { op: 'and' as const, rules: [{ field: 'stage', cmp: 'neq' as const, value: 12 }] };
    expect(conditionsFromFilter(old)).toBeNull();
    expect(filterFromDraft(draftFromFilter(old)!)).toEqual(old);
    const stage = fieldDef('stage')!;
    expect(operatorsOf(stage, 'neq')).toContain('neq');
    expect(operatorsOf(stage, 'in')).not.toContain('neq');
  });

  it('opens «es» and «no es» of the other fields as lists', () => {
    const draft = draftFromFilter({
      op: 'and',
      rules: [
        { field: 'owner', cmp: 'neq', value: 8 },
        { field: 'pipeline', cmp: 'in', value: [1], statuses: ['lost'] },
      ],
    })!;
    expect(draft.rules.map((rule) => [rule.cmp, rule.multi])).toEqual([
      ['not_in', ['8']],
      ['in', ['1']],
    ]);
    expect(filterFromDraft(draft)?.rules[1]).toEqual({
      field: 'pipeline', cmp: 'in', value: [1], statuses: ['lost'],
    });
  });

  it('shows the pipeline of each stage; an inactive one only if the segment already uses it', () => {
    const options = stageOptions([
      { id: 1, name: 'Ventas', stages: [{ id: 11, name: 'Nuevo' }, { id: 12, name: 'Vieja', is_active: false }] },
      { id: 2, name: 'Postventa', stages: [{ id: 21, name: 'Nuevo' }] },
    ]);
    expect(offeredOptions(options, [], '').map((option) => [option.label, option.detail])).toEqual([
      ['Nuevo', 'Ventas'],
      ['Nuevo', 'Postventa'],
    ]);
    expect(offeredOptions(options, ['12'], '').map((option) => option.chipLabel)).toContain('Ventas · Vieja');
  });

  it('suggests the name and the condition from a pipeline or a stage', () => {
    expect(pipelineSegmentPreset({ id: 1, name: 'Ventas' })).toEqual({
      name: 'Pipeline Ventas',
      filter: { op: 'and', rules: [{ field: 'pipeline', cmp: 'eq', value: 1 }] },
    });
    expect(stageSegmentPreset({ name: 'Ventas' }, { id: 11, name: 'Nuevo' })).toEqual({
      name: 'Ventas · Nuevo',
      filter: { op: 'and', rules: [{ field: 'stage', cmp: 'eq', value: 11 }] },
    });
  });
});

describe('segments of the loyalty card (QUI-1492)', () => {
  it('builds, reads back and says each condition', () => {
    const cases: Array<[Parameters<typeof newCondition>[0], object, string]> = [
      ['loyalty_card', { field: 'loyalty.has_card', cmp: 'exists', value: true }, 'tienen la tarjeta de fidelidad'],
      ['loyalty_missing', { field: 'loyalty.missing', cmp: 'lte', value: 1 }, 'les falta 1 sello para completar la tarjeta'],
      ['loyalty_reward', { field: 'loyalty.reward', cmp: 'exists', value: true }, 'tienen un premio de fidelidad sin reclamar'],
      [
        'loyalty_away_days',
        { field: 'loyalty.last_visit_days', cmp: 'older_than_days', value: 30 },
        'tienen la tarjeta y no vienen hace más de 30 días',
      ],
    ];
    for (const [kind, rule, phrase] of cases) {
      const draft = { ...draftFromTemplate(SEGMENT_TEMPLATES[0]), conditions: [newCondition(kind)] };
      const filter = filterFromConditions(draft)!;
      expect(filter.rules).toEqual([rule as never]);
      expect(segmentSentence(draft, labels)).toContain(phrase);
      expect(conditionsFromFilter(filter)?.conditions.map((item) => item.kind)).toEqual([kind]);
    }
  });
});
