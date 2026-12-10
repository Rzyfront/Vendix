import {
  DUPLICATE_NUMBER_RULE_TEXT,
  InvoiceFlowService,
  MAX_DUPLICATE_REISSUES,
} from './invoice-flow.service';
import { FakeDb } from '../utils/numbering-fake-db.testing';
import { InvoiceNumberGenerator } from '../utils/invoice-number-generator';

/**
 * P7b · Red de seguridad: si la DIAN rechaza porque ya tiene ese prefijo+número
 * (aceptado desde otra resolución, tienda o sistema), el número queda QUEMADO
 * con registro y el mismo documento se renumera con el siguiente libre y se
 * reenvía, sin error para el cajero.
 */
describe('InvoiceFlowService · P7b rechazo DIAN por número duplicado', () => {
  const invoice = {
    id: 50,
    organization_id: 94,
    accounting_entity_id: 116,
    store_id: 122,
    resolution_id: 38,
    invoice_number: 'NCVS7',
    invoice_type: 'credit_note',
    status: 'validated',
  };

  const build = () => {
    const db = new FakeDb({
      invoice_resolutions: [{ id: 38, prefix: 'NCVS', range_to: 10_000_000, current_number: 7 }],
      invoices: [{ ...invoice }],
    });
    const client = db.client();
    const service: any = Object.create(InvoiceFlowService.prototype);
    service.logger = { warn: jest.fn(), error: jest.fn(), log: jest.fn() };
    service.prisma = {
      withoutScope: () => client,
      invoices: client.invoices,
    };
    service.fiscal_ledger = { markRejected: jest.fn() };
    service.invoice_number_generator = {
      generateNextNumber: jest
        .fn()
        .mockResolvedValue({ invoice_number: 'NCVS8', resolution_id: 38, recycle_id: null }),
      linkRecycled: jest.fn(),
    };
    service.send = jest.fn().mockResolvedValue({ id: 50, status: 'accepted', invoice_number: 'NCVS8' });
    return { service, db };
  };

  const reissue = (service: any, attempts = 0) =>
    service.reissueAfterDuplicateNumber({
      id: 50,
      invoice,
      transmission_id: 3,
      provider_response: { success: false },
      detail: 'Regla 90 con GetStatus=rejected',
      attempts,
    });

  it('quema el número, renumera con el siguiente libre y reenvía sin lanzar', async () => {
    const { service, db } = build();

    await expect(reissue(service)).resolves.toMatchObject({ status: 'accepted', invoice_number: 'NCVS8' });

    expect(service.fiscal_ledger.markRejected).toHaveBeenCalledWith(3, { success: false });
    expect(db.rows('invoice_number_recycles')).toEqual([
      expect.objectContaining({
        organization_id: 94,
        resolution_id: 38,
        prefix: 'NCVS',
        number: 7,
        status: 'burned',
        reason: 'dian_duplicate_number',
        released_by: 'system',
        source_document_id: 50,
      }),
    ]);
    expect(service.invoice_number_generator.generateNextNumber).toHaveBeenCalledWith({
      document_type: 'credit_note',
      accounting_entity_id: 116,
      organization_id: 94,
      store_id: 122,
    });
    expect(db.row('invoices', 50)).toMatchObject({ invoice_number: 'NCVS8', resolution_id: 38, cufe: null });
    expect(service.send).toHaveBeenCalledWith(50, { duplicate_reissues: 1 });
  });

  it(`acotado: tras ${MAX_DUPLICATE_REISSUES} reemisiones sigue el camino normal de rechazo`, async () => {
    const { service, db } = build();

    await expect(reissue(service, MAX_DUPLICATE_REISSUES)).resolves.toBeNull();
    expect(db.rows('invoice_number_recycles')).toHaveLength(0);
    expect(service.send).not.toHaveBeenCalled();
    expect(db.row('invoices', 50).invoice_number).toBe('NCVS7');
  });

  it('isLegibleNonAcceptance: solo el 99 con errores de validación cuenta (r2·1: 98, 66 o sin código no)', () => {
    const { service } = build();
    expect(
      service.isLegibleNonAcceptance({
        status: 'rejected',
        provider_data: { dian_status_code: '99', dian_errors: ['FAD06'] },
      }),
    ).toBe(true);
    expect(service.isLegibleNonAcceptance({ status: 'rejected', provider_data: {} })).toBe(false);
    expect(
      service.isLegibleNonAcceptance({ status: 'rejected', provider_data: { dian_status_code: '98' } }),
    ).toBe(false);
    expect(
      service.isLegibleNonAcceptance({ status: 'rejected', provider_data: { dian_status_code: '66' } }),
    ).toBe(false);
    expect(service.isLegibleNonAcceptance({ status: 'accepted' })).toBe(false);
    expect(service.isLegibleNonAcceptance(null)).toBe(false);
    expect(service.isLegibleNonAcceptance({ status: 'error' })).toBe(false);
    expect(
      service.isLegibleNonAcceptance({ status: 'rejected', provider_data: { dian_status_code: 'PARSE_ERROR' } }),
    ).toBe(false);
    expect(
      service.isLegibleNonAcceptance({
        status: 'rejected',
        provider_data: { dian_status_code: '99', dian_errors: ['x'], timed_out: true },
      }),
    ).toBe(false);
  });

  it('el texto de regla reconoce el número ya usado y no otros rechazos', () => {
    expect(DUPLICATE_NUMBER_RULE_TEXT.test('El número de documento ya existe para el emisor')).toBe(true);
    expect(DUPLICATE_NUMBER_RULE_TEXT.test('Número de factura duplicado')).toBe(true);
    expect(DUPLICATE_NUMBER_RULE_TEXT.test('Valor del CUFE no está calculado correctamente')).toBe(false);
    expect(DUPLICATE_NUMBER_RULE_TEXT.test('No se permiten caracteres adicionales como espacios o guiones')).toBe(false);
  });
});

describe('InvoiceFlowService · descarte de un documento que salió hacia la DIAN (R5, precisión 3b)', () => {
  const sent = {
    id: 60,
    organization_id: 94,
    accounting_entity_id: 116,
    store_id: 122,
    resolution_id: 38,
    invoice_number: 'NCVS9',
    invoice_type: 'credit_note',
    status: 'validated',
    transmission_status: null,
    send_status: 'pending',
    dian_status: 'not_applicable',
    cufe: 'cude-123',
  };

  const REJECTED = {
    status: 'rejected',
    transmission_status: 'rejected',
    send_status: 'sent_error',
    dian_status: 'rejected',
  };
  const REJECTED_99 = {
    status: 'rejected',
    provider_data: { dian_status_code: '99', dian_errors: ['FAD06: valor del CUDE'] },
  };

  const build = (verdict: any, ledger: string | string[] = 'submitted', row: any = sent) => {
    const db = new FakeDb({
      invoice_resolutions: [{ id: 38, prefix: 'NCVS', range_to: 10_000_000, current_number: 9 }],
      invoices: [{ ...row }],
    });
    const client = db.client();
    const statuses = Array.isArray(ledger) ? ledger : [ledger];
    client.fiscal_transmissions = {
      findMany: jest.fn().mockResolvedValue(statuses.map((s) => ({ transmission_status: s }))),
    };
    const checkStatus = jest.fn(async () => {
      if (verdict instanceof Error) throw verdict;
      return verdict;
    });
    const service: any = Object.create(InvoiceFlowService.prototype);
    service.logger = { warn: jest.fn(), error: jest.fn(), log: jest.fn() };
    service.prisma = { withoutScope: () => client };
    service.resolver = { resolve: jest.fn().mockResolvedValue({ checkStatus }) };
    return { service, db, checkStatus };
  };

  it('timeout y GetStatus sin certeza: NO se libera, queda pending_review y conserva su número', async () => {
    const { service, db, checkStatus } = build(new Error('DIAN timeout'));

    const out = await service.releaseDiscardedNumber(sent, { ...sent, status: 'cancelled' }, 'cancelled_before_send');

    expect(checkStatus).toHaveBeenCalledWith('cude-123', expect.anything());
    expect(out.invoice_number).toBe('NCVS9');
    expect(db.row('invoices', 60).invoice_number).toBe('NCVS9');
    expect(db.rows('invoice_number_recycles')).toEqual([
      expect.objectContaining({ number: 9, status: 'pending_review', released_by: 'system' }),
    ]);
  });

  it('GetStatus responde aceptado: nunca se libera ni se registra', async () => {
    const { service, db } = build({ status: 'accepted', provider_data: {} });

    const out = await service.releaseDiscardedNumber(sent, { ...sent }, 'cancelled_before_send');

    expect(out.invoice_number).toBe('NCVS9');
    expect(db.rows('invoice_number_recycles')).toHaveLength(0);
  });

  it('r2·1a · cancelación con ledger submitted + GetStatus 98 «en proceso» ⇒ pending_review, conserva su número', async () => {
    const { service, db, checkStatus } = build({
      status: 'rejected',
      provider_data: { dian_status_code: '98' },
    });

    const out = await service.releaseDiscardedNumber(sent, { ...sent, status: 'cancelled' }, 'cancelled_before_send');

    expect(checkStatus).toHaveBeenCalled();
    expect(out.invoice_number).toBe('NCVS9');
    expect(db.row('invoices', 60).invoice_number).toBe('NCVS9');
    expect(db.rows('invoice_number_recycles')).toEqual([
      expect.objectContaining({ number: 9, status: 'pending_review', note: 'dian_verdict=unknown' }),
    ]);
  });

  it('r2·1a · GetStatus 66 «no encontrado» ⇒ pending_review (sin certeza no se libera)', async () => {
    const { service, db } = build({ status: 'rejected', provider_data: { dian_status_code: '66' } });

    const out = await service.releaseDiscardedNumber(sent, { ...sent }, 'cancelled_before_send');

    expect(out.invoice_number).toBe('NCVS9');
    expect(db.rows('invoice_number_recycles')[0]).toMatchObject({ status: 'pending_review' });
  });

  it('r2·1b · anulación de un rechazado cuyo reenvío dio timeout (ledger error) ⇒ pending_review aunque GetStatus diga 99', async () => {
    const row = { ...sent, ...REJECTED };
    const { service, db } = build(REJECTED_99, ['rejected', 'error'], row);

    const out = await service.releaseDiscardedNumber(row, { ...row, status: 'voided' }, 'dian_rejected_voided');

    expect(out.invoice_number).toBe('NCVS9');
    expect(db.row('invoices', 60).invoice_number).toBe('NCVS9');
    expect(db.rows('invoice_number_recycles')[0]).toMatchObject({ status: 'pending_review' });
  });

  it('r2·1 · rechazo definitivo: última fila del ledger rejected + GetStatus 99 con errores ⇒ available y se le quita el número', async () => {
    const row = { ...sent, ...REJECTED };
    const { service, db } = build(REJECTED_99, 'rejected', row);

    const out = await service.releaseDiscardedNumber(row, { ...row, status: 'voided' }, 'dian_rejected_voided');

    expect(out.invoice_number).toBeNull();
    expect(db.row('invoices', 60).invoice_number).toBeNull();
    expect(db.rows('invoice_number_recycles')[0]).toMatchObject({ status: 'available', reason: 'dian_rejected_voided' });
  });

  it('el ledger se lee ordenado (la última fila manda)', async () => {
    const { service } = build(REJECTED_99, 'rejected', { ...sent, ...REJECTED });
    const client = service.prisma.withoutScope();

    await service.releaseDiscardedNumber({ ...sent, ...REJECTED }, { ...sent }, 'dian_rejected_voided');

    expect(client.fiscal_transmissions.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: [{ updated_at: 'asc' }, { id: 'asc' }] }),
    );
  });

  it('nunca salió (ledger en cola): se libera sin consultar a la DIAN', async () => {
    const { service, db, checkStatus } = build(null, 'queued');

    await service.releaseDiscardedNumber(sent, { ...sent }, 'cancelled_before_send');

    expect(checkStatus).not.toHaveBeenCalled();
    expect(db.rows('invoice_number_recycles')[0]).toMatchObject({ status: 'available' });
  });
});

/** Generador REAL sobre la base en memoria (P3-1). */
const buildGenerator = (db: FakeDb) => {
  const client = db.client();
  return new InvoiceNumberGenerator(
    { withoutScope: () => client } as any,
    { resolveAccountingEntityForFiscal: jest.fn() } as any,
    { reveal: jest.fn((stored: any) => stored?.technical_key ?? null) } as any,
    { emit: jest.fn() } as any,
  );
};
const recycles = (db: FakeDb) => db.rows('invoice_number_recycles');
const reservations = (db: FakeDb, number: number) =>
  db.rows('invoice_number_reservations').filter((r) => r.number === number);

describe('P3-1 · reemisión por número duplicado: falla el update del documento', () => {
  const invoice = {
    id: 50,
    organization_id: 94,
    accounting_entity_id: 116,
    store_id: 122,
    resolution_id: 38,
    invoice_number: 'NCVS7',
    invoice_type: 'credit_note',
    status: 'validated',
  };

  const build = () => {
    const db = new FakeDb({
      accounting_entities: [
        { id: 116, fiscal_scope: 'STORE', store_id: 122, organization_id: 94 },
      ],
      stores: [
        { id: 122, name: 'Tienda 122', organization_id: 94, is_active: true },
      ],
      invoice_resolutions: [
        {
          id: 38,
          accounting_entity_id: 116,
          organization_id: 94,
          store_id: 122,
          document_type: 'credit_note',
          prefix: 'NCVS',
          range_to: 10_000_000,
          current_number: 7,
        },
      ],
      invoices: [{ ...invoice }],
    });
    const client = db.client();
    const generator = buildGenerator(db);
    const service: any = Object.create(InvoiceFlowService.prototype);
    service.logger = { warn: jest.fn(), error: jest.fn(), log: jest.fn() };
    service.prisma = {
      withoutScope: () => client,
      invoices: {
        ...client.invoices,
        update: jest.fn().mockRejectedValue(new Error('update failed')),
      },
    };
    service.fiscal_ledger = { markRejected: jest.fn() };
    service.invoice_number_generator = generator;
    service.send = jest.fn();
    return { db, service, generator };
  };

  it('libera el número nuevo y el viejo sigue quemado; no reenvía', async () => {
    const { db, service, generator } = build();

    await expect(
      service.reissueAfterDuplicateNumber({
        id: 50,
        invoice,
        transmission_id: 3,
        provider_response: { success: false },
        detail: 'Regla 90',
        attempts: 0,
      }),
    ).rejects.toThrow('update failed');

    expect(service.send).not.toHaveBeenCalled();
    expect(db.row('invoices', 50).invoice_number).toBe('NCVS7');
    expect(recycles(db)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          number: 7,
          status: 'burned',
          reason: 'dian_duplicate_number',
        }),
        expect.objectContaining({
          number: 8,
          status: 'available',
          reason: 'document_creation_failed',
        }),
      ]),
    );
    expect(recycles(db)).toHaveLength(2);
    expect(reservations(db, 8)).toHaveLength(0);

    // El número liberado vuelve a salir de la misma resolución; el quemado no.
    await expect(
      generator.generateNextNumber({
        organization_id: 94,
        accounting_entity_id: 116,
        document_type: 'credit_note',
        store_id: 122,
      }),
    ).resolves.toMatchObject({ invoice_number: 'NCVS8', resolution_id: 38 });
  });
});
