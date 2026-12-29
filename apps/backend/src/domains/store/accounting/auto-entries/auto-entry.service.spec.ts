import { AutoEntryService } from './auto-entry.service';

describe('QUI-995 production sale waste', () => {
  it('posts DR shrinkage / CR finished goods keyed by the production order', async () => {
    const service = new AutoEntryService({} as any, {} as any, {} as any, {} as any, {} as any);
    const resolve = jest.spyOn(service as any, 'resolveAccountLine').mockImplementation(
      async (_org: number, key: string, description: string, debit: number, credit: number) => ({
        account_code: ({
          'inventory.adjusted.shrinkage': '5295',
          'production.completed.finished_goods': '1435',
        } as Record<string, string>)[key],
        description, debit_amount: debit, credit_amount: credit,
      }),
    );
    const create = jest.spyOn(service, 'createAutoEntry').mockResolvedValue({ id: 1 } as any);
    await service.onProductionSaleWaste({
      production_order_id: 100, order_id: 77, organization_id: 2, store_id: 4,
      product_name: 'Torta', quantity: 3, total_cost: 4500, user_id: 9,
    });
    expect(resolve.mock.calls.map((call) => call[1])).toEqual([
      'inventory.adjusted.shrinkage', 'production.completed.finished_goods',
    ]);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      source_type: 'production.sale_waste', source_id: 100, organization_id: 2, store_id: 4,
      lines: [
        expect.objectContaining({ account_code: '5295', debit_amount: 4500, credit_amount: 0 }),
        expect.objectContaining({ account_code: '1435', debit_amount: 0, credit_amount: 4500 }),
      ],
    }));
  });

  it('does not create a zero-cost journal', async () => {
    const service = new AutoEntryService({} as any, {} as any, {} as any, {} as any, {} as any);
    const create = jest.spyOn(service, 'createAutoEntry').mockResolvedValue({ id: 1 } as any);
    await service.onProductionSaleWaste({
      production_order_id: 100, order_id: 77, organization_id: 2,
      product_name: 'Torta', quantity: 3, total_cost: 0,
    });
    expect(create).not.toHaveBeenCalled();
  });
});

describe('QUI-995 F1 production sale COGS (sale finished before production)', () => {
  const build = () => {
    const service = new AutoEntryService({} as any, {} as any, {} as any, {} as any, {} as any);
    const resolve = jest.spyOn(service as any, 'resolveAccountLine').mockImplementation(
      async (_org: number, key: string, description: string, debit: number, credit: number) => ({
        account_code: ({ 'order.completed.cogs': '6135', 'order.completed.inventory': '1435' } as Record<string, string>)[key],
        description, debit_amount: debit, credit_amount: credit,
      }),
    );
    const create = jest.spyOn(service, 'createAutoEntry').mockResolvedValue({ id: 1 } as any);
    return { service, resolve, create };
  };
  const event = { production_order_id: 100, order_id: 77, organization_id: 2, store_id: 4, total_cost: 120, user_id: 9 };

  it('posts ONE balanced DR COGS / CR inventory entry with the order.completed mapping keys, keyed by the production order', async () => {
    const { service, resolve, create } = build();
    await service.onProductionSaleCogs(event);
    expect(resolve.mock.calls.map((call) => call[1])).toEqual(['order.completed.cogs', 'order.completed.inventory']);
    expect(create).toHaveBeenCalledTimes(1);
    const arg: any = create.mock.calls[0][0];
    expect(arg).toEqual(expect.objectContaining({ source_type: 'production.sale_cogs', source_id: 100, organization_id: 2, store_id: 4 }));
    const [debit, credit] = arg.lines;
    expect([debit.account_code, debit.debit_amount, debit.credit_amount]).toEqual(['6135', 120, 0]);
    expect([credit.account_code, credit.debit_amount, credit.credit_amount]).toEqual(['1435', 0, 120]);
    expect(debit.debit_amount).toBe(credit.credit_amount);
  });

  it('a replay of the same production order carries the same idempotency key (createAutoEntry skips the duplicate)', async () => {
    const { service, create } = build();
    await service.onProductionSaleCogs(event);
    await service.onProductionSaleCogs(event);
    const keys = create.mock.calls.map((c: any) => [c[0].source_type, c[0].source_id]);
    expect(keys).toEqual([['production.sale_cogs', 100], ['production.sale_cogs', 100]]);
  });

  it('does not create a zero-cost journal', async () => {
    const { service, create } = build();
    expect(await service.onProductionSaleCogs({ ...event, total_cost: 0 })).toBeNull();
    expect(create).not.toHaveBeenCalled();
  });
});

describe('D.2 prepared dish disposition reclassification', () => {
  // La fecha del asiento sale en la hora de la tienda.
  const prisma = {
    withoutScope: () => ({
      stores: { findUnique: async () => ({ timezone: 'America/Bogota' }) },
      fiscal_scope_audit_log: { findFirst: async () => null },
    }),
  } as any;

  it.each([
    ['waste', 'order_item.prepared_waste.shrinkage', '5295'],
    ['reuse', 'order_item.prepared_reuse.inventory', '1435'],
  ] as const)('%s posts DR %s / CR 6135 by item id', async (disposition, debitKey, debitCode) => {
    const service = new AutoEntryService(prisma, {} as any, {} as any, {} as any, {} as any);
    const resolve = jest.spyOn(service as any, 'resolveAccountLine').mockImplementation(
      async (_org: number, key: string, description: string, debit: number, credit: number) => ({
        account_code: ({
          'order_item.prepared_waste.shrinkage': '5295',
          'order_item.prepared_reuse.inventory': '1435',
          'order_item.prepared_disposition.cogs': '6135',
        } as Record<string, string>)[key],
        description, debit_amount: debit, credit_amount: credit,
      }),
    );
    const create = jest.spyOn(service, 'createAutoEntry').mockResolvedValue({ id: 1 } as any);
    await service.onPreparedDishDisposition({
      order_id: 17, order_item_id: 901, organization_id: 2,
      store_id: 4, total_cost: 29, user_id: 9, disposition,
    });
    expect(resolve.mock.calls.map((call) => call[1])).toEqual([
      debitKey, 'order_item.prepared_disposition.cogs',
    ]);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      source_type: 'order_item.prepared_disposition', source_id: 901,
      lines: [
        expect.objectContaining({ account_code: debitCode, debit_amount: 29, credit_amount: 0 }),
        expect.objectContaining({ account_code: '6135', debit_amount: 0, credit_amount: 29 }),
      ],
    }));
  });

  it('does not create a zero-cost journal', async () => {
    const service = new AutoEntryService(prisma, {} as any, {} as any, {} as any, {} as any);
    const create = jest.spyOn(service, 'createAutoEntry').mockResolvedValue({ id: 1 } as any);
    await service.onPreparedDishDisposition({ order_id: 17, order_item_id: 901,
      organization_id: 2, total_cost: 0, disposition: 'waste' });
    expect(create).not.toHaveBeenCalled();
  });

  it('QUI-1333: cada disposición parcial es su propio origen (no la deduplica la de la línea entera)', async () => {
    const service = new AutoEntryService(prisma, {} as any, {} as any, {} as any, {} as any);
    jest.spyOn(service as any, 'resolveAccountLine').mockImplementation(
      async (_org: number, key: string, description: string, debit: number, credit: number) => ({
        account_code: key.endsWith('cogs') ? '6135' : '1435', description, debit_amount: debit, credit_amount: credit,
      }),
    );
    const create = jest.spyOn(service, 'createAutoEntry').mockResolvedValue({ id: 1 } as any);
    await service.onPreparedDishDisposition({
      order_id: 17, order_item_id: 901, organization_id: 2, store_id: 4,
      total_cost: 12, disposition: 'reuse', partial_disposition_id: 5501,
    });
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      source_type: 'order_item.prepared_disposition_partial', source_id: 5501,
    }));
  });

  it('active posting failure records item-scoped retry payload for repair', async () => {
    const failure = { recordFailure: jest.fn().mockResolvedValue(undefined) };
    const service = new AutoEntryService(
      prisma, {} as any, {} as any, {} as any, failure as any,
    );
    jest.spyOn(service as any, 'resolveAccountLine').mockImplementation(
      async (_org: number, key: string, description: string, debit: number, credit: number) => ({
        account_code: key.endsWith('cogs') ? '6135' : '5295',
        description, debit_amount: debit, credit_amount: credit,
      }),
    );
    jest.spyOn(service, 'postAutoEntry').mockRejectedValue(new Error('Ledger unavailable'));
    await expect(service.onPreparedDishDisposition({
      order_id: 17, order_item_id: 901, organization_id: 2,
      store_id: 4, disposition: 'waste', total_cost: 29,
    })).rejects.toThrow('Ledger unavailable');
    expect(failure.recordFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        source_type: 'order_item.prepared_disposition', source_id: 901,
        organization_id: 2,
      }),
      expect.objectContaining({ message: 'Ledger unavailable' }),
    );
  });
});

describe('AutoEntryService credit note reversal', () => {
  // Dual-source default codes for credit_note.accepted.* keys.
  const MAPPING_CODES: Record<string, string> = {
    'credit_note.accepted.sales_returns': '4175',
    'credit_note.accepted.iva_payable': '2408',
    'credit_note.accepted.inc_payable': '2436',
    'credit_note.accepted.ica_payable': '2412',
    'credit_note.accepted.accounts_receivable': '1305',
  };

  const createService = (overrides: any = {}) => {
    const prisma = {
      chart_of_accounts: {
        findFirst: jest.fn().mockResolvedValue({ id: 1 }),
      },
      // NC sin factura de origen omitida ⇒ carril histórico (CR 1305).
      withoutScope: jest.fn().mockReturnValue({
        invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      }),
      ...overrides.prisma,
    };
    const accountMapping = {
      resolveForPosting: jest.fn(
        async (_org: number, mapping_key: string) =>
          MAPPING_CODES[mapping_key]
            ? { account_code: MAPPING_CODES[mapping_key], source: 'default' }
            : null,
      ),
      ...overrides.accountMapping,
    };
    const fiscalScope = {
      resolveAccountingEntityForFiscal: jest.fn(),
      ...overrides.fiscalScope,
    };
    const fiscalGate = {
      isAreaEnabled: jest.fn().mockResolvedValue(true),
      isSubflowEnabled: jest.fn().mockResolvedValue(true),
      ...overrides.fiscalGate,
    };
    const entryFailure = {
      recordFailure: jest.fn(),
      ...overrides.entryFailure,
    };

    const service = new AutoEntryService(
      prisma as any,
      accountMapping as any,
      fiscalScope as any,
      fiscalGate as any,
      entryFailure as any,
    );
    const createAutoEntry = jest
      .spyOn(service, 'createAutoEntry')
      .mockResolvedValue({ id: 999 } as any);

    return { service, createAutoEntry, accountMapping };
  };

  it('posts the mirror reversal (DR 4175 + DR taxes per type, CR 1305) for IVA+INC breakdown', async () => {
    const { service, createAutoEntry } = createService();

    await service.onCreditNoteAccepted({
      invoice_id: 55,
      organization_id: 1,
      store_id: 2,
      accounting_entity_id: 77,
      subtotal: 1000,
      tax_amount: 270,
      tax_breakdown: [
        { tax_type: 'iva', tax_amount: 190 },
        { tax_type: 'inc', tax_amount: 80 },
      ],
      total: 1270,
      user_id: 9,
    });

    expect(createAutoEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        source_type: 'credit_note.accepted',
        source_id: 55,
        organization_id: 1,
        store_id: 2,
        accounting_entity_id: 77,
        user_id: 9,
      }),
    );

    const lines = createAutoEntry.mock.calls[0][0].lines.filter(Boolean);

    // DR sales returns for the subtotal (contra-revenue, never CR 4135).
    expect(lines).toContainEqual(
      expect.objectContaining({
        account_code: '4175',
        debit_amount: 1000,
        credit_amount: 0,
      }),
    );
    // DR each tax liability on its own typed account.
    expect(lines).toContainEqual(
      expect.objectContaining({
        account_code: '2408',
        debit_amount: 190,
        credit_amount: 0,
      }),
    );
    expect(lines).toContainEqual(
      expect.objectContaining({
        account_code: '2436',
        debit_amount: 80,
        credit_amount: 0,
      }),
    );
    // CR accounts receivable for the full total.
    expect(lines).toContainEqual(
      expect.objectContaining({
        account_code: '1305',
        debit_amount: 0,
        credit_amount: 1270,
      }),
    );

    // The entry must balance within the createAutoEntry tolerance (0.001).
    const total_debit = lines.reduce(
      (sum: number, l: any) => sum + l.debit_amount,
      0,
    );
    const total_credit = lines.reduce(
      (sum: number, l: any) => sum + l.credit_amount,
      0,
    );
    expect(Math.abs(total_debit - total_credit)).toBeLessThanOrEqual(0.001);
  });

  it('falls back to a single IVA debit line when no typed breakdown is present', async () => {
    const { service, createAutoEntry } = createService();

    await service.onCreditNoteAccepted({
      invoice_id: 56,
      organization_id: 1,
      store_id: 2,
      subtotal: 1000,
      tax_amount: 190,
      total: 1190,
    });

    const lines = createAutoEntry.mock.calls[0][0].lines.filter(Boolean);
    const tax_lines = lines.filter((l: any) => l.account_code === '2408');
    expect(tax_lines).toHaveLength(1);
    expect(tax_lines[0]).toEqual(
      expect.objectContaining({ debit_amount: 190, credit_amount: 0 }),
    );

    const total_debit = lines.reduce(
      (sum: number, l: any) => sum + l.debit_amount,
      0,
    );
    const total_credit = lines.reduce(
      (sum: number, l: any) => sum + l.credit_amount,
      0,
    );
    expect(Math.abs(total_debit - total_credit)).toBeLessThanOrEqual(0.001);
  });
});

describe('AutoEntryService VAT settlement lifecycle (F5 + 2a/2b)', () => {
  // PUC leaves the VAT settlement lines resolve to (buildVatSettlementLines).
  const VAT_MAPPING_CODES: Record<string, string> = {
    'vat.declaration.settled.iva_generated': '240802',
    'vat.declaration.settled.iva_deductible': '240804',
    'vat.declaration.settled.vat_payable': '240810',
    'vat.declaration.settled.vat_favor': '135520',
  };

  // Net signed amount per account across a set of lines (debit positive).
  // Tolerates both shapes: payload AutoEntryLine (`account_code`) and the
  // Prisma-shaped persisted line (`account.code`).
  const netByCode = (lines: any[]): Record<string, number> => {
    const map: Record<string, number> = {};
    for (const l of lines.filter(Boolean)) {
      const code = l.account_code ?? l.account?.code;
      map[code] =
        (map[code] || 0) + Number(l.debit_amount) - Number(l.credit_amount);
    }
    return map;
  };

  const balances = (lines: any[]) => {
    const net = netByCode(lines);
    const sum = Object.values(net).reduce((s, v) => s + v, 0);
    return Math.abs(sum) <= 0.001;
  };

  const createVatService = (
    opts: { previousEntry?: any; entityId?: number; postedLines?: any[] } = {},
  ) => {
    const entityId = opts.entityId ?? 77;
    const accEntriesFindFirst = jest
      .fn()
      .mockResolvedValue(opts.previousEntry ?? null);
    const linesFindMany = jest
      .fn()
      .mockResolvedValue(
        opts.postedLines ?? opts.previousEntry?.accounting_entry_lines ?? [],
      );
    const prisma = {
      withoutScope: () => ({
        accounting_entries: { findFirst: accEntriesFindFirst },
        accounting_entities: {
          findFirst: jest.fn().mockResolvedValue({ id: entityId }),
        },
        accounting_entry_lines: { findMany: linesFindMany },
      }),
    };
    const accountMapping = {
      resolveForPosting: jest.fn(async (_org: number, mapping_key: string) =>
        VAT_MAPPING_CODES[mapping_key]
          ? { account_code: VAT_MAPPING_CODES[mapping_key], source: 'default' }
          : null,
      ),
      resolve: jest.fn(async ({ mapping_key }: { mapping_key: string }) =>
        VAT_MAPPING_CODES[mapping_key]
          ? {
              account_code: VAT_MAPPING_CODES[mapping_key],
              configured_code: VAT_MAPPING_CODES[mapping_key],
              source: 'default',
            }
          : null,
      ),
    };
    const fiscalScope = {
      resolveAccountingEntityForFiscal: jest
        .fn()
        .mockResolvedValue({ id: entityId }),
    };
    const fiscalGate = { isAreaEnabled: jest.fn().mockResolvedValue(true) };
    const entryFailure = { recordFailure: jest.fn() };

    const service = new AutoEntryService(
      prisma as any,
      accountMapping as any,
      fiscalScope as any,
      fiscalGate as any,
      entryFailure as any,
    );
    const createAutoEntry = jest
      .spyOn(service, 'createAutoEntry')
      .mockResolvedValue({ id: 999 } as any);

    return { service, createAutoEntry, accEntriesFindFirst };
  };

  // A settlement entry as onVatSettlement would have posted it:
  // DR 240802 generado / CR 240804 descontable / CR 240810 neto a pagar.
  const settlementEntry = (
    id: number,
    generated: number,
    deductible: number,
    codes: Partial<Record<'generated' | 'deductible' | 'payable' | 'favor', string>> = {},
  ) => {
    const balance = generated - deductible;
    const lines: any[] = [
      {
        description: 'IVA Generado por Ventas (liquidación)',
        debit_amount: generated,
        credit_amount: 0,
        account: { code: codes.generated ?? '240802' },
      },
      {
        description: 'IVA Descontable en Compras (liquidación)',
        debit_amount: 0,
        credit_amount: deductible,
        account: { code: codes.deductible ?? '240804' },
      },
    ];
    if (balance > 0.001) {
      lines.push({
        description: 'IVA por Pagar - Liquidación',
        debit_amount: 0,
        credit_amount: balance,
        account: { code: codes.payable ?? '240810' },
      });
    } else if (balance < -0.001) {
      lines.push({
        description: 'Saldo a Favor en IVA',
        debit_amount: -balance,
        credit_amount: 0,
        account: { code: codes.favor ?? '135520' },
      });
    }
    return { id, accounting_entry_lines: lines };
  };

  // The stored shape of the lines a settlement was posted with.
  const asPosted = (lines: any[]) =>
    lines.map((l) => ({ ...l, account: { code: l.account_code } }));

  // (i) approve → submit → reject → re-approve ⇒ net = L (NOT 0, NO correction).
  // 2a removed the reversal on reject, so a re-approval with the SAME amounts
  // must fall to the normal 'vat_declaration' path (dedup), never post a
  // correction. The ledger keeps the original settlement L.
  it('re-approval with unchanged amounts posts a plain vat_declaration (no correction)', async () => {
    const { service, createAutoEntry } = createVatService({
      previousEntry: settlementEntry(500, 1900, 1140),
    });

    await service.onVatSettlement({
      declaration_id: 42,
      organization_id: 1,
      store_id: 2,
      accounting_entity_id: 77,
      generated_tax_amount: 1900,
      deductible_tax_amount: 1140,
      period_end: new Date('2026-06-30T00:00:00Z'),
      user_id: 9,
    });

    expect(createAutoEntry).toHaveBeenCalledTimes(1);
    const payload = createAutoEntry.mock.calls[0][0];
    expect(payload.source_type).toBe('vat_declaration');
    expect(payload.source_id).toBe(42);
    // net L on the settlement: DR 240802 1900 / CR 240804 1140 / CR 240810 760.
    const net = netByCode(payload.lines);
    expect(net['240802']).toBeCloseTo(1900, 3);
    expect(net['240804']).toBeCloseTo(-1140, 3);
    expect(net['240810']).toBeCloseTo(-760, 3);
    expect(balances(payload.lines)).toBe(true);
  });

  // First approval (no previous entry) posts the plain settlement L.
  it('first approval posts the plain vat_declaration settlement L', async () => {
    const { service, createAutoEntry } = createVatService({
      previousEntry: null,
    });

    await service.onVatSettlement({
      declaration_id: 43,
      organization_id: 1,
      store_id: 2,
      accounting_entity_id: 77,
      generated_tax_amount: 1900,
      deductible_tax_amount: 1140,
      period_end: new Date('2026-06-30T00:00:00Z'),
    });

    expect(createAutoEntry).toHaveBeenCalledTimes(1);
    expect(createAutoEntry.mock.calls[0][0].source_type).toBe(
      'vat_declaration',
    );
    expect(balances(createAutoEntry.mock.calls[0][0].lines)).toBe(true);
  });

  // (ii) approve → void ⇒ net = 0. onVatSettlementReversed posts the exact
  // mirror (DR↔CR swapped); original + reversal cancel to zero per account.
  it('void posts the mirror reversal that nets the settlement to 0', async () => {
    const { service, createAutoEntry } = createVatService({
      previousEntry: { id: 500 },
      postedLines: settlementEntry(500, 1900, 1140).accounting_entry_lines,
    });

    await service.onVatSettlementReversed({
      declaration_id: 44,
      organization_id: 1,
      store_id: 2,
      accounting_entity_id: 77,
      generated_tax_amount: 1900,
      deductible_tax_amount: 1140,
      period_end: new Date('2026-06-30T00:00:00Z'),
    });

    expect(createAutoEntry).toHaveBeenCalledTimes(1);
    const payload = createAutoEntry.mock.calls[0][0];
    expect(payload.source_type).toBe('vat_declaration_reversal');
    // Mirror of the settlement: CR 240802 1900 / DR 240804 1140 / DR 240810 760.
    const net = netByCode(payload.lines);
    expect(net['240802']).toBeCloseTo(-1900, 3);
    expect(net['240804']).toBeCloseTo(1140, 3);
    expect(net['240810']).toBeCloseTo(760, 3);
    expect(balances(payload.lines)).toBe(true);
    // Original L + reversal (-L) = 0 per account.
    const original = netByCode(settlementEntry(500, 1900, 1140).accounting_entry_lines);
    for (const code of Object.keys(net)) {
      expect(net[code] + (original[code] || 0)).toBeCloseTo(0, 3);
    }
  });

  // (iii) reject → recalcular-con-monto-nuevo → re-approve ⇒ net = L'.
  // The existing settlement (1900/1140) differs from the re-approved amounts
  // (2000/1000), so a vat_declaration_correction is posted whose net = new−old.
  it('re-approval after recalc posts a correction netting to (new − old)', async () => {
    const { service, createAutoEntry } = createVatService({
      previousEntry: settlementEntry(500, 1900, 1140),
    });

    await service.onVatSettlement({
      declaration_id: 45,
      organization_id: 1,
      store_id: 2,
      accounting_entity_id: 77,
      generated_tax_amount: 2000,
      deductible_tax_amount: 1000,
      period_end: new Date('2026-06-30T00:00:00Z'),
      user_id: 9,
    });

    expect(createAutoEntry).toHaveBeenCalledTimes(1);
    const payload = createAutoEntry.mock.calls[0][0];
    expect(payload.source_type).toBe('vat_declaration_correction');
    expect(payload.source_id).toBe(45);
    expect(payload.accounting_entity_id).toBe(77);

    const net = netByCode(payload.lines);
    // 240802: new gen 2000 − old gen 1900 = +100 (debit).
    expect(net['240802']).toBeCloseTo(100, 3);
    // 240804: deductible dropped 1140→1000 ⇒ +140 debit (less credit balance).
    expect(net['240804']).toBeCloseTo(140, 3);
    // 240810: payable rose 760→1000 ⇒ +240 credit.
    expect(net['240810']).toBeCloseTo(-240, 3);
    // The correction is self-balanced.
    expect(balances(payload.lines)).toBe(true);
    // original L + correction (L'−L) = new L' per account.
    const original = netByCode(settlementEntry(500, 1900, 1140).accounting_entry_lines);
    const finalLedger: Record<string, number> = { ...original };
    for (const code of Object.keys(net)) {
      finalLedger[code] = (finalLedger[code] || 0) + net[code];
    }
    // L' = DR 240802 2000 / CR 240804 1000 / CR 240810 1000.
    expect(finalLedger['240802']).toBeCloseTo(2000, 3);
    expect(finalLedger['240804']).toBeCloseTo(-1000, 3);
    expect(finalLedger['240810']).toBeCloseTo(-1000, 3);
  });

  /**
   * QUI-1381 — Una nota de ajuste resta su IVA en el período de su fecha. Sin
   * otras compras que lo cubran, el descontable del período es negativo y sube
   * lo que se paga: el asiento debe decir lo mismo que la declaración.
   */
  describe('QUI-1381: IVA descontable negativo', () => {
    const settle = (
      service: AutoEntryService,
      generated: number,
      deductible: number,
      method: 'onVatSettlement' | 'onVatSettlementReversed' = 'onVatSettlement',
    ) =>
      service[method]({
        declaration_id: 50,
        organization_id: 1,
        store_id: 2,
        accounting_entity_id: 77,
        generated_tax_amount: generated,
        deductible_tax_amount: deductible,
        period_end: new Date('2026-06-30T00:00:00Z'),
      });
    const posted = (createAutoEntry: jest.SpyInstance) => {
      const { lines, source_type } = createAutoEntry.mock.calls[0][0];
      expect(balances(lines)).toBe(true);
      for (const line of lines) {
        expect(line.debit_amount).toBeGreaterThanOrEqual(0);
        expect(line.credit_amount).toBeGreaterThanOrEqual(0);
      }
      return { lines, source_type, net: netByCode(lines) };
    };

    it.each([
      ['con ventas', 1000000, { '240802': 1000000, '240804': 190000, '240810': -1190000 }],
      ['sin ventas', 0, { '240804': 190000, '240810': -190000 }],
    ])('%s, lo suma a lo que se paga', async (_name, generated, expected) => {
      const { service, createAutoEntry } = createVatService();
      await settle(service, generated, -190000);
      expect(posted(createAutoEntry).net).toEqual(expected);
    });

    it('volver a aprobar sin cambios no crea una corrección', async () => {
      const first = createVatService();
      await settle(first.service, 1000000, -190000);
      const { lines } = posted(first.createAutoEntry);
      const { service, createAutoEntry } = createVatService({
        previousEntry: { id: 500, accounting_entry_lines: asPosted(lines) },
      });
      await settle(service, 1000000, -190000);
      expect(posted(createAutoEntry).source_type).toBe('vat_declaration');
    });

    it('si el recálculo lo vuelve negativo, la corrección deja el valor nuevo', async () => {
      const original = settlementEntry(500, 1000000, 100000);
      const { service, createAutoEntry } = createVatService({
        previousEntry: original,
      });
      await settle(service, 1000000, -190000);
      const { lines, source_type } = posted(createAutoEntry);
      expect(source_type).toBe('vat_declaration_correction');
      expect(
        netByCode([...original.accounting_entry_lines, ...lines]),
      ).toEqual({ '240802': 1000000, '240804': 190000, '240810': -1190000 });
    });

    it.each([
      ['espejo de lo contabilizado', true],
      ['sin líneas guardadas, por los montos', false],
    ])('anular la declaración deja todo en cero: %s', async (_name, stored) => {
      const first = createVatService();
      await settle(first.service, 1000000, -190000);
      const { lines } = posted(first.createAutoEntry);
      const { service, createAutoEntry } = createVatService({
        previousEntry: { id: 500 },
        postedLines: stored ? asPosted(lines) : [],
      });
      await settle(service, 1000000, -190000, 'onVatSettlementReversed');
      const total = netByCode([...lines, ...posted(createAutoEntry).lines]);
      expect(Object.values(total)).toEqual([0, 0, 0]);
    });
  });

  /**
   * r7 H5 — Como contador con un plan importado, cuya liquidación de IVA
   * original quedó en Partidas por Clasificar (289590) porque 240802 no
   * significaba «IVA generado», quiero que re-aprobar la declaración no la
   * vuelva a contabilizar completa: los montos viejos se leen por el rol de
   * cada línea, y la corrección y la reversa cancelan el saldo donde quedó.
   */
  describe('r7 H5: la reliquidación lee el asiento anterior por rol, no por la cuenta de hoy', () => {
    const inSuspense = () =>
      settlementEntry(500, 1900, 1140, { generated: '289590' });

    it('montos iguales con el generado en la transitoria: no hay corrección', async () => {
      const { service, createAutoEntry } = createVatService({ previousEntry: inSuspense() });
      await service.onVatSettlement({
        declaration_id: 46,
        organization_id: 1,
        store_id: 2,
        accounting_entity_id: 77,
        generated_tax_amount: 1900,
        deductible_tax_amount: 1140,
        period_end: new Date('2026-06-30T00:00:00Z'),
      });
      expect(createAutoEntry.mock.calls[0][0].source_type).toBe('vat_declaration');
    });

    it('montos nuevos: la corrección reversa 289590 (donde quedó) y aplica el nuevo una sola vez', async () => {
      const { service, createAutoEntry } = createVatService({ previousEntry: inSuspense() });
      await service.onVatSettlement({
        declaration_id: 47,
        organization_id: 1,
        store_id: 2,
        accounting_entity_id: 77,
        generated_tax_amount: 2000,
        deductible_tax_amount: 1000,
        period_end: new Date('2026-06-30T00:00:00Z'),
      });
      const payload = createAutoEntry.mock.calls[0][0];
      expect(payload.source_type).toBe('vat_declaration_correction');
      expect(balances(payload.lines)).toBe(true);
      const ledger = netByCode([
        ...inSuspense().accounting_entry_lines,
        ...payload.lines,
      ]);
      expect(ledger['289590']).toBeCloseTo(0, 3);
      expect(ledger['240802']).toBeCloseTo(2000, 3);
      expect(ledger['240804']).toBeCloseTo(-1000, 3);
      expect(ledger['240810']).toBeCloseTo(-1000, 3);
    });

    it('anular después de una corrección deja en cero todas las cuentas tocadas', async () => {
      const original = inSuspense().accounting_entry_lines;
      const correction = [
        { debit_amount: 0, credit_amount: 1900, account: { code: '289590' } },
        { debit_amount: 2000, credit_amount: 0, account: { code: '240802' } },
        { debit_amount: 140, credit_amount: 0, account: { code: '240804' } },
        { debit_amount: 0, credit_amount: 240, account: { code: '240810' } },
      ];
      const { service, createAutoEntry } = createVatService({
        previousEntry: { id: 500 },
        postedLines: [...original, ...correction],
      });
      await service.onVatSettlementReversed({
        declaration_id: 48,
        organization_id: 1,
        store_id: 2,
        accounting_entity_id: 77,
        generated_tax_amount: 2000,
        deductible_tax_amount: 1000,
        period_end: new Date('2026-06-30T00:00:00Z'),
      });
      const payload = createAutoEntry.mock.calls[0][0];
      expect(balances(payload.lines)).toBe(true);
      const ledger = netByCode([...original, ...correction, ...payload.lines]);
      for (const value of Object.values(ledger)) expect(value).toBeCloseTo(0, 3);
    });
  });
});

/**
 * CP-PURCHASE-TRANSPARENCY C.6 — el flete asumido como gasto es una TERCERA
 * línea del asiento de recepción, y la CxP sube a inventario + flete.
 *
 * La asimetría es el punto: en modo `prorate` el flete ya está dentro del costo
 * unitario, así que `total_amount` lo contiene y el asiento sigue siendo de dos
 * líneas. En modo `expense` el flete NO entra al costo, pero el proveedor igual
 * lo cobra: sin la tercera línea el asiento quedaría descuadrado o —lo que
 * pasaba antes— con menos de dos líneas válidas y descartado en silencio.
 */
describe('AutoEntryService purchase_order.received — flete asumido (C.6)', () => {
  const MAPPING_CODES: Record<string, string> = {
    'purchase_order.received.inventory': '1435',
    'purchase_order.received.accounts_payable': '2205',
    'purchase_order.received.shipping_expense': '513550',
  };

  const build = (codes: Record<string, string> = MAPPING_CODES) => {
    const accountMapping = {
      resolveForPosting: jest.fn(async (_org: number, key: string) =>
        codes[key] ? { account_code: codes[key], source: 'default' } : null,
      ),
    };
    const service = new AutoEntryService(
      { chart_of_accounts: { findFirst: jest.fn() } } as any,
      accountMapping as any,
      { resolveAccountingEntityForFiscal: jest.fn() } as any,
      {
        isAreaEnabled: jest.fn().mockResolvedValue(true),
        isSubflowEnabled: jest.fn().mockResolvedValue(true),
      } as any,
      { recordFailure: jest.fn(), recordSkip: jest.fn() } as any,
    );
    const createAutoEntry = jest
      .spyOn(service, 'createAutoEntry')
      .mockResolvedValue({ id: 1 } as any);
    return { service, createAutoEntry };
  };

  const baseData = {
    purchase_order_id: 500,
    reception_id: 900,
    organization_id: 6,
    store_id: 10,
    accounting_entity_id: 25,
    total_amount: 1_000_000,
    user_id: 9,
  };

  it("modo 'prorate' (sin flete propio): dos líneas y la CxP igual al inventario", async () => {
    const { service, createAutoEntry } = build();

    await service.onPurchaseOrderReceived(baseData);

    const lines = createAutoEntry.mock.calls[0][0].lines.filter(Boolean) as any[];
    expect(lines).toHaveLength(2);
    expect(lines[0]).toEqual(
      expect.objectContaining({ account_code: '1435', debit_amount: 1_000_000 }),
    );
    expect(lines[1]).toEqual(
      expect.objectContaining({ account_code: '2205', credit_amount: 1_000_000 }),
    );
  });

  it("modo 'expense': DR 1435 neto + DR 513550 flete + CR 2205 la suma, y cuadra", async () => {
    const { service, createAutoEntry } = build();

    await service.onPurchaseOrderReceived({
      ...baseData,
      shipping_expense_amount: 50_000,
    });

    const lines = createAutoEntry.mock.calls[0][0].lines.filter(Boolean) as any[];
    expect(lines).toHaveLength(3);
    expect(lines[0]).toEqual(
      expect.objectContaining({ account_code: '1435', debit_amount: 1_000_000 }),
    );
    expect(lines[1]).toEqual(
      expect.objectContaining({ account_code: '513550', debit_amount: 50_000 }),
    );
    expect(lines[2]).toEqual(
      expect.objectContaining({ account_code: '2205', credit_amount: 1_050_000 }),
    );

    const debit = lines.reduce((s, l) => s + Number(l.debit_amount), 0);
    const credit = lines.reduce((s, l) => s + Number(l.credit_amount), 0);
    expect(debit).toBe(credit);
  });

  it('un flete en 0 no produce la tercera línea (no hay gasto que registrar)', async () => {
    const { service, createAutoEntry } = build();

    await service.onPurchaseOrderReceived({
      ...baseData,
      shipping_expense_amount: 0,
    });

    const lines = createAutoEntry.mock.calls[0][0].lines.filter(Boolean) as any[];
    expect(lines).toHaveLength(2);
  });

  it('sin la clave de mapeo del flete falla EN VOZ ALTA, nombrándola, en vez de emitir un asiento torcido', async () => {
    const { service, createAutoEntry } = build({
      'purchase_order.received.inventory': '1435',
      'purchase_order.received.accounts_payable': '2205',
    });

    await expect(
      service.onPurchaseOrderReceived({
        ...baseData,
        shipping_expense_amount: 50_000,
      }),
    ).rejects.toThrow(/purchase_order\.received\.shipping_expense/);
    expect(createAutoEntry).not.toHaveBeenCalled();
  });
});

describe('AutoEntryService.onPurchaseVatContributionRecognized', () => {
  const data = { contribution_id: 88, organization_id: 6, accounting_entity_id: 25, store_id: 10, user_id: 9 };
  const contribution = {
    id: 88,
    iva_amount: '125.75',
    supplier_id: 77,
    ledger_status: 'pending',
    accounting_entry_id: null,
    supplier_tax_id_snapshot: '900123456',
    supplier: { name: 'Proveedor persistido' },
  };
  const postedJournal = {
    id: 501,
    status: 'posted',
    source_type: 'purchase_vat_contribution',
    source_id: 88,
    organization_id: 6,
    accounting_entity_id: 25,
    store_id: 10,
  };
  const build = (persisted: any = contribution, journal: any = null) => {
    const findFirst = jest.fn().mockResolvedValue(persisted);
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const findJournal = jest.fn().mockResolvedValueOnce(journal).mockResolvedValue(postedJournal);
    const prisma = { withoutScope: jest.fn(() => ({
      purchase_vat_contributions: { findFirst, updateMany },
      accounting_entries: { findFirst: findJournal },
    })) };
    const resolveForPosting = jest.fn();
    const recordSkip = jest.fn().mockResolvedValue(undefined);
    const recordFailure = jest.fn().mockResolvedValue(undefined);
    const service = new AutoEntryService(
      prisma as any, { resolveForPosting } as any, {} as any, {} as any,
      { recordFailure, recordSkip } as any,
    );
    const resolve = jest.spyOn(service as any, 'resolveAccountLine').mockImplementation(
      async (_org: number, key: string, description: string, debit: number, credit: number, _store: number, thirdParty?: any) => ({
        account_code: key.endsWith('iva_deductible') ? '240804' : '2205',
        description, debit_amount: debit, credit_amount: credit, ...(thirdParty ? { third_party: thirdParty } : {}),
      }),
    );
    const create = jest.spyOn(service, 'createAutoEntry').mockResolvedValue({ id: 501, status: 'posted' } as any);
    return { service, prisma, findFirst, findJournal, updateMany, resolveForPosting, recordSkip, recordFailure, resolve, create };
  };

  it('uses persisted contribution amount and supplier identity for a balanced IVA-only entry', async () => {
    const { service, findFirst, updateMany, resolve, create } = build();
    await service.onPurchaseVatContributionRecognized(data);
    expect(findFirst).toHaveBeenCalledWith({
      where: { id: 88, organization_id: 6, accounting_entity_id: 25, store_id: 10 },
      select: { id: true, ledger_status: true, accounting_entry_id: true, iva_amount: true, supplier_id: true, supplier_tax_id_snapshot: true, supplier: { select: { name: true } } },
    });
    expect(resolve.mock.calls.map((call) => call[1])).toEqual([
      'purchase.vat_recognized.iva_deductible', 'purchase.vat_recognized.accounts_payable',
    ]);
    const entry = create.mock.calls[0][0];
    expect(entry).toMatchObject({ source_type: 'purchase_vat_contribution', source_id: 88, organization_id: 6, accounting_entity_id: 25 });
    expect(entry.lines).toEqual([
      expect.objectContaining({ account_code: '240804', debit_amount: 125.75, credit_amount: 0 }),
      expect.objectContaining({ account_code: '2205', debit_amount: 0, credit_amount: 125.75,
        third_party: { id: 77, type: 'supplier', name: 'Proveedor persistido', tax_id: '900123456' } }),
    ]);
    expect(entry.lines.reduce((sum: number, line: any) => sum + line.debit_amount - line.credit_amount, 0)).toBe(0);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 88, organization_id: 6, accounting_entity_id: 25, store_id: 10, OR: [
        { ledger_status: { in: ['pending', 'failed', 'skipped'] } },
        { ledger_status: 'posted', accounting_entry_id: 501 },
      ] },
      data: { ledger_status: 'posted', accounting_entry_id: 501 },
    });
  });

  it('rejects missing or foreign contribution before resolving mappings or creating a JE', async () => {
    const { service, resolveForPosting, resolve, create, findFirst } = build(null);
    await expect(service.onPurchaseVatContributionRecognized(data)).rejects.toThrow(/not found/);
    expect(findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 88, organization_id: 6, accounting_entity_id: 25, store_id: 10 } }));
    expect(resolveForPosting).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('records SKIPPED_ZERO_AMOUNT under contribution source and creates no JE', async () => {
    const { service, recordSkip, create, resolve, updateMany } = build({ ...contribution, iva_amount: '0' });
    await expect(service.onPurchaseVatContributionRecognized(data)).resolves.toBeNull();
    expect(recordSkip).toHaveBeenCalledWith(expect.objectContaining({
      source_type: 'purchase_vat_contribution', source_id: 88, organization_id: 6, cause: 'SKIPPED_ZERO_AMOUNT',
    }));
    expect(resolve).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('allows an idempotent replay when already linked to the same posted journal', async () => {
    const { service, updateMany, create, resolve } = build({ ...contribution, ledger_status: 'posted', accounting_entry_id: 501 }, postedJournal);
    await expect(service.onPurchaseVatContributionRecognized(data)).resolves.toMatchObject({ id: 501, status: 'posted' });
    expect(updateMany).toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
  });

  it.each([
    [{ id: 0, status: 'posted' }, /valid posted journal/],
    [{ id: 501, status: 'draft' }, /valid posted journal/],
  ])('rejects a non-posted or invalid journal result %j', async (result, expected) => {
    const { service, updateMany, create } = build();
    create.mockResolvedValue(result as any);
    await expect(service.onPurchaseVatContributionRecognized(data)).rejects.toThrow(expected);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('rejects an existing link to a different journal and leaves it unchanged', async () => {
    const { service, updateMany } = build({ ...contribution, ledger_status: 'posted', accounting_entry_id: 777 });
    updateMany.mockResolvedValue({ count: 0 });
    await expect(service.onPurchaseVatContributionRecognized(data)).rejects.toThrow(/different journal/);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('leaves contribution pending when auto-entry returns null and propagates link update failures', async () => {
    const skipped = build();
    skipped.create.mockResolvedValue(null as any);
    await expect(skipped.service.onPurchaseVatContributionRecognized(data)).resolves.toBeNull();
    expect(skipped.updateMany).not.toHaveBeenCalled();

    const failedLink = build();
    failedLink.updateMany.mockRejectedValue(new Error('link write failed'));
    await expect(failedLink.service.onPurchaseVatContributionRecognized(data)).rejects.toThrow('link write failed');
    expect(failedLink.recordFailure).toHaveBeenCalledWith(failedLink.create.mock.calls[0][0], expect.any(Error));
  });

  it('reconciles an existing scoped posted journal before resolving mappings or posting', async () => {
    const { service, findJournal, updateMany, create, resolve } = build(contribution, postedJournal);
    await expect(service.onPurchaseVatContributionRecognized(data)).resolves.toEqual(postedJournal);
    expect(findJournal).toHaveBeenCalledWith({
      where: { source_type: 'purchase_vat_contribution', source_id: 88, organization_id: 6, accounting_entity_id: 25, store_id: 10 },
      select: { id: true, status: true, source_type: true, source_id: true, organization_id: true, accounting_entity_id: true, store_id: true },
    });
    expect(resolve).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(updateMany).toHaveBeenCalled();
  });

  it.each([
    [{ ...postedJournal, source_type: 'purchase_vat' }, /valid posted journal/],
    [{ ...postedJournal, source_id: 89 }, /valid posted journal/],
    [{ ...postedJournal, organization_id: 7 }, /valid posted journal/],
    [{ ...postedJournal, accounting_entity_id: 26 }, /valid posted journal/],
    [{ ...postedJournal, store_id: 11 }, /valid posted journal/],
    [{ ...postedJournal, status: 'draft' }, /valid posted journal/],
  ])('rejects a returned journal with invalid source, scope, or status', async (journal, expected) => {
    const { service, findJournal, updateMany } = build(contribution);
    findJournal.mockReset().mockResolvedValue(journal);
    await expect(service.reconcilePurchaseVatContributionEntry(data)).rejects.toThrow(expected);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('rejects a conflicting existing contribution link and remains idempotent on an exact replay', async () => {
    const conflict = build({ ...contribution, ledger_status: 'posted', accounting_entry_id: 777 }, postedJournal);
    await expect(conflict.service.reconcilePurchaseVatContributionEntry(data)).rejects.toThrow(/different journal/);
    expect(conflict.updateMany).not.toHaveBeenCalled();

    const replay = build({ ...contribution, ledger_status: 'posted', accounting_entry_id: 501 }, postedJournal);
    await expect(replay.service.reconcilePurchaseVatContributionEntry(data)).resolves.toEqual(postedJournal);
    expect(replay.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ OR: [
        { ledger_status: { in: ['pending', 'failed', 'skipped'] } },
        { ledger_status: 'posted', accounting_entry_id: 501 },
      ] }),
    }));
  });

  it('returns null without linking a pending contribution when no source-keyed journal exists', async () => {
    const { service, findJournal, updateMany } = build();
    findJournal.mockReset().mockResolvedValue(null);
    await expect(service.reconcilePurchaseVatContributionEntry(data)).resolves.toBeNull();
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('leaves legacy invoice-keyed purchase VAT recognition unchanged', async () => {
    const { service, resolve, create } = build();
    await service.onPurchaseVatRecognized({
      invoice_id: 77, purchase_order_id: 500, reception_id: 900, organization_id: 6,
      store_id: 10, accounting_entity_id: 25, iva_amount: 50,
    });
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ source_type: 'purchase_vat', source_id: 77 }));
    expect(resolve.mock.calls[0][3]).toBe(50);
  });
});

/**
 * CP-PURCHASE-TRANSPARENCY C.9 — `postAutoEntry` devolvía `null` por dos
 * caminos sin dejar rastro. Ahora cada uno escribe su fila con la causa.
 */
describe('AutoEntryService postAutoEntry — omisiones instrumentadas (C.9)', () => {
  const build = (overrides: any = {}) => {
    const recordSkip = jest.fn().mockResolvedValue(undefined);
    const service = new AutoEntryService(
      {
        chart_of_accounts: { findFirst: jest.fn() },
        withoutScope: () => ({
          accounting_entities: {
            findFirst: jest.fn().mockResolvedValue({
              id: 25,
              scope: 'STORE',
              store_id: 10,
              organization_id: 6,
            }),
          },
        }),
        fiscal_periods: { findFirst: jest.fn().mockResolvedValue(null) },
        ...overrides.prisma,
      } as any,
      { resolveForPosting: jest.fn().mockResolvedValue(null) } as any,
      {
        resolveAccountingEntityForFiscal: jest.fn(),
        getFiscalScope: jest.fn().mockResolvedValue('STORE'),
      } as any,
      {
        isAreaEnabled: jest.fn().mockResolvedValue(true),
        isSubflowEnabled: jest.fn().mockResolvedValue(true),
        ...overrides.fiscalGate,
      } as any,
      { recordFailure: jest.fn(), recordSkip } as any,
    );
    jest
      .spyOn(service as any, 'resolveEntryDate')
      .mockResolvedValue(new Date('2026-08-22T05:00:00.000Z'));
    return { service, recordSkip };
  };

  const event = {
    source_type: 'purchase_order.received',
    source_id: 900,
    organization_id: 6,
    store_id: 10,
    accounting_entity_id: 25,
    description: 'Purchase order received #500 (reception #900)',
    lines: [
      { account_code: '1435', description: 'Inventory', debit_amount: 100, credit_amount: 0 },
      { account_code: '2205', description: 'AP', debit_amount: 0, credit_amount: 100 },
    ],
  };

  it('área contable inactiva ⇒ fila SKIPPED_AREA_INACTIVE y retorno nulo', async () => {
    const { service, recordSkip } = build({
      fiscalGate: { isAreaEnabled: jest.fn().mockResolvedValue(false) },
    });

    await expect(service.postAutoEntry(event as any)).resolves.toBeNull();
    expect(recordSkip).toHaveBeenCalledWith(
      expect.objectContaining({
        cause: 'SKIPPED_AREA_INACTIVE',
        source_type: 'purchase_order.received',
        source_id: 900,
        organization_id: 6,
      }),
    );
  });

  it('menos de dos líneas válidas ⇒ fila SKIPPED_MISSING_MAPPING y retorno nulo', async () => {
    const { service, recordSkip } = build();

    await expect(
      service.postAutoEntry({ ...event, lines: [event.lines[0], null] } as any),
    ).resolves.toBeNull();
    expect(recordSkip).toHaveBeenCalledWith(
      expect.objectContaining({
        cause: 'SKIPPED_MISSING_MAPPING',
        source_type: 'purchase_order.received',
        source_id: 900,
      }),
    );
  });

  it('IVA no positivo en purchase.vat_recognized ⇒ fila SKIPPED_ZERO_AMOUNT', async () => {
    const { service, recordSkip } = build();

    await expect(
      service.onPurchaseVatRecognized({
        invoice_id: 77,
        purchase_order_id: 500,
        reception_id: 900,
        organization_id: 6,
        store_id: 10,
        iva_amount: 0,
      }),
    ).resolves.toBeNull();
    expect(recordSkip).toHaveBeenCalledWith(
      expect.objectContaining({
        cause: 'SKIPPED_ZERO_AMOUNT',
        source_type: 'purchase_vat',
        source_id: 77,
      }),
    );
  });
});

describe('AutoEntryService resolveCashBankKey — etiqueta "Datáfono"', () => {
  const service = new AutoEntryService({} as any, {} as any, {} as any, {} as any, {} as any);

  it.each([
    ['Datáfono', 'payment_vouchers'],
    ['datafono', 'payment_vouchers'],
    ['payment_vouchers', 'payment_vouchers'],
    ['Vouchers de Pago', 'payment_vouchers'],
  ])('normaliza %s → %s', (label, code) => {
    expect((service as any).normalizePaymentMethodCode(label)).toBe(code);
  });

  it('Datáfono entra a Bancos (payment.received.bank)', () => {
    expect((service as any).resolveCashBankKey('Datáfono')).toBe('payment.received.bank');
  });
});

describe('AutoEntryService.onPaymentVoided — reversa del asiento de payment.received', () => {
  const originalEntryFixture = (overrides: any = {}) => ({
    id: 501,
    accounting_entity_id: 77,
    accounting_entry_lines: [
      {
        debit_amount: 100,
        credit_amount: 0,
        third_party_id: null,
        third_party_type: null,
        third_party_name: null,
        third_party_tax_id: null,
        account: { code: '1105' },
      },
      {
        debit_amount: 0,
        credit_amount: 90,
        third_party_id: 44,
        third_party_type: 'customer',
        third_party_name: 'Cliente Demo',
        third_party_tax_id: '900123456',
        account: { code: '1305' },
      },
      {
        debit_amount: 0,
        credit_amount: 10,
        third_party_id: null,
        third_party_type: null,
        third_party_name: null,
        third_party_tax_id: null,
        account: { code: '238005' },
      },
    ],
    ...overrides,
  });

  const createService = (findFirstImpl: (args: any) => any) => {
    const accounting_entries = { findFirst: jest.fn(findFirstImpl) };
    const prisma = {
      withoutScope: jest.fn().mockReturnValue({ accounting_entries }),
    };
    const service = new AutoEntryService(
      prisma as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    const createAutoEntry = jest
      .spyOn(service, 'createAutoEntry')
      .mockResolvedValue({ id: 999 } as any);
    return { service, createAutoEntry, accounting_entries };
  };

  it('invierte débito↔crédito de cada línea del asiento original y llama a createAutoEntry con la clave payment.voided', async () => {
    const original = originalEntryFixture();
    const { service, createAutoEntry, accounting_entries } = createService(
      (args: any) => {
        if (args.where.source_type === 'payment.received') return original;
        // already_reversed check
        return null;
      },
    );

    const result = await service.onPaymentVoided({
      payment_id: 321,
      organization_id: 1,
      store_id: 2,
      order_id: 70,
      user_id: 9,
    });

    // Localiza el asiento original por la MISMA clave que fija onPaymentReceived.
    expect(accounting_entries.findFirst).toHaveBeenNthCalledWith(1, {
      where: {
        organization_id: 1,
        source_type: 'payment.received',
        source_id: 321,
        status: 'posted',
      },
      select: expect.objectContaining({
        id: true,
        accounting_entity_id: true,
        accounting_entry_lines: expect.anything(),
      }),
    });

    expect(createAutoEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        source_type: 'payment.voided',
        source_id: 321,
        organization_id: 1,
        store_id: 2,
        accounting_entity_id: 77,
        description: 'Anulación de pago #321 de orden #70',
        user_id: 9,
        lines: [
          expect.objectContaining({
            account_code: '1105',
            debit_amount: 0,
            credit_amount: 100,
          }),
          expect.objectContaining({
            account_code: '1305',
            debit_amount: 90,
            credit_amount: 0,
            third_party: {
              id: 44,
              type: 'customer',
              name: 'Cliente Demo',
              tax_id: '900123456',
            },
          }),
          expect.objectContaining({
            account_code: '238005',
            debit_amount: 10,
            credit_amount: 0,
          }),
        ],
      }),
    );

    // Balanceado: la reversa es un swap 1:1, así que SIEMPRE cuadra igual que
    // el original.
    const lines = createAutoEntry.mock.calls[0][0].lines as any[];
    const total_debit = lines.reduce((s, l) => s + l.debit_amount, 0);
    const total_credit = lines.reduce((s, l) => s + l.credit_amount, 0);
    expect(total_debit).toBe(total_credit);
    expect(total_debit).toBe(100);

    expect(result).toEqual({ id: 999 });
  });

  it('un abono a crédito (installment_payment) también se revierte: DR CxC / CR caja', async () => {
    const { service, createAutoEntry } = createService((args: any) =>
      args.where.source_type === 'installment_payment'
        ? originalEntryFixture({
            accounting_entry_lines: [
              { debit_amount: 100, credit_amount: 0, third_party_id: null, account: { code: '110505' } },
              { debit_amount: 0, credit_amount: 100, third_party_id: null, account: { code: '130505' } },
            ],
          })
        : null,
    );
    await service.onPaymentVoided({ payment_id: 321, organization_id: 1, store_id: 2, order_id: 70 });
    expect(createAutoEntry).toHaveBeenCalledTimes(1);
    expect(createAutoEntry.mock.calls[0][0]).toMatchObject({
      source_type: 'payment.voided',
      source_id: 321,
      lines: [
        { account_code: '110505', debit_amount: 0, credit_amount: 100 },
        { account_code: '130505', debit_amount: 100, credit_amount: 0 },
      ],
    });
  });

  it('no-op: si nunca existió asiento payment.received para ese pago, no crea nada', async () => {
    const { service, createAutoEntry, accounting_entries } = createService(
      () => null,
    );
    const debug = jest.spyOn((service as any).logger, 'debug').mockImplementation(() => undefined);

    const result = await service.onPaymentVoided({
      payment_id: 321,
      organization_id: 1,
      store_id: 2,
      order_id: 70,
    });

    expect(accounting_entries.findFirst).toHaveBeenCalledTimes(2);
    expect(createAutoEntry).not.toHaveBeenCalled();
    expect(result).toBeNull();
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('#321'));
    debug.mockRestore();
  });

  it('no-op: si el asiento ya fue revertido antes, no duplica la reversa', async () => {
    const original = originalEntryFixture();
    const already = { id: 777 };
    const { service, createAutoEntry, accounting_entries } = createService(
      (args: any) => {
        if (args.where.source_type === 'payment.received') return original;
        if (args.where.source_type === 'payment.voided') return already;
        return null;
      },
    );
    const debug = jest.spyOn((service as any).logger, 'debug').mockImplementation(() => undefined);

    const result = await service.onPaymentVoided({
      payment_id: 321,
      organization_id: 1,
      store_id: 2,
      order_id: 70,
    });

    expect(accounting_entries.findFirst).toHaveBeenNthCalledWith(2, {
      where: {
        organization_id: 1,
        source_type: 'payment.voided',
        source_id: 321,
        accounting_entity_id: 77,
      },
      select: { id: true },
    });
    expect(createAutoEntry).not.toHaveBeenCalled();
    expect(result).toEqual(already);
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('ya revertido'));
    debug.mockRestore();
  });
});

describe('P-FQ3.1 payroll accrual idempotency per run', () => {
  /**
   * In-memory doubles of the rows the accrual and payment touch. `$transaction`
   * only serializes callers that take the advisory lock (as Postgres does),
   * so a missing lock shows up as a race in these specs.
   */
  const build = (initial_accounting_entry_id: number | null = null) => {
    const db = {
      run: {
        id: 50,
        accounting_entry_id: initial_accounting_entry_id as number | null,
        accounting_entity_id: 77,
        payroll_number: 'NOM-2026-0001',
        status: 'approved',
      },
      entries: [] as Array<{ id: number; source_type: string; source_id: number; status?: string }>,
    };
    const locks = new Map<string, Promise<void>>();
    const lockCalls: unknown[][] = [];
    const tables = {
      payroll_runs: {
        findFirst: jest.fn(async () => ({ ...db.run })),
      },
      accounting_entries: {
        findFirst: jest.fn(async ({ where }: any) =>
          db.entries.find(
            (e) =>
              (where.OR ?? [where]).some(
                (origin: any) =>
                  e.source_type === origin.source_type && e.source_id === origin.source_id,
              ) &&
              (!where.status?.not || e.status !== where.status.not),
          ) ?? null,
        ),
      },
      accounting_entry_failures: { findMany: jest.fn(async () => []) },
      fiscal_scope_audit_log: { findFirst: jest.fn(async () => null) },
      payroll_items: {
        findMany: jest.fn(async () => [
          {
            id: 500,
            employee_id: 700,
            total_earnings: 1000,
            total_deductions: 100,
            net_pay: 900,
            earnings: { total: 1000 },
            deductions: { health: 40, pension: 40 },
            employer_costs: { health: 85, pension: 120 },
            employee: {
              id: 700,
              cost_center: 'administrative',
              first_name: 'Ada',
              last_name: 'L',
              document_number: '1',
              employee_stores: [{ store_id: 3 }],
            },
          },
        ]),
      },
    };
    const prisma: any = {
      withoutScope: () => tables,
      $transaction: jest.fn(async (cb: (tx: any) => Promise<unknown>) => {
        let release: (() => void) | null = null;
        const tx = {
          ...tables,
          $executeRaw: jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
            lockCalls.push([strings.join('?'), ...values]);
            const key = values.join(':');
            const previous = locks.get(key) ?? Promise.resolve();
            const mine = new Promise<void>((resolve) => (release = resolve));
            locks.set(key, previous.then(() => mine));
            await previous;
          }),
        };
        try {
          return await cb(tx);
        } finally {
          (release as (() => void) | null)?.();
        }
      }),
    };
    const failures = { recordFailure: jest.fn() };
    const service = new AutoEntryService(prisma, {} as any, {} as any, {} as any, failures as any);
    jest.spyOn(service as any, 'buildPayrollAccrualLinesForItem').mockResolvedValue([
      { account_code: '510506', description: 'Sueldos', debit_amount: 1000, credit_amount: 0 },
      { account_code: '250505', description: 'Nómina por pagar', debit_amount: 0, credit_amount: 1000 },
    ]);
    jest.spyOn(service as any, 'resolveAccountLine').mockImplementation(
      async (_org: number, key: string, description: string, debit: number, credit: number) => ({
        account_code: key, description, debit_amount: debit, credit_amount: credit,
      }),
    );
    // The real posting yields to the event loop several times (account
    // lookups, entry number, insert) before it writes the run back: that
    // window is where approval and payment used to race.
    const writeEntry = async (event: any) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      const existing = db.entries.find(
        (e) =>
          e.source_type === event.source_type &&
          e.source_id === event.source_id &&
          e.status !== 'voided',
      );
      if (existing) return existing;
      const entry = { id: 900 + db.entries.length, source_type: event.source_type, source_id: event.source_id };
      await new Promise((resolve) => setTimeout(resolve, 5));
      db.entries.push(entry);
      if (event.source_type === 'payroll.approved') db.run.accounting_entry_id = entry.id;
      return entry;
    };
    const post = jest.spyOn(service, 'postAutoEntry').mockImplementation(writeEntry as any);
    const create = jest.spyOn(service, 'createAutoEntry').mockImplementation(writeEntry as any);
    const count = (source_type: string) =>
      db.entries.filter((e) => e.source_type === source_type).length;
    return { service, db, post, create, count, lockCalls, failures };
  };
  const event = { payroll_run_id: 50, organization_id: 1, store_id: 2, user_id: 9 };

  it('does not post a second accrual when the run already has its entry (approval, then DIAN acceptance)', async () => {
    const { service, post, create } = build(321);
    const result = await service.onPayrollApproved(event);
    expect(result).toBeNull();
    expect(post).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it.each(['calculated', 'cancelled'])(
    'QUI-1417: reverted or cancelled («%s») before the accrual took the lock → books nothing; approved again, once',
    async (status) => {
      const { service, db, count, failures } = build();
      db.run.status = status;
      await expect(service.onPayrollApproved(event)).resolves.toBeNull();
      expect(count('payroll.approved')).toBe(0);
      expect(failures.recordFailure).not.toHaveBeenCalled();

      db.run.status = 'approved';
      await service.onPayrollApproved(event);
      expect(count('payroll.approved')).toBe(1);
    },
  );

  it('serializes the accrual per run with an advisory lock', async () => {
    const { service, lockCalls } = build();
    await service.onPayrollApproved(event);
    expect(lockCalls).toEqual([
      [expect.stringContaining('pg_advisory_xact_lock'), 471207, 50],
    ]);
  });

  it('«Procesar completo»: approve and pay requested together → ONE accrual and ONE payment entry', async () => {
    const { service, count } = build();

    const [, paid] = await Promise.all([
      service.onPayrollApproved(event),
      service.onPayrollPaid(event),
    ]);

    expect(count('payroll.approved')).toBe(1);
    expect(count('payroll.paid')).toBe(1);
    expect(paid).toEqual({ created: 1, failed: 0, errors: [] });
  });

  it('payment first, approval right after → still ONE accrual and ONE payment entry', async () => {
    const { service, count } = build();

    await Promise.all([
      service.onPayrollPaid(event),
      service.onPayrollApproved(event),
    ]);

    expect(count('payroll.approved')).toBe(1);
    expect(count('payroll.paid')).toBe(1);
  });

  it('the payment finds an accrual whose writeback did not reach the run and still posts', async () => {
    const { service, db, count } = build();
    db.entries.push({ id: 444, source_type: 'payroll.approved', source_id: 50 });

    const paid = await service.onPayrollPaid(event);

    expect(count('payroll.approved')).toBe(1);
    expect(count('payroll.paid')).toBe(1);
    expect(paid.failed).toBe(0);
  });

  it('a failed accrual is recorded for retry and does not drain liabilities', async () => {
    const { service, post, count, failures } = build();
    post.mockRejectedValueOnce(new Error('Subcuenta PUC ausente'));

    const paid = await service.onPayrollPaid(event);

    expect(failures.recordFailure).toHaveBeenCalledWith(
      expect.objectContaining({ source_type: 'payroll.approved', source_id: 50 }),
      expect.any(Error),
    );
    expect(count('payroll.paid')).toBe(0);
    expect(paid.failed).toBe(1);
  });

  it('FQ3 r2 · P2-2: an accrual voided by «Revertir aprobación» does not block re-approving the run', async () => {
    const { service, db, post } = build();
    // The revert voided the first accrual and cleared the run's pointer.
    db.entries.push({ id: 800, source_type: 'payroll.approved', source_id: 50, status: 'voided' });

    await service.onPayrollApproved(event);

    expect(post).toHaveBeenCalledTimes(1);
    expect(
      db.entries.filter((e) => e.source_type === 'payroll.approved' && e.status !== 'voided'),
    ).toHaveLength(1);
  });

  it('F7 · P2-2: an organization run books each employee line in their primary store (F9 line dimension)', async () => {
    const { service, post } = build();
    await service.onPayrollApproved({ ...event, store_id: undefined } as any);
    const posted = post.mock.calls[0][0] as any;
    expect(posted.store_id).toBeUndefined();
    expect(posted.lines.map((l: any) => l.store_id)).toEqual([3, 3]);
    // accounts are still resolved with the header store (no store)
    expect((service as any).buildPayrollAccrualLinesForItem).toHaveBeenCalledWith(
      1,
      undefined,
      expect.objectContaining({ employee_id: 700, primary_store_id: 3 }),
    );
  });

  it('F7 · P2-2: a run of a store leaves its lines on the header store (unchanged)', async () => {
    const { service, post } = build();
    await service.onPayrollApproved(event);
    const posted = post.mock.calls[0][0] as any;
    expect(posted.store_id).toBe(2);
    expect(posted.lines.every((l: any) => l.store_id === undefined)).toBe(true);
  });

  it('FV6 fix1 (P-FV6.2 = A): every accrual line of an employee carries their cost center', async () => {
    const { service, post } = build();
    const items = (service as any).prisma.withoutScope().payroll_items;
    const [base] = await items.findMany();
    items.findMany.mockResolvedValueOnce([
      { ...base, employee: { ...base.employee, cost_center: 'sales', cost_center_id: 13 } },
    ]);
    await service.onPayrollApproved(event);
    expect(items.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        include: {
          employee: { select: expect.objectContaining({ cost_center: true, cost_center_id: true }) },
        },
      }),
    );
    const posted = post.mock.calls[0][0] as any;
    expect(posted.lines.map((l: any) => l.cost_center_id)).toEqual([13, 13]);
    // Same debits as the employee's accrual (what the report sums as Devengado).
    expect(posted.lines.reduce((s: number, l: any) => s + l.debit_amount, 0)).toBe(1000);
  });

  it('FV6 fix1: an employee without cost center leaves the lines without one (unchanged)', async () => {
    const { service, post } = build();
    await service.onPayrollApproved(event);
    const posted = post.mock.calls[0][0] as any;
    expect(posted.lines.every((l: any) => !('cost_center_id' in l))).toBe(true);
  });

  it('FQ3 r2 · P2-2: a live (posted) accrual found by origin still blocks a second one', async () => {
    const { service, db, post } = build();
    db.entries.push({ id: 801, source_type: 'payroll.approved', source_id: 50, status: 'posted' });

    await service.onPayrollApproved(event);

    expect(post).not.toHaveBeenCalled();
  });
});
