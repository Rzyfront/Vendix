import { RequestContextService } from '../../../../../common/context/request-context.service';
import { AccountingEntryRetryProcessor } from './accounting-entry-retry.processor';
import { REFUND_CASH_MOVEMENT_KEY } from '../../../cash-registers/movements/movements.service';
import { AutoEntryService } from '../auto-entry.service';
import { MANUAL_REFUND_DELIVERY_KEY } from '../manual-refund-delivery.service';

/**
 * Release-853 (paso 6) — el router de `AccountingEntryRetryProcessor.process`
 * debe enviar `REFUND_CASH_MOVEMENT_KEY` a la entrega durable de
 * `MovementsService` (resuelta perezosamente vía `ModuleRef`), NUNCA a
 * `postAutoEntry`: ese payload es un movimiento de caja, no un asiento
 * contable, y postearlo como asiento produciría datos contables basura.
 */
describe('AccountingEntryRetryProcessor.process — ruteo por handler_key', () => {
  const FAILURE_ID = 777;

  const createProcessor = () => {
    const auto_entry_service: Record<string, jest.Mock> = {
      postAutoEntry: jest.fn(),
      reconcilePurchaseVatContributionEntry: jest.fn(),
      voidRetriedCreditSale: jest.fn(),
      creditSaleBook: jest.fn(),
      settleSupportDocumentEntry: jest.fn(),
      carryAfterRetry: jest.fn(),
      retryIntercompanyTransfer: jest.fn(),
      retryCreditSaleLifecycle: jest.fn(),
      retryHoldReason: jest.fn().mockResolvedValue(null),
      postRetriedEntry: jest.fn((payload: object): unknown => auto_entry_service.postAutoEntry(payload)),
      withDocumentDate: jest.fn(async (payload: object) => payload),
      refreshExpenseRefund: jest.fn(async (payload: object) => payload),
      cancelRetriedExpense: jest.fn(),
      retryEntriesWaitingFor: jest.fn(),
      retryEmployeeAdvance: jest.fn(),
      replayArPaymentRegistered: jest.fn(),
    };
    const failure_service = {
      findOne: jest.fn(),
      markResolved: jest.fn(),
      recordAttempt: jest.fn(),
    };
    const manualRefundDelivery = { deliver: jest.fn() };
    const movements = { deliverRefundCashMovement: jest.fn() };
    const moduleRef = { get: jest.fn().mockReturnValue(movements) };

    const processor = new AccountingEntryRetryProcessor(
      auto_entry_service as any,
      failure_service as any,
      manualRefundDelivery as any,
      moduleRef as any,
    );

    return {
      processor,
      auto_entry_service,
      failure_service,
      manualRefundDelivery,
      movements,
      moduleRef,
    };
  };

  it('handler_key REFUND_CASH_MOVEMENT_KEY: resuelve MovementsService via moduleRef y delega, sin tocar postAutoEntry', async () => {
    const {
      processor,
      auto_entry_service,
      failure_service,
      manualRefundDelivery,
      movements,
      moduleRef,
    } = createProcessor();
    failure_service.findOne.mockResolvedValue({
      id: FAILURE_ID,
      handler_key: REFUND_CASH_MOVEMENT_KEY,
      resolved_at: null,
      event_payload: { refund_id: 900 },
    });
    movements.deliverRefundCashMovement.mockResolvedValue(undefined);

    await processor.process({ data: { failure_id: FAILURE_ID } } as any);

    expect(moduleRef.get).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ strict: false }),
    );
    expect(movements.deliverRefundCashMovement).toHaveBeenCalledWith(
      FAILURE_ID,
    );
    // Nunca el camino de asiento contable normal ni el de refund manual.
    expect(auto_entry_service.postAutoEntry).not.toHaveBeenCalled();
    expect(manualRefundDelivery.deliver).not.toHaveBeenCalled();
    // `MovementsService.deliverRefundCashMovement` administra su propio
    // `resolved_at`/`attempt_count` en su outbox; el processor no debe
    // duplicarlo marcando la fila resuelta o registrando otro intento.
    expect(failure_service.markResolved).not.toHaveBeenCalled();
    expect(failure_service.recordAttempt).not.toHaveBeenCalled();
  });

  it('handler_key REFUND_CASH_MOVEMENT_KEY: si la entrega falla, el error se propaga sin registrar intento aparte (BullMQ aplica su propio backoff)', async () => {
    const { processor, failure_service, movements } = createProcessor();
    failure_service.findOne.mockResolvedValue({
      id: FAILURE_ID,
      handler_key: REFUND_CASH_MOVEMENT_KEY,
      resolved_at: null,
      event_payload: { refund_id: 900 },
    });
    const deliveryError = new Error('NO_OPEN_SESSION: ...');
    movements.deliverRefundCashMovement.mockRejectedValue(deliveryError);

    await expect(
      processor.process({ data: { failure_id: FAILURE_ID } } as any),
    ).rejects.toBe(deliveryError);

    expect(failure_service.recordAttempt).not.toHaveBeenCalled();
  });

  it('efectos de un documento soporte: los completa InvoiceFlowService en la tienda del fallo (QUI-1382)', async () => {
    const { processor, auto_entry_service, failure_service, moduleRef } = createProcessor();
    failure_service.findOne.mockResolvedValue({
      id: FAILURE_ID,
      handler_key: 'support_document_settlement',
      organization_id: 3,
      store_id: 10,
      source_id: 20,
      resolved_at: null,
      event_payload: { batches: [], user_id: 7 },
    });
    let store_id: number | undefined;
    const completeSupportSettlement = jest.fn(async () => {
      store_id = RequestContextService.getStoreId();
    });
    moduleRef.get.mockReturnValue({ completeSupportSettlement });

    await processor.process({ data: { failure_id: FAILURE_ID } } as any);
    expect(completeSupportSettlement).toHaveBeenCalledWith(20);
    expect(store_id).toBe(10);
    expect(auto_entry_service.postAutoEntry).not.toHaveBeenCalled();
    // La fila la cierra el propio servicio, en su transacción.
    expect(failure_service.markResolved).not.toHaveBeenCalled();

    const failed = new Error('lock timeout');
    completeSupportSettlement.mockRejectedValueOnce(failed);
    await expect(
      processor.process({ data: { failure_id: FAILURE_ID } } as any),
    ).rejects.toBe(failed);
    expect(failure_service.recordAttempt).toHaveBeenCalledWith(FAILURE_ID, failed);
  });

  it('handler_key normal (asiento contable): va a postAutoEntry y NUNCA a MovementsService', async () => {
    const {
      processor,
      auto_entry_service,
      failure_service,
      movements,
      moduleRef,
    } = createProcessor();
    const payload = {
      source_type: 'order',
      source_id: 42,
      organization_id: 3,
      store_id: 10,
      user_id: 7,
    };
    failure_service.findOne.mockResolvedValue({
      id: FAILURE_ID,
      handler_key: 'some_other_auto_entry_key',
      resolved_at: null,
      event_payload: payload,
    });
    auto_entry_service.postAutoEntry.mockResolvedValue({ id: 501 });

    await processor.process({ data: { failure_id: FAILURE_ID } } as any);

    expect(auto_entry_service.postAutoEntry).toHaveBeenCalledWith(
      expect.objectContaining({ source_type: 'order', source_id: 42 }),
    );
    expect(failure_service.markResolved).toHaveBeenCalledWith(FAILURE_ID);
    expect(moduleRef.get).not.toHaveBeenCalled();
    expect(movements.deliverRefundCashMovement).not.toHaveBeenCalled();
  });

  it('QUI-1361: un aviso de crédito cancelado que falló sin asiento se repite entero, no como asiento', async () => {
    const { processor, auto_entry_service, failure_service } = createProcessor();
    failure_service.findOne.mockResolvedValue({
      id: FAILURE_ID, handler_key: 'credit_sale.lifecycle', resolved_at: null,
      event_payload: { source_type: 'credit_sale.lifecycle', source_id: 70, organization_id: 3, store_id: 10, user_id: 7, lines: [] },
    });
    auto_entry_service.retryCreditSaleLifecycle.mockRejectedValueOnce(new Error('timeout'));
    await expect(processor.process({ data: { failure_id: FAILURE_ID } } as any)).rejects.toThrow('timeout');
    expect(failure_service.recordAttempt).toHaveBeenCalledTimes(1);
    expect(failure_service.markResolved).not.toHaveBeenCalled();

    await processor.process({ data: { failure_id: FAILURE_ID } } as any);
    expect(auto_entry_service.retryCreditSaleLifecycle).toHaveBeenCalledWith({ order_id: 70, organization_id: 3, user_id: 7 });
    expect(failure_service.markResolved).toHaveBeenCalledWith(FAILURE_ID);
    expect(auto_entry_service.postAutoEntry).not.toHaveBeenCalled();
  });

  it('QUI-1399: el paso de un anticipo que falló sin asiento se repite entero y solo se cierra si quedó completo', async () => {
    const { processor, auto_entry_service, failure_service } = createProcessor();
    const event = { advance_id: 3, organization_id: 3, store_id: 10, amount: 300000 };
    failure_service.findOne.mockResolvedValue({
      id: FAILURE_ID, handler_key: 'employee_advance.delivered', resolved_at: null,
      event_payload: {
        source_type: 'employee_advance.delivered', source_id: 3, organization_id: 3, store_id: 10, lines: [],
        employee_advance: { step: 'delivered', event },
      },
    });
    auto_entry_service.retryEmployeeAdvance.mockResolvedValueOnce(false).mockResolvedValue(true);
    await processor.process({ data: { failure_id: FAILURE_ID } } as any);
    expect(failure_service.markResolved).not.toHaveBeenCalled();
    await processor.process({ data: { failure_id: FAILURE_ID } } as any);
    expect(auto_entry_service.retryEmployeeAdvance).toHaveBeenCalledWith('delivered', event);
    expect(failure_service.markResolved).toHaveBeenCalledWith(FAILURE_ID);
    expect(auto_entry_service.postAutoEntry).not.toHaveBeenCalled();
  });

  describe('venta a crédito cuyo asiento había fallado (QUI-1361)', () => {
    const saleFailure = {
      id: FAILURE_ID,
      handler_key: 'credit_sale.created',
      resolved_at: null,
      event_payload: { source_type: 'credit_sale.created', source_id: 70, organization_id: 3, store_id: 10, user_id: 7 },
    };

    it('al entrar la venta, reversa la que ya estaba cancelada antes de cerrar el fallo', async () => {
      const { processor, auto_entry_service, failure_service } = createProcessor();
      failure_service.findOne.mockResolvedValue(saleFailure);
      auto_entry_service.postAutoEntry.mockResolvedValue({ id: 501 });
      await processor.process({ data: { failure_id: FAILURE_ID } } as any);
      expect(auto_entry_service.voidRetriedCreditSale).toHaveBeenCalledWith({ order_id: 70, organization_id: 3, user_id: 7 });
      expect(failure_service.markResolved).toHaveBeenCalledWith(FAILURE_ID);
    });

    it('al entrar los intereses, también los ajusta si la venta ya se canceló (QUI-1398)', async () => {
      const { processor, auto_entry_service, failure_service } = createProcessor();
      failure_service.findOne.mockResolvedValue({
        ...saleFailure,
        event_payload: { ...saleFailure.event_payload, source_type: 'credit_sale.interest' },
      });
      auto_entry_service.postAutoEntry.mockResolvedValue({ id: 502 });
      await processor.process({ data: { failure_id: FAILURE_ID } } as any);
      expect(auto_entry_service.voidRetriedCreditSale).toHaveBeenCalledWith({ order_id: 70, organization_id: 3, user_id: 7 });
    });

    it('QUI-1451: va al libro donde ya está la otra parte de la venta', async () => {
      const { processor, auto_entry_service, failure_service } = createProcessor();
      failure_service.findOne.mockResolvedValue(saleFailure);
      auto_entry_service.creditSaleBook.mockResolvedValue(70);
      auto_entry_service.postAutoEntry.mockResolvedValue({ id: 503 });
      await processor.process({ data: { failure_id: FAILURE_ID } } as any);
      expect(auto_entry_service.postAutoEntry).toHaveBeenCalledWith(
        expect.objectContaining({ accounting_entity_id: 70 }),
      );
    });

    it('sin asiento de venta no reversa nada; si la reversa falla, el reintento sigue abierto', async () => {
      const { processor, auto_entry_service, failure_service } = createProcessor();
      failure_service.findOne.mockResolvedValue(saleFailure);
      auto_entry_service.postAutoEntry.mockResolvedValueOnce(null).mockResolvedValue({ id: 501 });
      await processor.process({ data: { failure_id: FAILURE_ID } } as any);
      expect(auto_entry_service.voidRetriedCreditSale).not.toHaveBeenCalled();
      auto_entry_service.voidRetriedCreditSale.mockRejectedValue(new Error('boom'));
      await expect(processor.process({ data: { failure_id: FAILURE_ID } } as any)).rejects.toThrow('boom');
      expect(failure_service.markResolved).not.toHaveBeenCalled();
    });
  });

  it('QUI-1451: tras el asiento repite el traslado entre libros; si falla, la fila sigue abierta', async () => {
    const { processor, auto_entry_service, failure_service } = createProcessor();
    const event_payload = {
      source_type: 'payment.received',
      source_id: 70,
      organization_id: 3,
      store_id: 10,
      lines: [],
      paid_advance: { payment_id: 70 },
    };
    failure_service.findOne.mockResolvedValue({ id: FAILURE_ID, handler_key: 'payment.received', resolved_at: null, event_payload });
    const entry = { id: 501, accounting_entity_id: 90 };
    const retry = () => processor.process({ data: { failure_id: FAILURE_ID } } as any);

    auto_entry_service.postAutoEntry.mockResolvedValueOnce(null).mockResolvedValue(entry);
    await retry();
    expect(auto_entry_service.carryAfterRetry).not.toHaveBeenCalled();

    auto_entry_service.carryAfterRetry.mockRejectedValueOnce(new Error('boom'));
    await expect(retry()).rejects.toThrow('boom');
    expect(failure_service.markResolved).not.toHaveBeenCalled();

    await retry();
    expect(auto_entry_service.carryAfterRetry).toHaveBeenLastCalledWith(
      expect.objectContaining({ paid_advance: { payment_id: 70 } }),
      entry,
    );
    expect(failure_service.markResolved).toHaveBeenCalledWith(FAILURE_ID);
  });

  describe('abono de Cartera sin asiento (u3-21)', () => {
    const event = { ar_id: 50, ar_payment_id: 900, organization_id: 3, store_id: 10, user_id: 7, amount: 300000 };
    const persist = (failure_service: any, event_payload: unknown) =>
      failure_service.findOne.mockResolvedValue({
        id: FAILURE_ID, handler_key: 'ar_payment', resolved_at: null, event_payload,
      });
    const skipped = { [AutoEntryService.AR_PAYMENT_REPLAY_KEY]: event, skip_cause: 'SKIPPED_ORIGIN_UNPOSTED' };
    const run = (processor: any) => processor.process({ data: { failure_id: FAILURE_ID } } as any);

    it('repite el evento en el contexto de su tienda, sin dejarlo como tenant de respaldo', async () => {
      const { processor, auto_entry_service, failure_service } = createProcessor();
      persist(failure_service, skipped);
      let inside: any;
      auto_entry_service.replayArPaymentRegistered.mockImplementation(async () => {
        inside = RequestContextService.getContext();
        return { id: 501 };
      });
      const before = RequestContextService.getContext();

      await run(processor);

      expect(auto_entry_service.replayArPaymentRegistered).toHaveBeenCalledWith(event);
      expect(inside).toMatchObject({ store_id: 10, organization_id: 3, user_id: 7 });
      expect(inside).not.toBe(before);
      // Fuera del reintento, el contexto es el mismo de antes (`runIsolated`).
      expect(RequestContextService.getContext()).toBe(before);
      expect(auto_entry_service.postAutoEntry).not.toHaveBeenCalled();
      expect(failure_service.markResolved).toHaveBeenCalledWith(FAILURE_ID);
    });

    it('sin asiento, la fila sigue abierta', async () => {
      const { processor, auto_entry_service, failure_service } = createProcessor();
      persist(failure_service, skipped);
      auto_entry_service.replayArPaymentRegistered.mockResolvedValue(null);

      await run(processor);

      expect(failure_service.markResolved).not.toHaveBeenCalled();
      expect(failure_service.recordAttempt).not.toHaveBeenCalled();
      expect(auto_entry_service.postAutoEntry).not.toHaveBeenCalled();
    });

    it('si falla, registra el intento y relanza para el backoff de la cola', async () => {
      const { processor, auto_entry_service, failure_service } = createProcessor();
      persist(failure_service, skipped);
      const error = new Error('FISCAL_PERIOD_CLOSED');
      auto_entry_service.replayArPaymentRegistered.mockRejectedValue(error);

      await expect(run(processor)).rejects.toBe(error);

      expect(failure_service.recordAttempt).toHaveBeenCalledWith(FAILURE_ID, error);
      expect(failure_service.markResolved).not.toHaveBeenCalled();
    });

    it('la falla con el asiento ya armado (periodo cerrado) sigue por postAutoEntry', async () => {
      const { processor, auto_entry_service, failure_service } = createProcessor();
      persist(failure_service, { source_type: 'ar_payment', source_id: 900, organization_id: 3, store_id: 10, lines: [] });
      auto_entry_service.postAutoEntry.mockResolvedValue({ id: 501 });

      await run(processor);

      expect(auto_entry_service.replayArPaymentRegistered).not.toHaveBeenCalled();
      expect(auto_entry_service.postAutoEntry).toHaveBeenCalledWith(
        expect.objectContaining({ source_type: 'ar_payment', source_id: 900 }),
      );
      expect(failure_service.markResolved).toHaveBeenCalledWith(FAILURE_ID);
    });
  });

  it('QUI-1377: al entrar el asiento de un documento soporte revisa si ya estaba anulado', async () => {
    const { processor, auto_entry_service, failure_service } = createProcessor();
    const event_payload = {
      source_type: 'vendor_support_document.approved',
      source_id: 7,
      organization_id: 1,
      expense_kind: 'vendor_support_document',
    };
    failure_service.findOne.mockResolvedValue({ id: FAILURE_ID, resolved_at: null, event_payload });
    auto_entry_service.postAutoEntry.mockResolvedValue({ id: 501 });
    await processor.process({ data: { failure_id: FAILURE_ID } } as any);
    expect(auto_entry_service.settleSupportDocumentEntry).toHaveBeenCalledWith(
      expect.objectContaining(event_payload),
    );
    expect(failure_service.markResolved).toHaveBeenCalledWith(FAILURE_ID);
  });

  it.each([
    [{ id: 501 }, 1],
    [null, 0],
  ])('QUI-1400: un traslado entre tiendas se vuelve a armar (asiento %j)', async (entry, resolved) => {
    const { processor, auto_entry_service, failure_service } = createProcessor();
    const event_payload = {
      source_type: 'intercompany_transfer.received',
      source_id: 7,
      organization_id: 1,
      store_id: 4,
      lines: [],
    };
    failure_service.findOne.mockResolvedValue({ id: FAILURE_ID, resolved_at: null, event_payload });
    auto_entry_service.retryIntercompanyTransfer.mockResolvedValue(entry);
    await processor.process({ data: { failure_id: FAILURE_ID } } as any);
    expect(auto_entry_service.retryIntercompanyTransfer).toHaveBeenCalledWith(
      expect.objectContaining(event_payload),
    );
    expect(auto_entry_service.postAutoEntry).not.toHaveBeenCalled();
    expect(failure_service.markResolved).toHaveBeenCalledTimes(resolved);
  });

  describe('purchase_vat_contribution retry reconciliation', () => {
    const payload = {
      source_type: 'purchase_vat_contribution',
      source_id: 42,
      organization_id: 3,
      accounting_entity_id: 4,
      store_id: 10,
      user_id: 7,
    };
    const linkedEntry = {
      id: 501,
      status: 'posted',
      source_type: 'purchase_vat_contribution',
      source_id: payload.source_id,
      organization_id: payload.organization_id,
      accounting_entity_id: payload.accounting_entity_id,
      store_id: payload.store_id,
    };

    const persistFailure = (failure_service: any) =>
      failure_service.findOne.mockResolvedValue({
        id: FAILURE_ID,
        handler_key: 'purchase_vat_contribution',
        resolved_at: null,
        event_payload: payload,
      });

    it('links an already-posted entry before any post retry and resolves the failure', async () => {
      const { processor, auto_entry_service, failure_service } = createProcessor();
      persistFailure(failure_service);
      auto_entry_service.reconcilePurchaseVatContributionEntry.mockResolvedValue(
        linkedEntry,
      );

      await processor.process({ data: { failure_id: FAILURE_ID } } as any);

      expect(
        auto_entry_service.reconcilePurchaseVatContributionEntry,
      ).toHaveBeenCalledWith({
        contribution_id: payload.source_id,
        organization_id: payload.organization_id,
        accounting_entity_id: payload.accounting_entity_id,
        store_id: payload.store_id,
      });
      expect(auto_entry_service.postAutoEntry).not.toHaveBeenCalled();
      expect(failure_service.markResolved).toHaveBeenCalledWith(FAILURE_ID);
      expect(failure_service.recordAttempt).not.toHaveBeenCalled();
    });

    it('posts only after no existing entry is found, then resolves only after the new entry is linked', async () => {
      const { processor, auto_entry_service, failure_service } = createProcessor();
      persistFailure(failure_service);
      auto_entry_service.reconcilePurchaseVatContributionEntry
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(linkedEntry);
      auto_entry_service.postAutoEntry.mockResolvedValue({ id: linkedEntry.id });

      await processor.process({ data: { failure_id: FAILURE_ID } } as any);

      expect(
        auto_entry_service.reconcilePurchaseVatContributionEntry,
      ).toHaveBeenNthCalledWith(1, {
        contribution_id: payload.source_id,
        organization_id: payload.organization_id,
        accounting_entity_id: payload.accounting_entity_id,
        store_id: payload.store_id,
      });
      expect(auto_entry_service.postAutoEntry).toHaveBeenCalledWith(
        expect.objectContaining(payload),
      );
      expect(
        auto_entry_service.reconcilePurchaseVatContributionEntry,
      ).toHaveBeenNthCalledWith(2, {
        contribution_id: payload.source_id,
        organization_id: payload.organization_id,
        accounting_entity_id: payload.accounting_entity_id,
        store_id: payload.store_id,
      }, linkedEntry.id);
      expect(failure_service.markResolved).toHaveBeenCalledWith(FAILURE_ID);
    });

    it('leaves the failure unresolved when postAutoEntry produces no entry', async () => {
      const { processor, auto_entry_service, failure_service } = createProcessor();
      persistFailure(failure_service);
      auto_entry_service.reconcilePurchaseVatContributionEntry.mockResolvedValue(
        null,
      );
      auto_entry_service.postAutoEntry.mockResolvedValue(null);

      await processor.process({ data: { failure_id: FAILURE_ID } } as any);

      expect(auto_entry_service.postAutoEntry).toHaveBeenCalledTimes(1);
      expect(
        auto_entry_service.reconcilePurchaseVatContributionEntry,
      ).toHaveBeenCalledTimes(1);
      expect(failure_service.markResolved).not.toHaveBeenCalled();
      expect(failure_service.recordAttempt).not.toHaveBeenCalled();
    });

    it.each([
      ['source_id', { source_id: 0 }],
      ['organization_id', { organization_id: Number.MAX_SAFE_INTEGER + 1 }],
      ['accounting_entity_id', { accounting_entity_id: undefined }],
      ['store_id', { store_id: -1 }],
    ])('rejects malformed scoped %s before posting or resolving', async (_field, override) => {
      const { processor, auto_entry_service, failure_service } = createProcessor();
      failure_service.findOne.mockResolvedValue({
        id: FAILURE_ID,
        handler_key: 'purchase_vat_contribution',
        resolved_at: null,
        event_payload: { ...payload, ...override },
      });

      await expect(
        processor.process({ data: { failure_id: FAILURE_ID } } as any),
      ).rejects.toThrow(/Invalid .* on purchase VAT contribution retry payload/);

      expect(auto_entry_service.postAutoEntry).not.toHaveBeenCalled();
      expect(
        auto_entry_service.reconcilePurchaseVatContributionEntry,
      ).not.toHaveBeenCalled();
      expect(failure_service.markResolved).not.toHaveBeenCalled();
      expect(failure_service.recordAttempt).toHaveBeenCalledWith(
        FAILURE_ID,
        expect.any(Error),
      );
    });

    it('records and throws a failed post-link reconciliation without resolving', async () => {
      const { processor, auto_entry_service, failure_service } = createProcessor();
      persistFailure(failure_service);
      const linkError = new Error('contribution already linked elsewhere');
      auto_entry_service.reconcilePurchaseVatContributionEntry
        .mockResolvedValueOnce(null)
        .mockRejectedValueOnce(linkError);
      auto_entry_service.postAutoEntry.mockResolvedValue({ id: linkedEntry.id });

      await expect(
        processor.process({ data: { failure_id: FAILURE_ID } } as any),
      ).rejects.toBe(linkError);

      expect(failure_service.markResolved).not.toHaveBeenCalled();
      expect(failure_service.recordAttempt).toHaveBeenCalledWith(
        FAILURE_ID,
        linkError,
      );
    });
  });

  it('handler_key MANUAL_REFUND_DELIVERY_KEY: va a ManualRefundDeliveryService y NUNCA a MovementsService', async () => {
    const { processor, manualRefundDelivery, movements, moduleRef, failure_service } =
      createProcessor();
    failure_service.findOne.mockResolvedValue({
      id: FAILURE_ID,
      handler_key: MANUAL_REFUND_DELIVERY_KEY,
      resolved_at: null,
      event_payload: { refund_id: 900 },
    });
    manualRefundDelivery.deliver.mockResolvedValue(undefined);

    await processor.process({ data: { failure_id: FAILURE_ID } } as any);

    expect(manualRefundDelivery.deliver).toHaveBeenCalledWith(FAILURE_ID);
    expect(moduleRef.get).not.toHaveBeenCalled();
    expect(movements.deliverRefundCashMovement).not.toHaveBeenCalled();
  });
});
