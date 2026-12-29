import 'reflect-metadata';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  buildCreditNoteCandidate,
  CreditNoteBalanceService,
} from './credit-note-balance.service';
import type { CreditNoteCandidate } from './credit-note-balance.service';

const ORG_ID = 31;
const STORE_ID = 41;
const ENTITY_ID = 51;
const PARENT_ID = 61;
const SOURCE_ITEM_ID = 71;
const NOW = new Date('2026-10-13T12:00:00.000Z');

const decimal = (value: Prisma.Decimal.Value) => new Prisma.Decimal(value);

function item(overrides: Record<string, unknown> = {}) {
  return {
    id: SOURCE_ITEM_ID,
    invoice_id: PARENT_ID,
    source_invoice_item_id: null,
    product_id: 81,
    product_variant_id: null,
    description: 'Camiseta base',
    quantity: decimal(2),
    unit_price: decimal(22500),
    discount_amount: decimal(0),
    tax_amount: decimal(0),
    total_amount: decimal(45000),
    is_inclusive: false,
    price_unit_quantity: 1,
    unit_code: 'NIU',
    account_code: '413595',
    aiu_component: null,
    financial_source_line_id: null,
    stock_units_consumed: null,
    serial_numbers_snapshot: null,
    ...overrides,
  };
}

function invoice(overrides: Record<string, unknown> = {}) {
  return {
    id: PARENT_ID,
    organization_id: ORG_ID,
    store_id: STORE_ID,
    accounting_entity_id: ENTITY_ID,
    invoice_type: 'sales_invoice',
    status: 'accepted',
    transmission_status: 'accepted',
    dian_status: 'accepted',
    related_invoice_id: null,
    subtotal_amount: decimal(45000),
    discount_amount: decimal(0),
    tax_amount: decimal(0),
    total_amount: decimal(45000),
    credit_limit_reserved_at: null,
    sent_at: null,
    accepted_at: NOW,
    invoice_items: [item()],
    invoice_taxes: [],
    ...overrides,
  };
}

function note(overrides: Record<string, unknown> = {}) {
  const noteItem = item({
    id: 171,
    invoice_id: 91,
    source_invoice_item_id: SOURCE_ITEM_ID,
    quantity: decimal(0.5),
    unit_price: decimal(20000),
    total_amount: decimal(10000),
  });
  return {
    ...invoice({
      id: 91,
      invoice_type: 'credit_note',
      status: 'validated',
      transmission_status: 'draft',
      dian_status: 'pending',
      related_invoice_id: PARENT_ID,
      subtotal_amount: decimal(10000),
      total_amount: decimal(10000),
      invoice_items: [noteItem],
      accepted_at: null,
      credit_limit_reserved_at: null,
    }),
    ...overrides,
  };
}

const requestContext = {
  organization_id: ORG_ID,
  store_id: STORE_ID,
  user_id: 101,
  is_super_admin: false,
  is_owner: true,
};

function createHarness(options: {
  parent?: ReturnType<typeof invoice>;
  notes?: ReturnType<typeof note>[];
  ledgers?: Array<Record<string, unknown>>;
} = {}) {
  const parent = options.parent ?? invoice();
  const notes = options.notes ?? [];
  const ledgers = options.ledgers ?? [];
  const updates: Array<Record<string, unknown>> = [];
  const transactionClient = {
    $queryRaw: jest.fn(async () => [{ id: parent.id }]),
    invoices: {
      findFirst: jest.fn(async ({ where }: { where: { id: number } }) =>
        where.id === parent.id ? parent : notes.find((row) => row.id === where.id) ?? null,
      ),
      findMany: jest.fn(async () => notes),
      updateMany: jest.fn(async ({ where, data }: { where: { id: number }; data: Record<string, unknown> }) => {
        updates.push(data);
        const target = notes.find((row) => row.id === where.id);
        if (target) Object.assign(target, data);
        return { count: 1 };
      }),
    },
    fiscal_transmissions: {
      findMany: jest.fn(async ({ where }: { where: { source_id?: number | { in: number[] } } }) => {
        const sourceId = where.source_id;
        const ids = typeof sourceId === 'object' ? sourceId.in : [sourceId];
        return ledgers.filter((row) => ids.includes(row.source_id as number));
      }),
      findFirst: jest.fn(async () => null),
    },
  };
  const prisma = {
    invoices: {
      findFirst: jest.fn(async ({ where }: { where: { id: number } }) =>
        where.id === parent.id ? parent : notes.find((row) => row.id === where.id) ?? null,
      ),
      findMany: jest.fn(async () => notes),
    },
    withoutScope: jest.fn(() => ({
      fiscal_transmissions: {
        findMany: jest.fn(async ({ where }: { where: { source_id: { in: number[] } } }) =>
          ledgers.filter((row) => where.source_id.in.includes(row.source_id as number)),
        ),
        findFirst: jest.fn(async () => null),
      },
    })),
    $transaction: jest.fn(
      async (work: (tx: typeof transactionClient) => Promise<unknown>) =>
        work(transactionClient),
    ),
  };
  return {
    service: new CreditNoteBalanceService(prisma as unknown as StorePrismaService),
    prisma,
    tx: transactionClient,
    updates,
    parent,
    notes,
    ledgers,
  };
}

const runInStoreContext = <T>(work: () => T): T =>
  RequestContextService.runIsolated(requestContext, work);

const candidate = (overrides: Partial<CreditNoteCandidate> = {}): CreditNoteCandidate => ({
  total_amount: decimal(10000),
  lines: [
    {
      source_invoice_item_id: SOURCE_ITEM_ID,
      quantity: decimal(0.5),
      base_amount: decimal(10000),
      total_amount: decimal(10000),
    },
  ],
  ...overrides,
});

describe('buildCreditNoteCandidate', () => {
  it('subtracts document allowance from source-keyed lines before limits', () => {
    const result = buildCreditNoteCandidate({
      total_amount: 952,
      tax_amount: 0,
      invoice_items: [
        { source_invoice_item_id: 2, quantity: 1, tax_amount: 0, total_amount: 576 },
        { source_invoice_item_id: 1, quantity: 1, tax_amount: 0, total_amount: 576 },
      ],
    });

    expect(result.total_amount).toEqual(decimal(952));
    expect(result.lines.reduce((sum, line) => sum.plus(line.base_amount), decimal(0))).toEqual(
      decimal(952),
    );
    expect(result.lines.reduce((sum, line) => sum.plus(line.total_amount), decimal(0))).toEqual(
      decimal(952),
    );
  });

  it('rejects invalid decimal inputs, non-positive quantities, duplicate sources, and tax mismatch', () => {
    expect(() =>
      buildCreditNoteCandidate({
        total_amount: Number.NaN,
        tax_amount: 0,
        invoice_items: [],
      }),
    ).toThrow(VendixHttpException);
    expect(() =>
      buildCreditNoteCandidate({
        total_amount: 1,
        tax_amount: 0,
        invoice_items: [
          { source_invoice_item_id: 1, quantity: 0, tax_amount: 0, total_amount: 1 },
        ],
      }),
    ).toThrow(VendixHttpException);
    expect(() =>
      buildCreditNoteCandidate({
        total_amount: 2,
        tax_amount: 0,
        invoice_items: [
          { source_invoice_item_id: 1, quantity: 1, tax_amount: 0, total_amount: 1 },
          { source_invoice_item_id: 1, quantity: 1, tax_amount: 0, total_amount: 1 },
        ],
      }),
    ).toThrow(VendixHttpException);
    expect(() =>
      buildCreditNoteCandidate({ total_amount: 0, tax_amount: 0, invoice_items: [] }),
    ).toThrow(VendixHttpException);
    expect(() =>
      buildCreditNoteCandidate({
        total_amount: 2,
        tax_amount: 1,
        invoice_items: [
          { source_invoice_item_id: 1, quantity: 1, tax_amount: 0, total_amount: 1 },
        ],
      }),
    ).toThrow(VendixHttpException);
  });
});

describe('CreditNoteBalanceService', () => {
  describe('isFullyReversedByAcceptedNotes', () => {
    const fullNote = (overrides: Record<string, unknown> = {}) =>
      note({
        total_amount: decimal(45000),
        subtotal_amount: decimal(45000),
        invoice_items: [
          item({
            id: 172,
            invoice_id: 91,
            source_invoice_item_id: SOURCE_ITEM_ID,
          }),
        ],
        ...overrides,
      });

    it('is true when accepted notes consume the whole total and every line', async () => {
      const prior = fullNote({ status: 'accepted', transmission_status: 'accepted', dian_status: 'accepted', accepted_at: NOW });
      const harness = createHarness({ notes: [prior] });
      await expect(
        runInStoreContext(() => harness.service.isFullyReversedByAcceptedNotes(PARENT_ID)),
      ).resolves.toBe(true);
    });

    it('is false when the covering note is not accepted yet (validated/pending)', async () => {
      const prior = fullNote();
      const harness = createHarness({ notes: [prior] });
      await expect(
        runInStoreContext(() => harness.service.isFullyReversedByAcceptedNotes(PARENT_ID)),
      ).resolves.toBe(false);
    });

    it.each(['refunded', 'cancelled'])(
      'is false when the order is %s: a refund/cancel credit note never releases it for re-invoicing',
      async (state) => {
        const prior = fullNote({ status: 'accepted', transmission_status: 'accepted', dian_status: 'accepted', accepted_at: NOW });
        const harness = createHarness({
          parent: { ...invoice(), order: { state } } as ReturnType<typeof invoice>,
          notes: [prior],
        });
        await expect(
          runInStoreContext(() => harness.service.isFullyReversedByAcceptedNotes(PARENT_ID)),
        ).resolves.toBe(false);
      },
    );

    it('is true for a finished order fully reversed by accepted notes (holder correction)', async () => {
      const prior = fullNote({ status: 'accepted', transmission_status: 'accepted', dian_status: 'accepted', accepted_at: NOW });
      const harness = createHarness({
        parent: { ...invoice(), order: { state: 'finished' } } as ReturnType<typeof invoice>,
        notes: [prior],
      });
      await expect(
        runInStoreContext(() => harness.service.isFullyReversedByAcceptedNotes(PARENT_ID)),
      ).resolves.toBe(true);
    });

    it('is false for a partial accepted note', async () => {
      const prior = note({ status: 'accepted', transmission_status: 'accepted', dian_status: 'accepted', accepted_at: NOW });
      const harness = createHarness({ notes: [prior] });
      await expect(
        runInStoreContext(() => harness.service.isFullyReversedByAcceptedNotes(PARENT_ID)),
      ).resolves.toBe(false);
    });

    it('is false without credit notes', async () => {
      const harness = createHarness();
      await expect(
        runInStoreContext(() => harness.service.isFullyReversedByAcceptedNotes(PARENT_ID)),
      ).resolves.toBe(false);
    });
    it('fails closed (false, no throw) when the balance cannot be read, e.g. without tenant context', async () => {
      const prior = fullNote({ status: 'accepted', transmission_status: 'accepted', dian_status: 'accepted', accepted_at: NOW });
      const harness = createHarness({ notes: [prior] });
      await expect(harness.service.isFullyReversedByAcceptedNotes(PARENT_ID)).resolves.toBe(false);
    });
  });

  // QUI-1490 — 4 × $40.000 con IVA incluido, devuelta en dos notas (1 + 3): las
  // bases suman 134453.79 y la factura declaró 134453.78.
  describe('centavo de la base entre notas parciales', () => {
    const parent = invoice({
      subtotal_amount: decimal('134453.78'),
      tax_amount: decimal('25546.22'),
      total_amount: decimal(160000),
      invoice_items: [
        item({ quantity: decimal(4), unit_price: decimal(40000), tax_amount: decimal('25546.22'), total_amount: decimal(160000), is_inclusive: true }),
      ],
    });
    const first = note({
      status: 'accepted',
      subtotal_amount: decimal('33613.45'),
      tax_amount: decimal('6386.55'),
      total_amount: decimal(40000),
      invoice_items: [
        item({ id: 171, invoice_id: 91, source_invoice_item_id: SOURCE_ITEM_ID, quantity: decimal(1), unit_price: decimal(40000), tax_amount: decimal('6386.55'), total_amount: decimal(40000), is_inclusive: true }),
      ],
    });
    const last = (base: string, total: string): CreditNoteCandidate => ({
      total_amount: decimal(total),
      lines: [
        { source_invoice_item_id: SOURCE_ITEM_ID, quantity: decimal(3), base_amount: decimal(base), total_amount: decimal(total) },
      ],
    });
    const attempt = (c: CreditNoteCandidate) => {
      const harness = createHarness({ parent, notes: [first] });
      return runInStoreContext(() => harness.service.assertCanCreate(PARENT_ID, c));
    };

    it('la última nota anula lo que queda, exacto', async () => {
      await expect(attempt(last('100840.34', '120000'))).resolves.toBeUndefined();
    });

    it('un borrador no gasta saldo, pero informa sus unidades y su descuento', async () => {
      const draft = note({
        status: 'draft',
        invoice_items: [
          item({ id: 171, invoice_id: 91, source_invoice_item_id: SOURCE_ITEM_ID, quantity: decimal(1), discount_amount: decimal('3333.33') }),
        ],
      });
      const harness = createHarness({ parent, notes: [draft] });
      const { remaining_total, lines } = await runInStoreContext(() => harness.service.remaining(PARENT_ID));
      expect(remaining_total).toEqual(decimal(160000));
      expect(lines.get(SOURCE_ITEM_ID)).toMatchObject({
        remaining_quantity: decimal(4),
        drafts: { notes: 1, quantity: decimal(1), discount: decimal('3333.33') },
      });
    });

    it('informa el impuesto que ya tomaron las notas, con fila de cabecera o de línea', async () => {
      const iva = { tax_rate_id: 1, tax_name: 'IVA', tax_type: 'iva', tax_rate: decimal(19), taxable_amount: decimal('33613.45'), is_inclusive: true };
      const by_header = { ...first, invoice_taxes: [{ ...iva, invoice_item_id: null, tax_amount: decimal(99999) }] };
      const by_line = {
        ...first,
        id: 92,
        invoice_items: first.invoice_items.map((row) => ({ ...row, id: 172, invoice_id: 92 })),
        invoice_taxes: [{ ...iva, invoice_item_id: 172, tax_amount: decimal('6386.55') }],
      };
      const harness = createHarness({ parent, notes: [by_header, by_line] as never });
      const { lines } = await runInStoreContext(() => harness.service.remaining(PARENT_ID));
      expect(lines.get(SOURCE_ITEM_ID)?.prior_taxes).toEqual(new Map([['iva|19.00', decimal('12773.10')]]));
    });

    it('un centavo de más en el total sigue bloqueado', async () => {
      await expect(attempt(last('100840.34', '120000.01'))).rejects.toThrow(VendixHttpException);
    });

    it('la base sólo tiene la holgura del redondeo', async () => {
      await expect(attempt(last('100840.36', '120000'))).rejects.toThrow(VendixHttpException);
    });
  });

  // QUI-1490 — 4 × $4.000 con IVA 19 % + INC 8 % incluidos, anulada de a una
  // unidad: cada nota declara base 3149.62 y la factura 12598.43 (5 centavos).
  describe('centavo de la base con dos tarifas incluidas', () => {
    const tax = (tax_type: 'iva' | 'inc', rate: number, amount: string) => ({
      invoice_item_id: SOURCE_ITEM_ID,
      tax_rate_id: rate,
      tax_name: tax_type.toUpperCase(),
      tax_type,
      tax_rate: decimal(rate),
      taxable_amount: decimal('12598.43'),
      tax_amount: decimal(amount),
      is_inclusive: true,
    });
    const unit = { quantity: decimal(1), unit_price: decimal(4000), tax_amount: decimal('850.38'), total_amount: decimal(4000), is_inclusive: true };
    const parent = invoice({
      subtotal_amount: decimal('12598.43'),
      tax_amount: decimal('3401.57'),
      total_amount: decimal(16000),
      invoice_items: [
        item({ quantity: decimal(4), unit_price: decimal(4000), tax_amount: decimal('3401.57'), total_amount: decimal(16000), is_inclusive: true }),
      ],
      invoice_taxes: [tax('iva', 19, '2393.70'), tax('inc', 8, '1007.87')],
    });
    const notes = [91, 92, 93].map((id) =>
      note({
        id,
        status: 'accepted',
        subtotal_amount: decimal('3149.62'),
        tax_amount: decimal('850.38'),
        total_amount: decimal(4000),
        invoice_items: [item({ id: id + 80, invoice_id: id, source_invoice_item_id: SOURCE_ITEM_ID, ...unit })],
      }),
    );
    const attempt = (base: string, total: string) => {
      const harness = createHarness({ parent, notes });
      return runInStoreContext(() =>
        harness.service.assertCanCreate(PARENT_ID, {
          total_amount: decimal(total),
          lines: [{ source_invoice_item_id: SOURCE_ITEM_ID, quantity: decimal(1), base_amount: decimal(base), total_amount: decimal(total) }],
        }),
      );
    };

    it('la cuarta nota anula lo que queda', async () => {
      await expect(attempt('3149.62', '4000')).resolves.toBeUndefined();
    });

    it('el total sigue siendo tope exacto', async () => {
      await expect(attempt('3149.62', '4000.01')).rejects.toThrow(VendixHttpException);
    });

    it('la base sólo admite un centavo por nota y por tarifa', async () => {
      await expect(attempt('3149.66', '4000')).rejects.toThrow(VendixHttpException);
    });
  });

  describe('credited (cobertura NC de la orden, nc-reembolso)', () => {
    const accepted = { status: 'accepted', transmission_status: 'accepted', dian_status: 'accepted', accepted_at: NOW };

    it('cuenta una NC aceptada NO ligada a reembolso que cubre el total', async () => {
      const prior = note({
        ...accepted,
        refund_id: null,
        total_amount: decimal(45000),
        subtotal_amount: decimal(45000),
        invoice_items: [item({ id: 172, invoice_id: 91, source_invoice_item_id: SOURCE_ITEM_ID })],
      });
      const harness = createHarness({ notes: [prior] });

      const result = await runInStoreContext(() => harness.service.credited(PARENT_ID));

      expect(result.fully_credited).toBe(true);
      expect(result.lines.get(SOURCE_ITEM_ID)?.credited_quantity).toEqual(decimal(2));
      expect(result.lines.get(SOURCE_ITEM_ID)?.credited_total).toEqual(decimal(45000));
    });

    it('cuenta una NC en trámite (validada) parcial y deja el remanente', async () => {
      const harness = createHarness({ notes: [note()] });

      const result = await runInStoreContext(() => harness.service.credited(PARENT_ID));

      expect(result.fully_credited).toBe(false);
      expect(result.lines.get(SOURCE_ITEM_ID)?.credited_quantity).toEqual(decimal(0.5));
      expect(result.lines.get(SOURCE_ITEM_ID)?.credited_total).toEqual(decimal(10000));
    });

    it('rechaza bajo el bloqueo de la factura una NC nueva cuando una NC total no ligada ya la cubrió', async () => {
      const prior = note({
        ...accepted,
        refund_id: null,
        total_amount: decimal(45000),
        subtotal_amount: decimal(45000),
        invoice_items: [item({ id: 172, invoice_id: 91, source_invoice_item_id: SOURCE_ITEM_ID })],
      });
      const harness = createHarness({ notes: [prior] });

      await expect(
        runInStoreContext(() => harness.service.assertCanCreate(PARENT_ID, candidate())),
      ).rejects.toMatchObject({
        errorCode: ErrorCodes.INVOICING_NOTE_LIMIT_001.code,
        message: 'La nota crédito supera el saldo acreditable disponible.',
      });
      expect(harness.tx.$queryRaw).toHaveBeenCalled();
      expect(harness.tx.invoices.findMany).toHaveBeenCalled();
    });

    it('desglosa lo acreditado por NC con su reembolso ligado, con el mismo criterio de NC vigente', async () => {
      const linkedPending = note({
        id: 94,
        refund_id: 77,
        status: 'rejected',
        transmission_status: 'rejected',
      });
      const rejected = note({ id: 95, refund_id: 78, status: 'rejected', transmission_status: 'rejected' });
      const harness = createHarness({
        notes: [linkedPending, rejected],
        ledgers: [
          {
            source_id: rejected.id,
            transmission_status: 'rejected',
            dian_status: 'rejected',
            sent_at: NOW,
            accepted_at: null,
            rejected_at: NOW,
          },
        ],
      });

      const result = await runInStoreContext(() => harness.service.credited(PARENT_ID));

      // La rechazada NO definitiva sigue acreditando y queda en el desglose;
      // la rechazada definitiva no aparece.
      expect(result.notes).toHaveLength(1);
      expect(result.notes[0]).toMatchObject({ credit_note_id: 94, refund_id: 77 });
      expect(result.notes[0].lines.get(SOURCE_ITEM_ID)).toEqual({
        quantity: decimal(0.5),
        total: decimal(10000),
      });
      expect(result.lines.get(SOURCE_ITEM_ID)).toMatchObject({
        invoiced_quantity: decimal(2),
        credited_quantity: decimal(0.5),
        credited_total: decimal(10000),
      });
    });

    it('no cuenta una NC rechazada definitivamente ni un borrador sin reserva', async () => {
      const rejected = note({ id: 92, status: 'rejected', transmission_status: 'rejected' });
      const draft = note({ id: 93, status: 'draft', transmission_status: 'draft' });
      const harness = createHarness({
        notes: [rejected, draft],
        ledgers: [
          {
            source_id: rejected.id,
            transmission_status: 'rejected',
            dian_status: 'rejected',
            sent_at: NOW,
            accepted_at: null,
            rejected_at: NOW,
          },
        ],
      });

      const result = await runInStoreContext(() => harness.service.credited(PARENT_ID));

      expect(result.fully_credited).toBe(false);
      expect(result.lines.get(SOURCE_ITEM_ID)?.credited_quantity).toEqual(decimal(0));
      expect(result.lines.get(SOURCE_ITEM_ID)?.credited_total).toEqual(decimal(0));
      expect(result.notes).toEqual([]);
    });
  });

  it('counts accepted projection, accepted ledger, marker, and legacy validated note once per note id', async () => {
    const prior = note({
      status: 'accepted',
      transmission_status: 'accepted',
      dian_status: 'accepted',
      accepted_at: NOW,
      credit_limit_reserved_at: NOW,
    });
    const harness = createHarness({
      notes: [prior],
      ledgers: [
        {
          source_id: prior.id,
          transmission_status: 'accepted',
          dian_status: 'accepted',
          sent_at: NOW,
          accepted_at: NOW,
          rejected_at: null,
        },
      ],
    });

    const result = await runInStoreContext(() => harness.service.remaining(PARENT_ID));

    expect(result.remaining_total).toEqual(decimal(35000));
    expect(result.lines.get(SOURCE_ITEM_ID)).toEqual({
      remaining_quantity: decimal(1.5),
      remaining_base: decimal(35000),
      remaining_total: decimal(35000),
      prior_notes: 1,
      prior_discount: decimal(0),
      prior_taxes: new Map(),
    });
  });

  it.each([
    ['validated without marker', { status: 'validated', transmission_status: 'draft' }, []],
    ['queued claim', { status: 'draft', transmission_status: 'queued' }, []],
    ['cancelled but reserved', { status: 'cancelled', transmission_status: 'cancelled', credit_limit_reserved_at: NOW }, []],
    ['voided with uncertain ledger', { status: 'voided', transmission_status: 'cancelled' }, [{ transmission_status: 'error', dian_status: 'error', sent_at: null, accepted_at: null, rejected_at: null }]],
  ])('conservatively counts %s', async (_label, noteOverrides, ledgerOverrides) => {
    const prior = note(noteOverrides);
    const harness = createHarness({
      notes: [prior],
      ledgers: ledgerOverrides.map((ledger) => ({ source_id: prior.id, ...ledger })),
    });

    const result = await runInStoreContext(() => harness.service.remaining(PARENT_ID));
    expect(result.remaining_total).toEqual(decimal(35000));
  });

  it('does not count a definitive rejection even when its ledger has a submitted timestamp', async () => {
    const prior = note({ status: 'rejected', transmission_status: 'rejected' });
    const harness = createHarness({
      notes: [prior],
      ledgers: [
        {
          source_id: prior.id,
          transmission_status: 'rejected',
          dian_status: 'rejected',
          sent_at: NOW,
          accepted_at: null,
          rejected_at: NOW,
        },
      ],
    });

    const result = await runInStoreContext(() => harness.service.remaining(PARENT_ID));
    expect(result.remaining_total).toEqual(decimal(45000));
  });

  it('keeps a rejected note consuming credit while another ledger is uncertain', async () => {
    const prior = note({ status: 'rejected', transmission_status: 'rejected' });
    const harness = createHarness({
      notes: [prior],
      ledgers: [
        {
          source_id: prior.id,
          transmission_status: 'rejected',
          dian_status: 'rejected',
          sent_at: NOW,
          accepted_at: null,
          rejected_at: NOW,
        },
        {
          source_id: prior.id,
          transmission_status: 'queued',
          dian_status: 'pending',
          sent_at: null,
          accepted_at: null,
          rejected_at: null,
        },
      ],
    });

    const result = await runInStoreContext(() => harness.service.remaining(PARENT_ID));
    expect(result.remaining_total).toEqual(decimal(35000));
  });

  it('rejects duplicate or foreign source lines and enforces global and per-line limits', async () => {
    const harness = createHarness();

    await expect(
      runInStoreContext(() =>
        harness.service.assertCanCreate(PARENT_ID, candidate({ total_amount: decimal(45001) })),
      ),
    ).rejects.toMatchObject({ errorCode: ErrorCodes.INVOICING_NOTE_LIMIT_001.code });
    await expect(
      runInStoreContext(() =>
        harness.service.assertCanCreate(
          PARENT_ID,
          candidate({
            lines: [
              { ...candidate().lines[0], quantity: decimal(3) },
            ],
          }),
        ),
      ),
    ).rejects.toMatchObject({ errorCode: ErrorCodes.INVOICING_NOTE_LIMIT_001.code });
    await expect(
      runInStoreContext(() =>
        harness.service.assertCanCreate(
          PARENT_ID,
          candidate({
            lines: [candidate().lines[0], candidate().lines[0]],
          }),
        ),
      ),
    ).rejects.toBeInstanceOf(VendixHttpException);
    await expect(
      runInStoreContext(() =>
        harness.service.assertCanCreate(
          PARENT_ID,
          candidate({
            lines: [{ ...candidate().lines[0], source_invoice_item_id: 999 }],
          }),
        ),
      ),
    ).rejects.toBeInstanceOf(VendixHttpException);
    expect(harness.tx.$queryRaw).toHaveBeenCalled();
  });

  it('reserves validation atomically on a draft note and uses the caller include', async () => {
    const draft = note({ status: 'draft', credit_limit_reserved_at: null });
    const harness = createHarness({ notes: [draft] });

    const result = await runInStoreContext(() =>
      harness.service.reserveValidation(draft.id, { invoice_items: true }),
    );

    expect(result).toBe(draft);
    expect(harness.tx.invoices.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'validated', credit_limit_reserved_at: expect.any(Date) }),
      }),
    );
  });

  it('rechecks send balance and claims queued before external transmission', async () => {
    const draft = note({ status: 'validated' });
    const harness = createHarness({ notes: [draft] });

    await runInStoreContext(() => harness.service.ensureForSend(draft.id));

    expect(harness.tx.invoices.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          transmission_status: 'queued',
          credit_limit_reserved_at: expect.any(Date),
        }),
      }),
    );
  });

  it('releases only proven definitive rejection or pretransmission cancellation', async () => {
    const reserved = note({
      status: 'validated',
      transmission_status: 'rejected',
      credit_limit_reserved_at: NOW,
    });
    const rejected = createHarness({
      notes: [reserved],
      ledgers: [
        {
          source_id: reserved.id,
          transmission_status: 'rejected',
          dian_status: 'rejected',
          sent_at: NOW,
          accepted_at: null,
          rejected_at: NOW,
        },
      ],
    });
    await runInStoreContext(() =>
      rejected.service.transition(
        reserved.id,
        { status: 'rejected' },
        { invoice_items: true },
        'definitive_rejection',
        'validated',
      ),
    );
    expect(rejected.updates[0]).toMatchObject({ credit_limit_reserved_at: null });

    const queued = createHarness({
      notes: [
        note({ status: 'validated', transmission_status: 'queued', credit_limit_reserved_at: NOW }),
      ],
    });
    await runInStoreContext(() =>
      queued.service.transition(
        91,
        { status: 'cancelled' },
        { invoice_items: true },
        'pretransmission_cancel',
        'validated',
      ),
    );
    expect(queued.updates[0]).not.toHaveProperty('credit_limit_reserved_at');

    const pretransmission = createHarness({
      notes: [note({ status: 'validated', transmission_status: 'draft', credit_limit_reserved_at: NOW })],
    });
    await runInStoreContext(() =>
      pretransmission.service.transition(
        91,
        { status: 'cancelled' },
        { invoice_items: true },
        'pretransmission_cancel',
        'validated',
      ),
    );
    expect(pretransmission.updates[0]).toMatchObject({ credit_limit_reserved_at: null });
  });

  it('does not release when another ledger attempt is uncertain and preserves manual rejection markers', async () => {
    const reserved = note({ status: 'validated', credit_limit_reserved_at: NOW });
    const harness = createHarness({
      notes: [reserved],
      ledgers: [
        {
          source_id: reserved.id,
          transmission_status: 'rejected',
          dian_status: 'rejected',
          sent_at: NOW,
          accepted_at: null,
          rejected_at: NOW,
        },
        {
          source_id: reserved.id,
          transmission_status: 'error',
          dian_status: 'error',
          sent_at: null,
          accepted_at: null,
          rejected_at: null,
        },
      ],
    });

    await runInStoreContext(() =>
      harness.service.transition(
        reserved.id,
        { status: 'rejected' },
        { invoice_items: true },
        'definitive_rejection',
        'validated',
      ),
    );
    expect(harness.updates[0]).not.toHaveProperty('credit_limit_reserved_at');

    const manual = createHarness({
      notes: [note({ status: 'validated', credit_limit_reserved_at: NOW })],
    });
    await runInStoreContext(() =>
      manual.service.transition(91, { status: 'rejected' }, { invoice_items: true }, 'none', 'validated'),
    );
    expect(manual.updates[0]).not.toHaveProperty('credit_limit_reserved_at');
  });

  it('does not overwrite fresh acceptance with stale cancel, but records late acceptance', async () => {
    const acceptedNote = note({
      status: 'validated',
      transmission_status: 'queued',
      dian_status: 'pending',
      credit_limit_reserved_at: null,
    });
    const acceptedLedger = {
      source_id: acceptedNote.id,
      transmission_status: 'accepted',
      dian_status: 'accepted',
      sent_at: NOW,
      accepted_at: NOW,
      rejected_at: null,
    };
    const stale = createHarness({ notes: [acceptedNote], ledgers: [acceptedLedger] });
    await expect(
      runInStoreContext(() =>
        stale.service.transition(
          acceptedNote.id,
          { status: 'cancelled' },
          { invoice_items: true },
          'none',
          'validated',
        ),
      ),
    ).rejects.toBeInstanceOf(VendixHttpException);
    expect(stale.tx.invoices.updateMany).not.toHaveBeenCalled();

    const late = createHarness({
      notes: [note({ status: 'cancelled', transmission_status: 'queued', credit_limit_reserved_at: null })],
      ledgers: [],
    });
    await runInStoreContext(() =>
      late.service.transition(91, { status: 'accepted', dian_status: 'accepted' }, { invoice_items: true }, 'none', 'sent'),
    );
    expect(late.updates[0]).toMatchObject({ status: 'accepted', credit_limit_reserved_at: expect.any(Date) });
  });

  it('protects sent debit notes from reject/cancel/void when the ledger proves acceptance', async () => {
    const transitions = [
      { status: 'rejected', release: 'definitive_rejection' as const },
      { status: 'cancelled', release: 'pretransmission_cancel' as const },
      { status: 'voided', release: 'pretransmission_cancel' as const },
    ] as const;

    for (const transition of transitions) {
      const debitNote = note({
        invoice_type: 'debit_note',
        status: 'sent',
        transmission_status: 'submitted',
        dian_status: 'pending',
        sent_at: NOW,
        accepted_at: null,
      });
      const harness = createHarness({
        notes: [debitNote],
        ledgers: [{
          document_type: 'debit_note',
          source_id: debitNote.id,
          transmission_status: 'accepted',
          dian_status: 'accepted',
          sent_at: NOW,
          accepted_at: NOW,
          rejected_at: null,
        }],
      });
      harness.tx.fiscal_transmissions.findMany.mockImplementation(async ({ where }: any) =>
        where.document_type?.in?.includes('debit_note')
          ? harness.ledgers.filter((row) => where.source_id.in.includes(row.source_id as number))
          : [],
      );

      await expect(runInStoreContext(() =>
        harness.service.transition(
          debitNote.id,
          { status: transition.status },
          { invoice_items: true },
          transition.release,
          'sent',
        ),
      )).rejects.toBeInstanceOf(VendixHttpException);

      expect(harness.tx.invoices.updateMany).not.toHaveBeenCalled();
      expect(harness.tx.fiscal_transmissions.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            organization_id: ORG_ID,
            store_id: STORE_ID,
            accounting_entity_id: ENTITY_ID,
            document_type: { in: ['credit_note', 'debit_note'] },
            source_type: 'invoice',
            source_id: { in: [debitNote.id] },
          }),
        }),
      );
    }
  });

  it('records a real late DIAN acceptance even while the scoped parent projection is rejected', async () => {
    const lateNote = note({
      status: 'sent',
      transmission_status: 'submitted',
      credit_limit_reserved_at: NOW,
      sent_at: NOW,
    });
    const late = createHarness({
      parent: invoice({
        status: 'rejected',
        transmission_status: 'rejected',
        dian_status: 'rejected',
        accepted_at: null,
      }),
      notes: [lateNote],
      ledgers: [{
        source_id: lateNote.id,
        transmission_status: 'accepted',
        dian_status: 'accepted',
        sent_at: NOW,
        accepted_at: NOW,
        rejected_at: null,
      }],
    });

    await runInStoreContext(() =>
      late.service.transition(
        91,
        { status: 'accepted', dian_status: 'accepted', transmission_status: 'accepted' },
        { invoice_items: true },
        'none',
        'sent',
      ),
    );
    expect(late.updates[0]).toMatchObject({ status: 'accepted', credit_limit_reserved_at: NOW });
  });

  it('matches an accepted historical note by unique core metadata when optional snapshots are absent', async () => {
    const historical = note({
      status: 'accepted',
      transmission_status: 'accepted',
      dian_status: 'accepted',
      accepted_at: NOW,
      invoice_items: [item({
        id: 171,
        invoice_id: 91,
        source_invoice_item_id: null,
        unit_code: null,
        account_code: null,
        price_unit_quantity: null,
        quantity: decimal(0.5),
        unit_price: decimal(20000),
        total_amount: decimal(10000),
      })],
    });
    const harness = createHarness({ notes: [historical] });

    const remaining = await runInStoreContext(() => harness.service.remaining(PARENT_ID));
    expect(remaining.lines.get(SOURCE_ITEM_ID)?.remaining_quantity).toEqual(decimal(1.5));
  });

  it('accepts legacy null source unit/divisor snapshots only after unique product-description proof', async () => {
    const parent = invoice({
      invoice_items: [item({ unit_code: null, price_unit_quantity: null })],
    });
    const historical = note({
      status: 'accepted',
      transmission_status: 'accepted',
      dian_status: 'accepted',
      accepted_at: NOW,
      invoice_items: [item({
        id: 171,
        invoice_id: 91,
        source_invoice_item_id: null,
        unit_code: 'NIU',
        price_unit_quantity: 1,
        quantity: decimal(0.5),
        unit_price: decimal(20000),
        total_amount: decimal(10000),
      })],
    });
    const harness = createHarness({ parent, notes: [historical] });

    const remaining = await runInStoreContext(() => harness.service.remaining(PARENT_ID));
    expect(remaining.lines.get(SOURCE_ITEM_ID)?.remaining_quantity).toEqual(decimal(1.5));
  });

  it('uses a unique financial source-line snapshot to resolve repeated SKU and description', async () => {
    const firstSource = item({ financial_source_line_id: 501 });
    const secondSource = item({ id: 72, financial_source_line_id: 502 });
    const prior = note({
      status: 'accepted',
      transmission_status: 'accepted',
      dian_status: 'accepted',
      accepted_at: NOW,
      invoice_items: [item({
        id: 171,
        invoice_id: 91,
        source_invoice_item_id: null,
        description: 'Historical description differs',
        financial_source_line_id: 502,
        quantity: decimal(0.5),
        unit_price: decimal(20000),
        total_amount: decimal(10000),
      })],
    });
    const parent = invoice({
      subtotal_amount: decimal(90000),
      total_amount: decimal(90000),
      invoice_items: [firstSource, secondSource],
    });
    const harness = createHarness({ parent, notes: [prior] });

    const remaining = await runInStoreContext(() => harness.service.remaining(PARENT_ID));
    expect(remaining.lines.get(71)?.remaining_quantity).toEqual(decimal(2));
    expect(remaining.lines.get(72)?.remaining_quantity).toEqual(decimal(1.5));
  });

  it('rejects a conflicting non-null unit snapshot and ambiguous repeated product-description lineage', async () => {
    const conflicting = note({
      status: 'accepted',
      transmission_status: 'accepted',
      dian_status: 'accepted',
      accepted_at: NOW,
      invoice_items: [item({
        id: 171,
        invoice_id: 91,
        source_invoice_item_id: null,
        unit_code: 'EA',
        quantity: decimal(0.5),
        unit_price: decimal(20000),
        total_amount: decimal(10000),
      })],
    });
    const unitConflict = createHarness({ notes: [conflicting] });
    await expect(
      runInStoreContext(() => unitConflict.service.remaining(PARENT_ID)),
    ).rejects.toMatchObject({ errorCode: ErrorCodes.INVOICING_NOTE_SOURCE_001.code });

    const repeatedParent = invoice({
      subtotal_amount: decimal(90000),
      total_amount: decimal(90000),
      invoice_items: [item(), item({ id: 72 })],
    });
    const ambiguousPrior = note({
      ...conflicting,
      invoice_items: [item({
        id: 171,
        invoice_id: 91,
        source_invoice_item_id: null,
        unit_code: 'NIU',
        quantity: decimal(0.5),
        unit_price: decimal(20000),
        total_amount: decimal(10000),
      })],
    });
    const ambiguous = createHarness({ parent: repeatedParent, notes: [ambiguousPrior] });
    await expect(
      runInStoreContext(() => ambiguous.service.remaining(PARENT_ID)),
    ).rejects.toMatchObject({ errorCode: ErrorCodes.INVOICING_NOTE_SOURCE_001.code });
  });

  it('checks both note types before numbering, caps only credits, and rejects non-correctable parents or DB overflow', async () => {
    const overCredit = note({
      status: 'draft',
      total_amount: decimal(50000),
      subtotal_amount: decimal(50000),
      invoice_items: [item({
        id: 171,
        invoice_id: 91,
        source_invoice_item_id: SOURCE_ITEM_ID,
        quantity: decimal(1),
        unit_price: decimal(50000),
        total_amount: decimal(50000),
      })],
    });
    const credit = createHarness({ notes: [overCredit] });
    await expect(
      runInStoreContext(() => credit.service.assertNoteBeforeNumbering(overCredit.id)),
    ).rejects.toMatchObject({ errorCode: ErrorCodes.INVOICING_NOTE_LIMIT_001.code });

    const overDebit = note({
      status: 'draft',
      invoice_type: 'debit_note',
      total_amount: decimal(50000),
      subtotal_amount: decimal(50000),
      invoice_items: [item({
        id: 171,
        invoice_id: 91,
        source_invoice_item_id: SOURCE_ITEM_ID,
        quantity: decimal(1),
        unit_price: decimal(50000),
        total_amount: decimal(50000),
      })],
    });
    const debit = createHarness({ notes: [overDebit] });
    await expect(
      runInStoreContext(() => debit.service.assertNoteBeforeNumbering(overDebit.id)),
    ).resolves.toBeUndefined();

    const unsupported = createHarness({
      parent: invoice({ invoice_type: 'support_document' }),
      notes: [note({ status: 'draft' })],
    });
    await expect(
      runInStoreContext(() => unsupported.service.assertNoteBeforeNumbering(91)),
    ).rejects.toMatchObject({ errorCode: ErrorCodes.INVOICING_NOTE_SOURCE_001.code });
    await expect(
      runInStoreContext(() => unsupported.service.assertCanCreate(PARENT_ID, candidate())),
    ).rejects.toMatchObject({ errorCode: ErrorCodes.INVOICING_NOTE_SOURCE_001.code });

    const overflow = note({
      status: 'draft',
      invoice_items: [item({
        id: 171,
        invoice_id: 91,
        source_invoice_item_id: SOURCE_ITEM_ID,
        quantity: decimal('100000000'),
      })],
    });
    const tooLarge = createHarness({ notes: [overflow] });
    await expect(
      runInStoreContext(() => tooLarge.service.assertNoteBeforeNumbering(overflow.id)),
    ).rejects.toMatchObject({ errorCode: ErrorCodes.INVOICING_NOTE_SOURCE_001.code });
  });
});
