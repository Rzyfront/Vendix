import {
  DUPLICATE_NUMBER_RULE_TEXT,
  InvoiceFlowService,
  MAX_DUPLICATE_REISSUES,
} from './invoice-flow.service';
import { FakeDb } from '../utils/numbering-fake-db.testing';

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

  it('isLegibleNonAcceptance: solo una respuesta legible y no aceptada cuenta como duplicado', () => {
    const { service } = build();
    expect(service.isLegibleNonAcceptance({ status: 'rejected', provider_data: {} })).toBe(true);
    expect(service.isLegibleNonAcceptance({ status: 'accepted' })).toBe(false);
    expect(service.isLegibleNonAcceptance(null)).toBe(false);
    expect(service.isLegibleNonAcceptance({ status: 'error' })).toBe(false);
    expect(
      service.isLegibleNonAcceptance({ status: 'rejected', provider_data: { dian_status_code: 'PARSE_ERROR' } }),
    ).toBe(false);
    expect(
      service.isLegibleNonAcceptance({ status: 'rejected', provider_data: { timed_out: true } }),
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

  const build = (verdict: any, ledger = 'submitted') => {
    const db = new FakeDb({
      invoice_resolutions: [{ id: 38, prefix: 'NCVS', range_to: 10_000_000, current_number: 9 }],
      invoices: [{ ...sent }],
    });
    const client = db.client();
    client.fiscal_transmissions = {
      findMany: jest.fn().mockResolvedValue([{ transmission_status: ledger }]),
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

  it('GetStatus responde rechazado (legible): vuelve a la bolsa y se le quita el número', async () => {
    const { service, db } = build({ status: 'rejected', provider_data: { dian_status_code: '99' } });

    const out = await service.releaseDiscardedNumber(sent, { ...sent }, 'cancelled_before_send');

    expect(out.invoice_number).toBeNull();
    expect(db.row('invoices', 60).invoice_number).toBeNull();
    expect(db.rows('invoice_number_recycles')[0]).toMatchObject({ status: 'available' });
  });

  it('nunca salió (ledger en cola): se libera sin consultar a la DIAN', async () => {
    const { service, db, checkStatus } = build(null, 'queued');

    await service.releaseDiscardedNumber(sent, { ...sent }, 'cancelled_before_send');

    expect(checkStatus).not.toHaveBeenCalled();
    expect(db.rows('invoice_number_recycles')[0]).toMatchObject({ status: 'available' });
  });
});
