import { RequestContextService } from '@common/context/request-context.service';
import { HttpException } from '@nestjs/common';
import { InvoiceFlowService, resolveDiscardRoute } from './invoice-flow.service';

/**
 * QUI-683 — ciclo de vida del documento soporte después de aceptado.
 *
 * Un documento soporte ACEPTADO por la DIAN no se anula: se corrige con una
 * nota de ajuste al documento soporte (tipo 95). Recomendarle «nota crédito»
 * al operador lo manda a un documento que la DIAN no recibe sobre un CUDS. Las
 * facturas de venta conservan su salida de siempre: la nota crédito.
 *
 * El endpoint `GET store/invoicing/:id/dian-status` consulta la DIAN en vivo
 * con la llave fiscal guardada, por el cliente con alcance de tienda: un id de
 * otra tienda no existe para quien pregunta (404) y la DIAN ni se consulta.
 */

type InvoiceRow = Record<string, unknown>;

function buildService(options: {
  invoice: InvoiceRow | null;
  provider?: { checkStatus: jest.Mock };
}) {
  const invoices = {
    findFirst: jest.fn().mockResolvedValue(options.invoice),
  };
  const prisma = { invoices };
  const resolver = {
    resolve: jest.fn().mockResolvedValue(options.provider ?? null),
  };
  const service = new InvoiceFlowService(
    prisma as never,
    resolver as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  );
  return { service, invoices, resolver };
}

async function captureError(promise: Promise<unknown>): Promise<HttpException> {
  try {
    await promise;
  } catch (error) {
    return error as HttpException;
  }
  throw new Error('Expected the call to reject');
}

function body(error: HttpException): {
  error_code: string;
  message: string;
  details?: { discard_route?: { action: string; label: string } };
} {
  return error.getResponse() as never;
}

describe('InvoiceFlowService — documento soporte aceptado se corrige con nota de ajuste', () => {
  it('anular un documento soporte aceptado sugiere la nota de ajuste, no la nota crédito', async () => {
    const { service } = buildService({
      invoice: { id: 9, invoice_type: 'support_document', status: 'accepted' },
    });

    const error = await captureError(service.void(9));

    expect(error.getStatus()).toBe(400);
    expect(body(error).error_code).toBe('INVOICING_STATUS_002');
    expect(body(error).message).toMatch(/nota de ajuste/i);
    expect(body(error).message).not.toMatch(/nota crédito/i);
    expect(body(error).details?.discard_route).toMatchObject({
      action: 'adjustment_note',
      label: 'Emitir nota de ajuste',
    });
  });

  it('una factura de venta aceptada sigue sugiriendo la nota crédito', async () => {
    const { service } = buildService({
      invoice: { id: 10, invoice_type: 'sales_invoice', status: 'accepted' },
    });

    const error = await captureError(service.void(10));

    expect(body(error).error_code).toBe('INVOICING_STATUS_002');
    expect(body(error).message).toBe(
      'Un documento aceptado por la DIAN no se anula: emite una nota crédito que lo corrija o lo revierta. La anulación sólo aplica a documentos que la DIAN nunca aceptó.',
    );
    expect(body(error).details?.discard_route).toMatchObject({
      action: 'credit_note',
      label: 'Emitir nota crédito',
    });
  });

  it('descartar un documento soporte aceptado también nombra la nota de ajuste', async () => {
    const { service } = buildService({
      invoice: { id: 11, invoice_type: 'support_document', status: 'accepted' },
    });

    const error = await captureError(service.cancel(11));

    expect(body(error).error_code).toBe('INVOICING_STATUS_001');
    expect(body(error).message).toContain('«Emitir nota de ajuste»');
    expect(body(error).details?.discard_route?.action).toBe('adjustment_note');
  });

  it('la ruta de descarte solo cambia para soportes aceptados', () => {
    expect(
      resolveDiscardRoute({ status: 'accepted', invoice_type: 'support_document' }).action,
    ).toBe('adjustment_note');
    expect(
      resolveDiscardRoute({ status: 'accepted', invoice_type: 'support_adjustment_note' }).action,
    ).toBe('adjustment_note');
    expect(
      resolveDiscardRoute({ status: 'accepted', invoice_type: 'purchase_invoice' }).action,
    ).toBe('adjustment_note');
    expect(
      resolveDiscardRoute({ status: 'accepted', invoice_type: 'sales_invoice' }).action,
    ).toBe('credit_note');
    expect(
      resolveDiscardRoute({ status: 'rejected', invoice_type: 'support_document' }),
    ).toMatchObject({ action: 'void', label: 'Anular' });
    expect(
      resolveDiscardRoute({ status: 'draft', invoice_type: 'support_document' }).action,
    ).toBe('cancel');
  });
});

describe('InvoiceFlowService.getDianStatus — consulta en vivo por CUDS', () => {
  const acceptedSupport = {
    id: 9,
    invoice_number: 'DS100',
    invoice_type: 'support_document',
    status: 'accepted',
    cufe: 'cuds-abc',
  };

  it('un id de otra tienda responde 404 y no consulta la DIAN', async () => {
    // El cliente con alcance de tienda (StorePrismaService) no devuelve filas
    // de otra tienda: para quien pregunta, el documento no existe.
    const { service, invoices, resolver } = buildService({ invoice: null });

    const error = await captureError(service.getDianStatus(77));

    expect(error.getStatus()).toBe(404);
    expect(body(error).error_code).toBe('INVOICING_FIND_001');
    expect(invoices.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 77 } }),
    );
    expect(resolver.resolve).not.toHaveBeenCalled();
  });

  it('consulta con el CUDS y la configuración del documento soporte, y mapea la respuesta', async () => {
    const provider = {
      checkStatus: jest.fn().mockResolvedValue({
        tracking_id: 'cuds-abc',
        status: 'accepted',
        message: 'Procesado Correctamente.',
        cufe: 'cuds-abc',
        provider_data: {
          dian_status_code: '00',
          rule_messages: [
            { code: 'RUT01', text: 'Responsabilidad no informada', severity: 'notificacion' },
          ],
          application_response_xml: '<xml/>',
          timed_out: false,
        },
      }),
    };
    const { service, resolver } = buildService({ invoice: acceptedSupport, provider });

    const result = await service.getDianStatus(9);

    expect(resolver.resolve).toHaveBeenCalledWith({ configuration_type: 'support_document' });
    expect(provider.checkStatus).toHaveBeenCalledWith('cuds-abc', {
      configuration_type: 'support_document',
    });
    expect(result).toEqual({
      invoice_id: 9,
      invoice_number: 'DS100',
      invoice_type: 'support_document',
      document_key: 'cuds-abc',
      document_key_label: 'CUDS',
      local_status: 'accepted',
      dian_status: 'accepted',
      dian_status_code: '00',
      message: 'Procesado Correctamente.',
      rules: [
        { code: 'RUT01', text: 'Responsabilidad no informada', severity: 'notificacion' },
      ],
      checked_at: expect.any(String),
    });
    // La evidencia cruda de la DIAN no viaja a la pantalla.
    expect(JSON.stringify(result)).not.toContain('<xml/>');
  });

  it('una DIAN que no respondió se informa como no disponible, no como rechazo', async () => {
    const provider = {
      checkStatus: jest.fn().mockResolvedValue({
        tracking_id: 'cuds-abc',
        status: 'rejected',
        message: 'Failed to parse response',
        provider_data: { dian_status_code: 'PARSE_ERROR', timed_out: true },
      }),
    };
    const { service } = buildService({ invoice: acceptedSupport, provider });

    const result = await service.getDianStatus(9);

    expect(result.dian_status).toBe('unavailable');
    expect(result.local_status).toBe('accepted');
  });

  it('un rechazo de la DIAN se informa como rechazo con sus reglas', async () => {
    const provider = {
      checkStatus: jest.fn().mockResolvedValue({
        tracking_id: 'cuds-abc',
        status: 'rejected',
        message: 'Documento con errores en campos mandatorios.',
        provider_data: {
          dian_status_code: '99',
          rule_messages: [{ code: 'DSAJ01', text: 'CUDS no válido', severity: 'rechazo' }],
          timed_out: false,
        },
      }),
    };
    const { service } = buildService({ invoice: acceptedSupport, provider });

    const result = await service.getDianStatus(9);

    expect(result.dian_status).toBe('rejected');
    expect(result.dian_status_code).toBe('99');
    expect(result.rules).toEqual([
      { code: 'DSAJ01', text: 'CUDS no válido', severity: 'rechazo' },
    ]);
  });

  it('una factura de venta consulta con su CUFE y la configuración de facturación', async () => {
    const provider = {
      checkStatus: jest.fn().mockResolvedValue({
        tracking_id: 'cufe-1',
        status: 'accepted',
        provider_data: { dian_status_code: '00', timed_out: false },
      }),
    };
    const { service, resolver } = buildService({
      invoice: {
        id: 3,
        invoice_number: 'FE3',
        invoice_type: 'sales_invoice',
        status: 'accepted',
        cufe: 'cufe-1',
      },
      provider,
    });

    const result = await service.getDianStatus(3);

    expect(resolver.resolve).toHaveBeenCalledWith({ configuration_type: 'invoicing' });
    expect(provider.checkStatus).toHaveBeenCalledWith('cufe-1', {
      configuration_type: 'invoicing',
    });
    expect(result.document_key_label).toBe('CUFE');
    expect(result.message).toBeNull();
    expect(result.rules).toEqual([]);
  });

  it('un documento sin CUDS todavía no se puede consultar y la DIAN no se llama', async () => {
    const { service, resolver } = buildService({
      invoice: { ...acceptedSupport, status: 'draft', cufe: null },
    });

    const error = await captureError(service.getDianStatus(9));

    expect(body(error).error_code).toBe('INVOICING_STATUS_002');
    expect(body(error).message).toMatch(/CUDS/);
    expect(resolver.resolve).not.toHaveBeenCalled();
  });

  it('un fallo de comunicación con la DIAN responde 502 con la causa', async () => {
    const provider = {
      checkStatus: jest.fn().mockRejectedValue(new Error('ETIMEDOUT dian')),
    };
    const { service } = buildService({ invoice: acceptedSupport, provider });

    const error = await captureError(service.getDianStatus(9));

    expect(error.getStatus()).toBe(502);
    expect(body(error).error_code).toBe('INVOICING_PROVIDER_001');
    expect(body(error).message).toContain('ETIMEDOUT dian');
  });
});

describe('InvoiceFlowService.confirmSupportDocument — documento en proceso (QUI-1382)', () => {
  const HOUR = 60 * 60 * 1000;
  const inProcess = (overrides: InvoiceRow = {}): InvoiceRow => ({
    id: 9,
    organization_id: 1,
    store_id: 2,
    invoice_number: 'DS100',
    invoice_type: 'support_document',
    status: 'sent',
    dian_status: 'pending',
    sent_at: new Date(Date.now() - HOUR),
    cufe: 'cuds-abc',
    provider_response: { provider_data: { dian_status_code: '98' } },
    ...overrides,
  });

  const setup = (
    invoice: InvoiceRow,
    status: Record<string, unknown>,
    claimed = true,
    transmission: InvoiceRow = { id: 800 },
  ) => {
    const provider = {
      checkStatus: jest.fn().mockResolvedValue({ tracking_id: 't', ...status }),
      sendSupportDocument: jest.fn(),
    };
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const prisma = {
      invoices: { findFirst: jest.fn().mockResolvedValue(invoice), updateMany },
    };
    const ledger = {
      findInvoiceTransmission: jest.fn().mockResolvedValue(transmission),
      claimAcceptance: jest.fn().mockResolvedValue(claimed),
      markError: jest.fn(),
      markRejected: jest.fn(),
    };
    const none = {} as never;
    const emit = jest.fn();
    const service = new InvoiceFlowService(
      prisma as never,
      { resolve: jest.fn().mockResolvedValue(provider) } as never,
      { emit } as never, none, ledger as never, none, none, none, none, none, none, none,
    );
    const apply = jest
      .spyOn(service as never, 'applyDianAcceptance' as never)
      .mockResolvedValue({ ...invoice, status: 'accepted' } as never);
    jest
      .spyOn(service as never, 'resolveWithholdingBatches' as never)
      .mockResolvedValue([] as never);
    return { service, provider, ledger, updateMany, apply, emit };
  };

  it('aceptado: aplica el resultado una vez y nunca vuelve a enviar', async () => {
    const { service, provider, apply } = setup(inProcess(), {
      status: 'accepted',
      provider_data: { dian_status_code: '00' },
    });
    await expect(service.confirmSupportDocument(9)).resolves.toMatchObject({ outcome: 'accepted' });
    expect(apply).toHaveBeenCalledTimes(1);
    expect(provider.sendSupportDocument).not.toHaveBeenCalled();
  });

  it('dos consultas a la vez: la que pierde la reserva no contabiliza', async () => {
    const { service, apply } = setup(
      inProcess(),
      { status: 'accepted', provider_data: { dian_status_code: '00' } },
      false,
    );
    const error = await captureError(service.confirmSupportDocument(9));
    expect(body(error).error_code).toBe('FISCAL_SEND_IN_PROGRESS');
    expect(apply).not.toHaveBeenCalled();
  });

  it('todavía en proceso: no cambia nada', async () => {
    const { service, updateMany } = setup(inProcess(), {
      status: 'pending',
      provider_data: { dian_status_code: '98' },
    });
    await expect(service.confirmSupportDocument(9)).resolves.toMatchObject({ outcome: 'in_process' });
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('la DIAN no lo tiene: queda para reenviar, sin llamarlo rechazo', async () => {
    const { service, updateMany, ledger, emit } = setup(inProcess(), {
      status: 'rejected',
      provider_data: { dian_status_code: '66' },
    });
    await expect(service.confirmSupportDocument(9)).resolves.toMatchObject({ outcome: 'not_received' });
    expect(emit).not.toHaveBeenCalled();
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 9, status: 'sent' },
        data: expect.objectContaining({ status: 'rejected', dian_status: 'error' }),
      }),
    );
    expect(ledger.markError).toHaveBeenCalled();
    expect(ledger.markRejected).not.toHaveBeenCalled();
  });

  it('un rechazo que llega al consultar avisa una vez, igual que al enviar', async () => {
    const rejected = {
      status: 'rejected',
      provider_data: {
        dian_status_code: '99',
        dian_errors: [{ code: 'DSAJ25a', message: 'Tipo de documento no válido' }],
      },
    };
    const first = setup(inProcess(), rejected);
    await expect(first.service.confirmSupportDocument(9)).resolves.toMatchObject({ outcome: 'rejected' });
    expect(first.emit).toHaveBeenCalledTimes(1);
    expect(first.emit).toHaveBeenCalledWith('invoice.dian_rejected', {
      invoice_id: 9,
      store_id: 2,
      organization_id: 1,
      invoice_type: 'support_document',
      invoice_number: 'DS100',
      reason: 'DSAJ25a: Tipo de documento no válido',
    });

    // Otra consulta ya lo había guardado: no se avisa dos veces.
    const second = setup(inProcess(), rejected);
    second.updateMany.mockResolvedValue({ count: 0 });
    await second.service.confirmSupportDocument(9);
    expect(second.emit).not.toHaveBeenCalled();
  });

  it('recién enviado, «no encontrado» todavía es en proceso', async () => {
    const { service, updateMany } = setup(inProcess({ sent_at: new Date() }), {
      status: 'rejected',
      provider_data: { dian_status_code: '66' },
    });
    await expect(service.confirmSupportDocument(9)).resolves.toMatchObject({ outcome: 'in_process' });
    expect(updateMany).not.toHaveBeenCalled();
  });

  describe('reenvío sin respuesta: el documento conserva el rechazo anterior', () => {
    const resent = () =>
      inProcess({
        status: 'rejected',
        dian_status: 'rejected',
        cufe: 'cuds-viejo',
        provider_response: { provider_data: { dian_status_code: '99' } },
      });
    const unanswered = {
      id: 800,
      transmission_status: 'error',
      error_code: 'FISCAL_TRANSMISSION_ERROR',
      cuds: 'cuds-nuevo',
      sent_at: new Date(Date.now() - HOUR),
      provider_response: { cuds: 'cuds-nuevo', xml_document: '<nuevo/>' },
    };

    it('antes de corregir pregunta por el último envío; si se aceptó, no se corrige', async () => {
      const { service, provider, ledger, updateMany, apply } = setup(
        resent(),
        { status: 'accepted', provider_data: { dian_status_code: '00' } },
        true,
        unanswered,
      );
      const error = await captureError(service.assertSupportCorrectable(9));
      expect(body(error).message).toMatch(/nota de ajuste/i);
      expect(provider.checkStatus).toHaveBeenCalledWith('cuds-nuevo', expect.anything());
      expect(updateMany.mock.calls[0][0].data).toMatchObject({ status: 'sent', cufe: 'cuds-nuevo' });
      expect(ledger.claimAcceptance).toHaveBeenCalledWith(
        800,
        expect.objectContaining({ cuds: 'cuds-nuevo' }),
      );
      expect(apply).toHaveBeenCalledWith(
        expect.objectContaining({
          provider_response: expect.objectContaining({
            cuds: 'cuds-nuevo',
            xml_document: '<nuevo/>',
          }),
        }),
      );
    });

    it('si la DIAN aún no responde por él, no deja corregir', async () => {
      const { service, updateMany } = setup(
        resent(),
        { status: 'pending', provider_data: { dian_status_code: '98' } },
        true,
        unanswered,
      );
      const error = await captureError(service.assertSupportCorrectable(9));
      expect(body(error).error_code).toBe('FISCAL_SEND_IN_PROGRESS');
      expect(updateMany).not.toHaveBeenCalled();
    });

    it('si ya se confirmó que la DIAN no lo tiene, se corrige sin volver a preguntar', async () => {
      const { service, provider } = setup(resent(), {}, true, {
        ...unanswered,
        error_code: 'DIAN_DOCUMENT_NOT_FOUND',
      });
      await expect(service.assertSupportCorrectable(9)).resolves.toBeUndefined();
      expect(provider.checkStatus).not.toHaveBeenCalled();
    });
  });

  it('un reenvío no transmite si el documento se corrigió mientras se preparaba', async () => {
    const { service, updateMany, ledger } = setup(inProcess({ status: 'rejected' }), {});
    const release = jest.fn();
    (ledger as Record<string, unknown>).releaseSubmission = release;
    updateMany.mockResolvedValue({ count: 0 });
    const claim = (
      service as unknown as {
        claimSupportResend(i: InvoiceRow, s: null, t: number): Promise<void>;
      }
    ).claimSupportResend.bind(service);
    const error = await captureError(claim({ id: 9, updated_at: new Date(5) }, null, 800));
    expect(body(error).error_code).toBe('INVOICING_REJECTED_CORRECTION_001');
    expect(updateMany.mock.calls[0][0].where.updated_at).toEqual({
      gte: new Date(5),
      lt: new Date(6),
    });
    expect(release).toHaveBeenCalledWith(800);
  });

  it('un aceptado no se corrige: se ajusta con una nota', async () => {
    const { service } = setup(inProcess({ status: 'accepted' }), {});
    const error = await captureError(service.assertSupportCorrectable(9));
    expect(body(error).message).toMatch(/nota de ajuste/i);
  });
});

describe('InvoiceFlowService — la nota de ajuste baja la cuenta por pagar (QUI-1382)', () => {
  const setup = (payable: InvoiceRow | null) => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue(payable ? [payable] : []),
      accounts_payable: { update: jest.fn() },
      invoices: { findFirst: jest.fn().mockResolvedValue({ withholding_amount: 40 }) },
      withholding_calculations: {
        findMany: jest.fn().mockResolvedValue([{ withholding_amount: 40 }]),
      },
    };
    const prisma = {};
    const none = {} as never;
    const service = new InvoiceFlowService(
      prisma as never, none, none, none, none, none, none, none, none, none, none, none,
    );
    const apply = () =>
      (
        service as unknown as {
          applyAdjustmentToAccountsPayable(client: unknown, note: InvoiceRow): Promise<number | null>;
        }
      ).applyAdjustmentToAccountsPayable(tx, {
        id: 20,
        organization_id: 1,
        related_invoice_id: 9,
        invoice_number: 'NA1',
        total_amount: 500,
        withholding_amount: 20,
      });
    return { tx, apply };
  };

  it('lee el saldo con la cuenta bloqueada y lo baja en la misma transacción', async () => {
    const { tx, apply } = setup({
      id: 7, original_amount: 960, paid_amount: 0, balance: 960, status: 'open', notes: null,
    });
    await expect(apply()).resolves.toEqual({ payable_id: 7, written_off: 0 });
    expect(tx.$queryRaw.mock.calls[0][0].join('?')).toContain('FOR NO KEY UPDATE');
    const { where, data } = tx.accounts_payable.update.mock.calls[0][0];
    expect(where).toEqual({ id: 7 });
    expect(Number(data.balance)).toBe(480);
  });

  it('con la compra ya pagada deja escrito el saldo a favor', async () => {
    const { tx, apply } = setup({
      id: 7, original_amount: 960, paid_amount: 960, balance: 0, status: 'paid', notes: 'Compra',
    });
    await apply();
    const { data } = tx.accounts_payable.update.mock.calls[0][0];
    expect(Number(data.balance)).toBe(0);
    expect(data.notes).toContain('saldo a favor 480.00');
  });

  it('una cuenta castigada sigue castigada e informa lo que ya había bajado', async () => {
    const { tx, apply } = setup({
      id: 7, original_amount: 960, paid_amount: 0, balance: 480, status: 'written_off', notes: null,
    });
    await expect(apply()).resolves.toEqual({ payable_id: 7, written_off: 480 });
    expect(tx.accounts_payable.update.mock.calls[0][0].data.status).toBe('written_off');
  });

  it('sin cuenta por pagar no escribe nada', async () => {
    const { tx, apply } = setup(null);
    await expect(apply()).resolves.toBeNull();
    expect(tx.accounts_payable.update).not.toHaveBeenCalled();
  });
});

describe('InvoiceFlowService — efectos de un documento soporte aceptado (QUI-1382)', () => {
  const NOTE: InvoiceRow = {
    id: 20,
    organization_id: 1,
    store_id: 2,
    supplier_id: 7,
    related_invoice_id: 9,
    invoice_type: 'support_adjustment_note',
    invoice_number: 'NA1',
    status: 'accepted',
    subtotal_amount: 200,
    tax_amount: 0,
    total_amount: 200,
    withholding_amount: 0,
  };
  const ORIGINAL: InvoiceRow = {
    ...NOTE,
    id: 9,
    related_invoice_id: null,
    invoice_type: 'support_document',
    invoice_number: 'DS9',
    subtotal_amount: 1000,
    total_amount: 1000,
  };
  const REVERSAL = {
    role: 'practiced',
    reversal: true,
    scalar: 0,
    year: 2026,
    resolution: { lines: [], uvt_value_used: 0, counterparty_type: null },
  };

  /** Base en memoria que deshace lo escrito si la transacción falla. */
  const setup = (late: InvoiceRow | null = null, late_rows: InvoiceRow[] = []) => {
    const db = {
      payable: {
        id: 7, original_amount: 1000, paid_amount: 0, balance: 1000, status: 'open', notes: null,
      } as InvoiceRow,
      failure: null as InvoiceRow | null,
      /** Lo que le falta a la compra que la nota corrige. */
      original_failure: null as InvoiceRow | null,
      practiced: [] as InvoiceRow[],
      withheld: 0,
      lock_error: null as Error | null,
    };
    const accounting_entry_failures = {
      findFirst: jest.fn(async ({ where }: { where: InvoiceRow }) => {
        const row = where.source_id === 9 ? db.original_failure : db.failure;
        return row && !row.resolved_at ? row : null;
      }),
      create: jest.fn(async ({ data }: { data: InvoiceRow }) => {
        db.failure = { id: 31, resolved_at: null, ...data };
        return db.failure;
      }),
      update: jest.fn(async ({ where, data }: { where: InvoiceRow; data: InvoiceRow }) =>
        Object.assign(where.id === 30 ? db.original_failure! : db.failure!, data),
      ),
    };
    const tx = {
      $queryRaw: jest.fn(async (sql: TemplateStringsArray, id?: number) => {
        if (sql.join('?').includes('accounting_entry_failures')) {
          return [id === 30 ? db.original_failure : db.failure];
        }
        if (db.lock_error) throw db.lock_error;
        return db.payable ? [db.payable] : [];
      }),
      accounting_entry_failures,
      accounts_payable: {
        findFirst: jest.fn(async () => db.payable),
        create: jest.fn(async ({ data }: { data: InvoiceRow }) => {
          if (db.lock_error) throw db.lock_error;
          db.payable = { id: 7, paid_amount: 0, ...data };
          return db.payable;
        }),
        update: jest.fn(async ({ data }: { data: InvoiceRow }) => Object.assign(db.payable, data)),
      },
      invoices: {
        findFirst: jest.fn(async () => ({ ...ORIGINAL, withholding_amount: db.withheld })),
        update: jest.fn(async ({ where, data }: { where: InvoiceRow; data: InvoiceRow }) => {
          if (where.id === 9) db.withheld = Number(data.withholding_amount);
          return { ...(where.id === 9 ? ORIGINAL : NOTE), ...data };
        }),
      },
      withholding_calculations: {
        findMany: jest.fn(async ({ where }: { where: InvoiceRow }) =>
          where.purchase_order_id
            ? late_rows
            : where.organization_id
              ? []
              : db.practiced,
        ),
      },
    };
    const persistWithholdingLines = jest.fn(async (params: InvoiceRow) => {
      if (params.invoice_id !== 9) return;
      db.practiced = (params.lines as Array<Record<string, unknown>>).map((line) => ({
        invoice_id: 9,
        concept_id: line.concept_id,
        withholding_type: line.withholding_type,
        base_amount: line.base,
        withholding_rate: line.rate,
        withholding_amount: line.amount,
        concept: { code: 'C', name: 'Compras', account_code: null },
      }));
    });
    const emit = jest.fn();
    const enqueueRetry = jest.fn().mockResolvedValue(undefined);
    const none = {} as never;
    const service = new InvoiceFlowService(
      {
        invoices: {
          findFirst: jest.fn(async ({ where }: { where: InvoiceRow }) =>
            where.id === 9 ? ORIGINAL : NOTE,
          ),
        },
        withoutScope: () => ({
          accounting_entry_failures,
          $transaction: (run: (client: unknown) => unknown) => run(tx),
        }),
      } as never,
      none, { emit } as never, none, none, none,
      { persistWithholdingLines } as never,
      none, none, none, none, none, undefined, undefined,
      { adjustForSupportNote: jest.fn().mockResolvedValue(late) } as never,
      { get: () => ({ enqueueRetry }) } as never,
    );
    const inside = service as unknown as {
      openSupportSettlement(i: InvoiceRow, b: unknown[]): Promise<number>;
      settleOrQueueSupport(i: InvoiceRow, id: number): Promise<InvoiceRow>;
    };
    const run = <T>(fn: () => Promise<T>) =>
      RequestContextService.run(
        { organization_id: 1, store_id: 2, user_id: 5, is_super_admin: false, is_owner: false },
        fn,
      );
    const accept = () =>
      run(async () =>
        inside.settleOrQueueSupport(NOTE, await inside.openSupportSettlement(NOTE, [REVERSAL])),
      );
    return { db, service, accept, run, emit, enqueueRetry, persistWithholdingLines };
  };

  it('si falla la cuenta por pagar queda en la bandeja, se reintenta y se aplica una sola vez', async () => {
    const { db, service, accept, run, emit, enqueueRetry } = setup();
    db.lock_error = new Error('lock timeout');

    // La nota ya está aceptada: no se devuelve un error.
    await expect(accept()).resolves.toMatchObject({ id: 20 });
    expect(db.failure).toMatchObject({
      handler_key: 'support_document_settlement', source_id: 20, resolved_at: null,
    });
    expect(enqueueRetry).toHaveBeenCalledWith(31);
    expect(emit).not.toHaveBeenCalled();
    expect(Number(db.payable.balance)).toBe(1000);

    db.lock_error = null;
    await run(() => service.completeSupportSettlement(20));
    await run(() => service.completeSupportSettlement(20));
    expect(Number(db.payable.balance)).toBe(800);
    expect(db.failure!.resolved_at).toBeInstanceOf(Date);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith(
      'support_document.accepted',
      expect.objectContaining({ invoice_id: 20, total_amount: 200 }),
    );
  });

  describe('la compra que corrige aún no tiene sus efectos aplicados', () => {
    const pending = () => {
      const env = setup();
      env.db.payable = null as never;
      env.db.original_failure = {
        id: 30,
        resolved_at: null,
        event_payload: {
          batches: [
            {
              role: 'practiced',
              chosen: true,
              year: 2026,
              resolution: {
                lines: [
                  {
                    withholding_type: 'retefuente', concept_id: 3, concept_code: 'C',
                    rate: 0.025, base: 1000, amount: 25, role: 'practiced',
                  },
                ],
                uvt_value_used: 0,
                counterparty_type: null,
              },
            },
          ],
        },
      };
      return env;
    };

    it('primero aplica la compra y después la nota, con su retención', async () => {
      const { db, accept, emit } = pending();
      await accept();
      expect(db.original_failure!.resolved_at).toBeInstanceOf(Date);
      expect(db.failure!.resolved_at).toBeInstanceOf(Date);
      expect(emit.mock.calls.map(([, event]) => [event.invoice_id, event.withholding_amount]))
        .toEqual([[9, 25], [20, 5]]);
      // Compra 1.000 menos 25 retenidos; la nota baja 200 menos 5 devueltos.
      expect(Number(db.payable.balance)).toBe(780);
    });

    it('si la compra sigue fallando, la nota queda pendiente y al reintentar cuadran las dos', async () => {
      const { db, service, accept, run, emit, enqueueRetry } = pending();
      db.lock_error = new Error('lock timeout');
      await expect(accept()).resolves.toMatchObject({ id: 20 });
      expect(db.failure!.resolved_at).toBeNull();
      expect(enqueueRetry).toHaveBeenCalledWith(31);
      expect(emit).not.toHaveBeenCalled();

      db.lock_error = null;
      await run(() => service.completeSupportSettlement(20));
      await run(() => service.completeSupportSettlement(20));
      expect(Number(db.payable.balance)).toBe(780);
      expect(emit).toHaveBeenCalledTimes(2);
    });
  });

  it('sin fallos no queda nada pendiente ni se encola', async () => {
    const { db, accept, emit, enqueueRetry } = setup();
    await accept();
    expect(db.failure!.resolved_at).toBeInstanceOf(Date);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(enqueueRetry).not.toHaveBeenCalled();
  });

  it('devuelve la retención tardía que un pago ya había descontado', async () => {
    const { db, accept, emit, persistWithholdingLines } = setup(
      { purchase_order_id: 100, subtotal_amount: 1000, tax_amount: 0 },
      [
        {
          concept_id: 3,
          withholding_type: 'retefuente',
          base_amount: 1000,
          withholding_rate: 0.025,
          withholding_amount: 25,
          concept: { code: 'COMPRAS', name: 'Compras', account_code: null },
        },
      ],
    );
    await accept();
    expect(persistWithholdingLines).toHaveBeenCalledWith(
      expect.objectContaining({
        invoice_id: 20,
        reversal: true,
        lines: [expect.objectContaining({ concept_id: 3, base: 200, amount: 5 })],
      }),
    );
    expect(emit.mock.calls[0][1]).toMatchObject({ withholding_amount: 5 });
    // Esa retención nunca se restó de esta cuenta: baja el total de la nota.
    expect(Number(db.payable.balance)).toBe(800);
  });
});
