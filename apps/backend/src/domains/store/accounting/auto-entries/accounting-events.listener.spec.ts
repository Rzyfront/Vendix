import { AccountingEventsListener } from './accounting-events.listener';

describe('AccountingEventsListener invoice.accepted routing', () => {
  const baseEvent = {
    invoice_id: 55,
    invoice_number: 'FE100',
    organization_id: 1,
    store_id: 2,
    accounting_entity_id: 77,
    subtotal_amount: 1000,
    tax_amount: 190,
    tax_breakdown: [{ tax_type: 'iva' as const, tax_amount: 190 }],
    withholding_breakdown: [],
    total_amount: 1190,
    user_id: 9,
  };

  const createListener = (overrides: any = {}) => {
    const auto_entry_service = {
      onInvoiceValidated: jest.fn().mockResolvedValue({ id: 1 }),
      onCreditNoteAccepted: jest.fn().mockResolvedValue({ id: 2 }),
      // resolveOrgId reaches into auto_entry_service['prisma'].
      prisma: {
        stores: {
          findUnique: jest.fn().mockResolvedValue({ organization_id: 1 }),
        },
      },
      ...overrides.auto_entry_service,
    };
    const account_mapping_service = {
      resolveForPosting: jest.fn(),
      ...overrides.account_mapping_service,
    };
    const fiscal_gate = {
      isSubflowEnabled: jest.fn().mockResolvedValue(true),
      ...overrides.fiscal_gate,
    };
    const platform_org_service = {
      getPlatformContext: jest
        .fn()
        .mockResolvedValue({ organization_id: 999, accounting_entity_id: 1 }),
      ...overrides.platform_org_service,
    };
    const entry_failure_service = {
      recordSkip: jest.fn().mockResolvedValue(undefined),
      recordFailure: jest.fn().mockResolvedValue(undefined),
      ...overrides.entry_failure_service,
    };

    return {
      listener: new AccountingEventsListener(
        auto_entry_service as any,
        account_mapping_service as any,
        fiscal_gate as any,
        platform_org_service as any,
        entry_failure_service as any,
      ),
      auto_entry_service,
      fiscal_gate,
      entry_failure_service,
    };
  };

  it('platform invoice forwards the transmission flag to the sale entry', async () => {
    const { listener, auto_entry_service } = createListener();

    await listener.handleInvoiceAccepted({
      ...baseEvent,
      store_id: undefined,
      platform_transmission: true,
      revenue_mapping_key: 'saas_revenue.revenue',
    });

    expect(auto_entry_service.onInvoiceValidated).toHaveBeenCalledWith(
      expect.objectContaining({
        invoice_id: 55,
        platform_transmission: true,
        revenue_mapping_key: 'saas_revenue.revenue',
      }),
    );
  });

  it('platform invoice never crosses a lodging folio advance (id is not an invoices id)', async () => {
    const { listener } = createListener();
    const cross = jest
      .spyOn(listener as any, 'handleLodgingFolioInvoiced')
      .mockResolvedValue(undefined);

    await listener.handleInvoiceAccepted({
      ...baseEvent,
      store_id: undefined,
      platform_transmission: true,
    });
    expect(cross).not.toHaveBeenCalled();

    await listener.handleInvoiceAccepted(baseEvent);
    expect(cross).toHaveBeenCalledTimes(1);
  });

  it('platform credit note forwards the transmission flag to the reversal', async () => {
    const { listener, auto_entry_service } = createListener();

    await listener.handleInvoiceAccepted({
      ...baseEvent,
      store_id: undefined,
      invoice_type: 'credit_note',
      platform_transmission: true,
    });

    expect(auto_entry_service.onCreditNoteAccepted).toHaveBeenCalledWith(
      expect.objectContaining({ invoice_id: 55, platform_transmission: true }),
    );
  });

  it('skip_auto_entry posts nothing (document booked elsewhere)', async () => {
    const { listener, auto_entry_service, entry_failure_service } = createListener();

    await listener.handleInvoiceAccepted({
      ...baseEvent,
      platform_transmission: true,
      skip_auto_entry: 'subscription_invoice_booked_on_payment',
    });

    expect(auto_entry_service.onInvoiceValidated).not.toHaveBeenCalled();
    expect(auto_entry_service.onCreditNoteAccepted).not.toHaveBeenCalled();
    expect(entry_failure_service.recordFailure).not.toHaveBeenCalled();
  });

  it('routes credit_note to onCreditNoteAccepted (reversal), never the sale entry', async () => {
    const { listener, auto_entry_service } = createListener();

    await listener.handleInvoiceAccepted({
      ...baseEvent,
      invoice_type: 'credit_note',
    });

    expect(auto_entry_service.onCreditNoteAccepted).toHaveBeenCalledWith(
      expect.objectContaining({
        invoice_id: 55,
        organization_id: 1,
        store_id: 2,
        accounting_entity_id: 77,
        subtotal: 1000,
        tax_amount: 190,
        tax_breakdown: baseEvent.tax_breakdown,
        total: 1190,
        user_id: 9,
      }),
    );
    expect(auto_entry_service.onInvoiceValidated).not.toHaveBeenCalled();
  });

  it('routes debit_note to onInvoiceValidated (a debit note increases the receivable)', async () => {
    const { listener, auto_entry_service } = createListener();

    await listener.handleInvoiceAccepted({
      ...baseEvent,
      invoice_type: 'debit_note',
    });

    expect(auto_entry_service.onInvoiceValidated).toHaveBeenCalledWith(
      expect.objectContaining({ invoice_id: 55, subtotal: 1000, total: 1190 }),
    );
    expect(auto_entry_service.onCreditNoteAccepted).not.toHaveBeenCalled();
  });

  it('routes regular sales invoices to onInvoiceValidated (current behavior)', async () => {
    const { listener, auto_entry_service } = createListener();

    await listener.handleInvoiceAccepted({
      ...baseEvent,
      invoice_type: 'sales_invoice',
    });

    expect(auto_entry_service.onInvoiceValidated).toHaveBeenCalledTimes(1);
    expect(auto_entry_service.onCreditNoteAccepted).not.toHaveBeenCalled();
  });

  it('applies the invoicing flow gate to credit notes too', async () => {
    const { listener, auto_entry_service } = createListener({
      fiscal_gate: { isSubflowEnabled: jest.fn().mockResolvedValue(false) },
    });

    await listener.handleInvoiceAccepted({
      ...baseEvent,
      invoice_type: 'credit_note',
    });

    expect(auto_entry_service.onCreditNoteAccepted).not.toHaveBeenCalled();
    expect(auto_entry_service.onInvoiceValidated).not.toHaveBeenCalled();
  });
});

describe('AccountingEventsListener purchase.vat_recognized contract', () => {
  const baseContributionEvent = {
    contribution_id: 901,
    purchase_order_id: 41,
    reception_id: 501,
    organization_id: 7,
    store_id: 3,
    accounting_entity_id: 19,
    iva_amount: 190,
    user_id: 12,
  };

  const build = (overrides: any = {}) => {
    const auto_entry_service = {
      onPurchaseVatRecognized: jest.fn().mockResolvedValue({ id: 1 }),
      onPurchaseVatContributionRecognized: jest
        .fn()
        .mockResolvedValue({ id: 2 }),
      prisma: {
        stores: {
          findUnique: jest.fn().mockResolvedValue({ organization_id: 7 }),
        },
      },
      ...overrides.auto_entry_service,
    };
    const fiscal_gate = {
      isSubflowEnabled: jest.fn().mockResolvedValue(true),
      ...overrides.fiscal_gate,
    };
    const listener = new AccountingEventsListener(
      auto_entry_service as any,
      { resolveForPosting: jest.fn() } as any,
      fiscal_gate as any,
      { getPlatformContext: jest.fn() } as any,
      { recordSkip: jest.fn().mockResolvedValue(undefined) } as any,
    );
    return { listener, auto_entry_service, fiscal_gate };
  };

  it('routes a contribution-only event without invoice_id by contribution ID', async () => {
    const { listener, auto_entry_service } = build();
    const log = jest
      .spyOn((listener as any).logger, 'log')
      .mockImplementation(() => undefined);

    await listener.handlePurchaseVatRecognized(baseContributionEvent);

    expect(
      auto_entry_service.onPurchaseVatContributionRecognized,
    ).toHaveBeenCalledWith({
      contribution_id: 901,
      organization_id: 7,
      accounting_entity_id: 19,
      store_id: 3,
      user_id: 12,
    });
    expect(auto_entry_service.onPurchaseVatRecognized).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining('purchase VAT contribution #901'),
    );
    log.mockRestore();
  });

  it('does not fall back to invoice posting when contribution_id is malformed', async () => {
    const { listener, auto_entry_service, fiscal_gate } = build();
    const error = jest
      .spyOn((listener as any).logger, 'error')
      .mockImplementation(() => undefined);

    await listener.handlePurchaseVatRecognized({
      ...baseContributionEvent,
      contribution_id: undefined,
      invoice_id: 88,
    } as any);

    expect(
      auto_entry_service.onPurchaseVatContributionRecognized,
    ).not.toHaveBeenCalled();
    expect(auto_entry_service.onPurchaseVatRecognized).not.toHaveBeenCalled();
    expect(fiscal_gate.isSubflowEnabled).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('contribution #undefined'),
      expect.anything(),
    );
    error.mockRestore();
  });

  it('keeps the valid legacy invoice_id route intact', async () => {
    const { listener, auto_entry_service } = build();
    const log = jest
      .spyOn((listener as any).logger, 'log')
      .mockImplementation(() => undefined);
    const { contribution_id: _contributionId, ...legacyEvent } = {
      ...baseContributionEvent,
      invoice_id: 88,
    };
    void _contributionId;

    await listener.handlePurchaseVatRecognized(legacyEvent);

    expect(auto_entry_service.onPurchaseVatRecognized).toHaveBeenCalledWith(
      expect.objectContaining({ invoice_id: 88, organization_id: 7 }),
    );
    expect(
      auto_entry_service.onPurchaseVatContributionRecognized,
    ).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining('purchase.vat_recognized invoice #88'),
    );
    log.mockRestore();
  });

  it('rejects an invalid legacy invoice_id before posting', async () => {
    const { listener, auto_entry_service, fiscal_gate } = build();

    await listener.handlePurchaseVatRecognized({
      purchase_order_id: 41,
      reception_id: 501,
      organization_id: 7,
      store_id: 3,
      accounting_entity_id: 19,
      iva_amount: 190,
      invoice_id: 0,
    } as any);

    expect(auto_entry_service.onPurchaseVatRecognized).not.toHaveBeenCalled();
    expect(fiscal_gate.isSubflowEnabled).not.toHaveBeenCalled();
  });

  it.each([
    ['organization_id', { organization_id: undefined }],
    ['accounting_entity_id', { accounting_entity_id: undefined }],
    ['store_id', { store_id: undefined }],
  ])('requires valid contribution scope (%s)', async (_field, override) => {
    const { listener, auto_entry_service, fiscal_gate } = build();

    await listener.handlePurchaseVatRecognized({
      ...baseContributionEvent,
      ...override,
    } as any);

    expect(
      auto_entry_service.onPurchaseVatContributionRecognized,
    ).not.toHaveBeenCalled();
    expect(auto_entry_service.onPurchaseVatRecognized).not.toHaveBeenCalled();
    expect(fiscal_gate.isSubflowEnabled).not.toHaveBeenCalled();
  });

  it('logs contribution posting failures against the contribution ID', async () => {
    const { listener } = build({
      auto_entry_service: {
        onPurchaseVatContributionRecognized: jest
          .fn()
          .mockRejectedValue(new Error('posting failed')),
      },
    });
    const error = jest
      .spyOn((listener as any).logger, 'error')
      .mockImplementation(() => undefined);

    await listener.handlePurchaseVatRecognized(baseContributionEvent);

    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('contribution #901'),
      expect.anything(),
    );
    error.mockRestore();
  });
});

/**
 * CP-PURCHASE-TRANSPARENCY C.9 — los cuatro caminos de asiento omitido.
 *
 * Lo que estos casos fijan no es «se creó el asiento», es lo contrario: cuando
 * NO se crea, tiene que quedar fila con la causa. Medido contra la base de
 * desarrollo antes del arreglo: 21 de 79 recepciones sin asiento y CERO filas
 * en `accounting_entry_failures`, mientras el log decía «Auto-entry created».
 */
describe('AccountingEventsListener — omisión de asiento instrumentada (C.9)', () => {
  const receptionEvent = {
    purchase_order_id: 500,
    reception_id: 900,
    organization_id: 6,
    store_id: 10,
    accounting_entity_id: 25,
    total_amount: 1000,
    user_id: 9,
  };

  const build = (overrides: any = {}) => {
    const auto_entry_service = {
      onPurchaseOrderReceived: jest.fn().mockResolvedValue({ id: 1 }),
      prisma: {
        stores: {
          findUnique: jest.fn().mockResolvedValue({ organization_id: 6 }),
        },
      },
      ...overrides.auto_entry_service,
    };
    const fiscal_gate = {
      isSubflowEnabled: jest.fn().mockResolvedValue(true),
      ...overrides.fiscal_gate,
    };
    const entry_failure_service = {
      recordSkip: jest.fn().mockResolvedValue(undefined),
      ...overrides.entry_failure_service,
    };
    const listener = new AccountingEventsListener(
      auto_entry_service as any,
      { resolveForPosting: jest.fn() } as any,
      fiscal_gate as any,
      { getPlatformContext: jest.fn() } as any,
      entry_failure_service as any,
    );
    return { listener, auto_entry_service, fiscal_gate, entry_failure_service };
  };

  it('deja fila SKIPPED_FLOW_DISABLED cuando el subflujo de compras está apagado', async () => {
    const { listener, auto_entry_service, entry_failure_service } = build({
      fiscal_gate: { isSubflowEnabled: jest.fn().mockResolvedValue(false) },
    });

    await listener.handlePurchaseOrderReceived(receptionEvent);

    expect(auto_entry_service.onPurchaseOrderReceived).not.toHaveBeenCalled();
    expect(entry_failure_service.recordSkip).toHaveBeenCalledWith(
      expect.objectContaining({
        cause: 'SKIPPED_FLOW_DISABLED',
        organization_id: 6,
        store_id: 10,
        source_type: 'purchase_order.received',
        source_id: 900,
      }),
    );
  });

  it('pasa la organización del evento al gate: la bodega de organización (store_id ausente) ya no resuelve org_id=0', async () => {
    const { listener, fiscal_gate, auto_entry_service } = build();

    await listener.handlePurchaseOrderReceived({
      ...receptionEvent,
      store_id: undefined,
    });

    // Antes: sin el tercer argumento, `org_id` caía a 0, el gate devolvía
    // false y el manejador salía con un `return` desnudo. Dos de las 21
    // recepciones medidas sin asiento eran exactamente este caso.
    expect(fiscal_gate.isSubflowEnabled).toHaveBeenCalledWith(
      6,
      null,
      'purchases',
    );
    expect(auto_entry_service.onPurchaseOrderReceived).toHaveBeenCalledTimes(1);
  });

  it('no afirma «Auto-entry created» cuando postAutoEntry devolvió null', async () => {
    const { listener, auto_entry_service } = build({
      auto_entry_service: {
        onPurchaseOrderReceived: jest.fn().mockResolvedValue(null),
      },
    });
    const log = jest
      .spyOn((listener as any).logger, 'log')
      .mockImplementation(() => undefined);

    await listener.handlePurchaseOrderReceived(receptionEvent);

    expect(auto_entry_service.onPurchaseOrderReceived).toHaveBeenCalledTimes(1);
    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it('sí afirma «Auto-entry created» cuando hubo asiento', async () => {
    const { listener } = build();
    const log = jest
      .spyOn((listener as any).logger, 'log')
      .mockImplementation(() => undefined);

    await listener.handlePurchaseOrderReceived(receptionEvent);

    expect(log).toHaveBeenCalledTimes(1);
    log.mockRestore();
  });

  it('propaga el flete asumido al servicio de asientos (C.6)', async () => {
    const { listener, auto_entry_service } = build();

    await listener.handlePurchaseOrderReceived({
      ...receptionEvent,
      shipping_expense_amount: 50000,
    });

    expect(auto_entry_service.onPurchaseOrderReceived).toHaveBeenCalledWith(
      expect.objectContaining({ shipping_expense_amount: 50000 }),
    );
  });
});

describe('AccountingEventsListener refund.completed', () => {
  it('reenvía subtotal y envío para separar la reversa del ingreso por fletes', async () => {
    const auto_entry_service = {
      onRefundCompleted: jest.fn().mockResolvedValue({ id: 3 }),
      prisma: {
        stores: {
          findUnique: jest.fn().mockResolvedValue({ organization_id: 1 }),
        },
      },
    };
    const listener = new AccountingEventsListener(
      auto_entry_service as any,
      { resolveForPosting: jest.fn() } as any,
      { isSubflowEnabled: jest.fn().mockResolvedValue(true) } as any,
      { getPlatformContext: jest.fn() } as any,
      { recordSkip: jest.fn(), recordFailure: jest.fn() } as any,
    );

    await listener.handleRefundCompleted({
      refund_id: 31,
      organization_id: 1,
      store_id: 2,
      amount: 7140,
      tax_amount: 1140,
      subtotal: 5000,
      shipping: 1190,
      refund_method: 'cash',
      effective_channel: 'bank_transfer',
      order_id: 70,
      tip_amount: 500,
    });

    expect(auto_entry_service.onRefundCompleted).toHaveBeenCalledWith(
      expect.objectContaining({
        refund_id: 31,
        amount: 7140,
        tax_amount: 1140,
        subtotal: 5000,
        shipping: 1190,
        effective_channel: 'bank_transfer',
        order_id: 70,
        tip_amount: 500,
      }),
    );

    // QUI-1311 — dinero que nunca se asentó al entrar: su devolución tampoco.
    auto_entry_service.onRefundCompleted.mockClear();
    await listener.handleRefundCompleted({
      refund_id: 32, organization_id: 1, store_id: 2, amount: 0, accounting_delivery: 'not_booked',
    });
    expect(auto_entry_service.onRefundCompleted).not.toHaveBeenCalled();
  });
});

describe('AccountingEventsListener payment.voided', () => {
  const voidedEvent = {
    store_id: 2,
    organization_id: 1,
    order_id: 70,
    payment_id: 321,
    amount: 100,
    payment_method: 'cash',
    user_id: 9,
    reason: 'payment_cancelled' as const,
  };

  const build = (overrides: any = {}) => {
    const auto_entry_service = {
      onPaymentVoided: jest.fn().mockResolvedValue({ id: 999 }),
      prisma: {
        stores: {
          findUnique: jest.fn().mockResolvedValue({ organization_id: 1 }),
        },
      },
      ...overrides.auto_entry_service,
    };
    const fiscal_gate = {
      isSubflowEnabled: jest.fn().mockResolvedValue(true),
      ...overrides.fiscal_gate,
    };
    const entry_failure_service = {
      recordSkip: jest.fn().mockResolvedValue(undefined),
      recordFailure: jest.fn().mockResolvedValue(undefined),
      ...overrides.entry_failure_service,
    };
    const listener = new AccountingEventsListener(
      auto_entry_service as any,
      { resolveForPosting: jest.fn() } as any,
      fiscal_gate as any,
      { getPlatformContext: jest.fn() } as any,
      entry_failure_service as any,
    );
    return { listener, auto_entry_service, fiscal_gate, entry_failure_service };
  };

  it('llama a onPaymentVoided con los ids exactos del pago/orden anulados', async () => {
    const { listener, auto_entry_service, fiscal_gate } = build();

    await listener.handlePaymentVoided(voidedEvent);

    expect(fiscal_gate.isSubflowEnabled).toHaveBeenCalledWith(1, 2, 'payments');
    expect(auto_entry_service.onPaymentVoided).toHaveBeenCalledWith({
      payment_id: 321,
      organization_id: 1,
      store_id: 2,
      order_id: 70,
      user_id: 9,
    });
  });

  it('con pagos apagado pero abonos activo, el abono anulado sí se reversa', async () => {
    const { listener, auto_entry_service } = build({
      fiscal_gate: { isSubflowEnabled: jest.fn(async (_o: number, _s: number, flow: string) => flow === 'installments') },
    });
    await listener.handlePaymentVoided(voidedEvent);
    expect(auto_entry_service.onPaymentVoided).toHaveBeenCalledTimes(1);
  });

  it('el sobrante de un pago en línea se asienta por lo no aplicado, no por el total', async () => {
    const onInstallmentPaymentUnapplied = jest.fn().mockResolvedValue({ id: 1 });
    const { listener } = build({ auto_entry_service: { onInstallmentPaymentUnapplied } });
    const event = {
      store_id: 2, organization_id: 1, order_id: 70, order_number: 'ORD-70', payment_id: 321,
      amount: 30000, unapplied_amount: 20000, store_payment_method_id: 3, customer_id: 9,
    };
    await listener.handleCreditOnlinePaymentUnapplied(event);
    expect(onInstallmentPaymentUnapplied).toHaveBeenCalledTimes(1);
    expect(onInstallmentPaymentUnapplied).toHaveBeenCalledWith(
      expect.objectContaining({ payment_id: 321, amount: 20000, customer: { id: 9, type: 'customer' } }),
    );
  });

  it('no reversa nada si el subflujo de pagos está apagado para la organización', async () => {
    const { listener, auto_entry_service, fiscal_gate } = build({
      fiscal_gate: { isSubflowEnabled: jest.fn().mockResolvedValue(false) },
    });

    await listener.handlePaymentVoided(voidedEvent);

    expect(fiscal_gate.isSubflowEnabled).toHaveBeenCalledWith(1, 2, 'payments');
    expect(auto_entry_service.onPaymentVoided).not.toHaveBeenCalled();
  });

  it('nunca propaga un error interno de la reversa hacia el emisor del evento', async () => {
    const { listener, auto_entry_service } = build({
      auto_entry_service: {
        onPaymentVoided: jest
          .fn()
          .mockRejectedValue(new Error('Ledger unavailable')),
      },
    });
    const error = jest
      .spyOn((listener as any).logger, 'error')
      .mockImplementation(() => undefined);

    await expect(listener.handlePaymentVoided(voidedEvent)).resolves.toBeUndefined();

    expect(auto_entry_service.onPaymentVoided).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('#321'),
      expect.anything(),
    );
    error.mockRestore();
  });
});

/**
 * Review ola 3 — hotel folio: the 2805 advance is booked by the `payments`
 * flow, so both its cross on invoice acceptance and the sale recognized at a
 * check-out without e-invoicing depend on that same flow (findings 1 and 15).
 */
describe('AccountingEventsListener — hotel folio (lodging)', () => {
  const createListener = (flows: Record<string, boolean>) => {
    const auto_entry_service = {
      onInvoiceValidated: jest.fn().mockResolvedValue({ id: 1 }),
      onLodgingFolioInvoiced: jest.fn().mockResolvedValue({ id: 3 }),
      onLodgingFolioSale: jest.fn().mockResolvedValue({ sale: { id: 4 }, cross: null }),
      prisma: { stores: { findUnique: jest.fn().mockResolvedValue({ organization_id: 1 }) } },
    };
    const fiscal_gate = {
      isSubflowEnabled: jest.fn(async (_org: number, _store: number, flow: string) => flows[flow] ?? true),
    };
    const listener = new AccountingEventsListener(
      auto_entry_service as any,
      { resolveForPosting: jest.fn() } as any,
      fiscal_gate as any,
      { getPlatformContext: jest.fn() } as any,
      { recordSkip: jest.fn(), recordFailure: jest.fn() } as any,
    );
    return { listener, auto_entry_service };
  };

  const invoiceEvent = {
    invoice_id: 55,
    invoice_number: 'FE100',
    invoice_type: 'sales_invoice',
    organization_id: 1,
    store_id: 2,
    subtotal_amount: 500000,
    tax_amount: 95000,
    tax_breakdown: [],
    withholding_breakdown: [],
    total_amount: 595000,
  };
  const saleEvent = {
    order_id: 500,
    organization_id: 1,
    store_id: 2,
    order_number: 'F-H-0001',
    subtotal_amount: 500000,
    tax_amount: 95000,
    total_amount: 595000,
    customer: { id: 9 },
  };

  it('with `payments` off it does not cross 2805 on the invoice (the advance was never booked)', async () => {
    const { listener, auto_entry_service } = createListener({ payments: false });

    await listener.handleInvoiceAccepted(invoiceEvent as any);

    expect(auto_entry_service.onInvoiceValidated).toHaveBeenCalled();
    expect(auto_entry_service.onLodgingFolioInvoiced).not.toHaveBeenCalled();
  });

  it('with `payments` on the invoice crosses the folio advance', async () => {
    const { listener, auto_entry_service } = createListener({});

    await listener.handleInvoiceAccepted(invoiceEvent as any);

    expect(auto_entry_service.onLodgingFolioInvoiced).toHaveBeenCalledWith(
      expect.objectContaining({ invoice_id: 55, organization_id: 1 }),
    );
  });

  it('check-out without e-invoicing books the folio sale under the `payments` flow', async () => {
    const { listener, auto_entry_service } = createListener({});

    await listener.handleLodgingFolioSaleRecognized(saleEvent);

    expect(auto_entry_service.onLodgingFolioSale).toHaveBeenCalledWith(
      expect.objectContaining({ order_id: 500, total_amount: 595000, tax_amount: 95000, customer: { id: 9 } }),
    );
  });

  it('with `payments` off the folio sale is not booked, and a failure never throws', async () => {
    const off = createListener({ payments: false });
    await off.listener.handleLodgingFolioSaleRecognized(saleEvent);
    expect(off.auto_entry_service.onLodgingFolioSale).not.toHaveBeenCalled();

    const failing = createListener({});
    failing.auto_entry_service.onLodgingFolioSale.mockRejectedValueOnce(new Error('db down'));
    await expect(failing.listener.handleLodgingFolioSaleRecognized(saleEvent)).resolves.toBeUndefined();
  });
});

describe('AccountingEventsListener payment.received — route collection on a credit order', () => {
  const build = () => {
    const auto_entry_service = {
      onPaymentReceived: jest.fn().mockResolvedValue({ id: 1 }),
      prisma: { stores: { findUnique: jest.fn().mockResolvedValue({ organization_id: 1 }) } },
    };
    const fiscal_gate = { isSubflowEnabled: jest.fn().mockResolvedValue(true) };
    const listener = new AccountingEventsListener(
      auto_entry_service as any,
      { resolveForPosting: jest.fn() } as any,
      fiscal_gate as any,
      {} as any,
      {} as any,
    );
    return { listener, auto_entry_service };
  };
  const routeEvent = {
    payment_id: null as any,
    source_type: 'dispatch_route',
    store_id: 2,
    organization_id: 1,
    order_id: null as any,
    amount: 150,
    currency: 'COP',
    payment_method: 'cash',
  };

  it('credit order: the route payment.received books NO entry (installment_payment.received books the single DR Caja / CR CxC)', async () => {
    const { listener, auto_entry_service } = build();
    await listener.handlePaymentReceived({ ...routeEvent, credit_order_collection: true } as any);
    expect(auto_entry_service.onPaymentReceived).not.toHaveBeenCalled();
  });

  it('COD route collection with a resolved order: passes the real order id and the route flag to the entry', async () => {
    const { listener, auto_entry_service } = build();
    await listener.handlePaymentReceived({ ...routeEvent, accounting_order_id: 55 } as any);
    expect(auto_entry_service.onPaymentReceived).toHaveBeenCalledWith(
      expect.objectContaining({ order_id: 55, route_collection: true }),
    );
  });

  it('non-route payment: no route flag (unchanged)', async () => {
    const { listener, auto_entry_service } = build();
    await listener.handlePaymentReceived({ ...routeEvent, source_type: undefined, order_id: 9, payment_id: 3 } as any);
    const arg = auto_entry_service.onPaymentReceived.mock.calls[0][0];
    expect(arg.order_id).toBe(9);
    expect(arg.route_collection).toBeUndefined();
  });

  it('QUI-1311: un pago que quedó todo por conciliar no asienta; si una parte se asienta, solo esa', async () => {
    const { listener, auto_entry_service } = build();
    const event = { ...routeEvent, source_type: undefined, order_id: 9, payment_id: 3, received_amount: 8500 };
    await listener.handlePaymentReceived({ ...event, amount: 0 } as any);
    expect(auto_entry_service.onPaymentReceived).not.toHaveBeenCalled();
    await listener.handlePaymentReceived({ ...event, amount: 500 } as any);
    expect(auto_entry_service.onPaymentReceived).toHaveBeenCalledWith(expect.objectContaining({ amount: 500 }));
  });

  it('COD route collection: still books as before', async () => {
    const { listener, auto_entry_service } = build();
    await listener.handlePaymentReceived({ ...routeEvent } as any);
    expect(auto_entry_service.onPaymentReceived).toHaveBeenCalledTimes(1);
  });
});

describe('AccountingEventsListener installment_payment.received — withholding on route credit collections', () => {
  const build = () => {
    const auto_entry_service = {
      onInstallmentPaymentReceived: jest.fn().mockResolvedValue({ id: 1 }),
      onInstallmentWithholdingApplied: jest.fn().mockResolvedValue({ id: 2 }),
      prisma: { stores: { findUnique: jest.fn().mockResolvedValue({ organization_id: 1 }) } },
    };
    const listener = new AccountingEventsListener(
      auto_entry_service as any,
      { resolveForPosting: jest.fn() } as any,
      { isSubflowEnabled: jest.fn().mockResolvedValue(true) } as any,
      {} as any,
      {} as any,
    );
    return { listener, auto_entry_service };
  };
  const ev = {
    credit_id: 5, installment_id: 0, payment_id: 77, amount: 100, store_id: 2,
    credit_number: 'ORD-5', installment_number: 0, customer_id: 9, order_id: 5,
    organization_id: 1,
  };

  it('W > 0: books the cash entry AND the withholding entry', async () => {
    const { listener, auto_entry_service } = build();
    await listener.handleInstallmentPaymentReceived({
      ...ev, withholding_amount: 20, withholding_breakdown: { retefuente: 20 },
    } as any);
    expect(auto_entry_service.onInstallmentPaymentReceived).toHaveBeenCalledTimes(1);
    expect(auto_entry_service.onInstallmentWithholdingApplied).toHaveBeenCalledWith(
      expect.objectContaining({
        payment_id: 77, order_id: 5, breakdown: { retefuente: 20 }, organization_id: 1, store_id: 2,
      }),
    );
  });

  it('C = 0, W > 0: only the withholding entry (no zero-amount cash entry)', async () => {
    const { listener, auto_entry_service } = build();
    await listener.handleInstallmentPaymentReceived({
      ...ev, amount: 0, withholding_amount: 20, withholding_breakdown: { retefuente: 20 },
    } as any);
    expect(auto_entry_service.onInstallmentPaymentReceived).not.toHaveBeenCalled();
    expect(auto_entry_service.onInstallmentWithholdingApplied).toHaveBeenCalledTimes(1);
  });

  it('QUI-1287: the leg paid into a bank account books against that account', async () => {
    const { listener, auto_entry_service } = build();
    await listener.handleInstallmentPaymentReceived({ ...ev, bank_account_id: 8 } as any);
    expect(auto_entry_service.onInstallmentPaymentReceived).toHaveBeenCalledWith(
      expect.objectContaining({ payment_id: 77, bank_account_id: 8 }),
    );
  });

  it('W = 0: only the cash entry (unchanged)', async () => {
    const { listener, auto_entry_service } = build();
    await listener.handleInstallmentPaymentReceived(ev as any);
    expect(auto_entry_service.onInstallmentPaymentReceived).toHaveBeenCalledTimes(1);
    expect(auto_entry_service.onInstallmentWithholdingApplied).not.toHaveBeenCalled();
  });
});

describe('AccountingEventsListener credit_sale.initial_payment_received (QUI-1159)', () => {
  const build = (flowEnabled = true) => {
    const auto_entry_service = {
      onInstallmentPaymentReceived: jest.fn().mockResolvedValue({ id: 1 }),
      prisma: { stores: { findUnique: jest.fn().mockResolvedValue({ organization_id: 1 }) } },
    };
    const fiscal_gate = { isSubflowEnabled: jest.fn().mockResolvedValue(flowEnabled) };
    const listener = new AccountingEventsListener(
      auto_entry_service as any,
      { resolveForPosting: jest.fn() } as any,
      fiscal_gate as any,
      {} as any,
      { recordSkip: jest.fn(), recordFailure: jest.fn() } as any,
    );
    return { listener, auto_entry_service, fiscal_gate };
  };
  const event = {
    payment_id: 901, order_id: 42, order_number: 'ORD-42', store_id: 2,
    organization_id: 1, amount: '500000.00' as unknown as number,
    store_payment_method_id: 3, bank_account_id: 12, customer_id: 9, user_id: 77,
  };

  it('asienta el abono contra la cuenta bancaria elegida (DR banco / CR CxC), bajo el flujo de ventas a crédito', async () => {
    const { listener, auto_entry_service, fiscal_gate } = build();

    await listener.handleCreditSaleInitialPayment(event);

    expect(fiscal_gate.isSubflowEnabled).toHaveBeenCalledWith(1, 2, 'credit_sales');
    expect(auto_entry_service.onInstallmentPaymentReceived).toHaveBeenCalledWith({
      credit_id: 42,
      installment_id: 0,
      payment_id: 901,
      amount: 500000,
      store_id: 2,
      organization_id: 1,
      store_payment_method_id: 3,
      bank_account_id: 12,
      credit_number: 'ORD-42',
      installment_number: 0,
      customer_id: 9,
      order_id: 42,
      user_id: 77,
      description: 'Abono inicial - Venta a crédito ORD-42',
    });
  });

  it('con el flujo de ventas a crédito apagado no asienta', async () => {
    const { listener, auto_entry_service } = build(false);

    await listener.handleCreditSaleInitialPayment(event);

    expect(auto_entry_service.onInstallmentPaymentReceived).not.toHaveBeenCalled();
  });
});

describe('AccountingEventsListener station consumable deposit', () => {
  const build = (flowEnabled = true) => {
    const auto_entry_service = {
      onServiceDepositReceived: jest.fn().mockResolvedValue({ id: 1 }),
      onServiceDepositRefunded: jest.fn().mockResolvedValue({ id: 2 }),
      prisma: { stores: { findUnique: jest.fn().mockResolvedValue({ organization_id: 1 }) } },
    };
    const fiscal_gate = { isSubflowEnabled: jest.fn().mockResolvedValue(flowEnabled) };
    const listener = new AccountingEventsListener(
      auto_entry_service as any,
      { resolveForPosting: jest.fn() } as any,
      fiscal_gate as any,
      {} as any,
      { recordSkip: jest.fn(), recordFailure: jest.fn() } as any,
    );
    return { listener, auto_entry_service, fiscal_gate };
  };

  const event = {
    store_id: 3,
    deposit_id: 51,
    amount: '400000.00' as unknown as number,
    payment_method_type: 'cash',
    customer_id: 9,
    booking_id: 70,
    session_id: null,
    user_id: 42,
  };

  it('service_deposit.received books the deposit keyed by the ledger row, with the amount as a number', async () => {
    const { listener, auto_entry_service } = build();

    await listener.handleServiceDepositReceived(event);

    expect(auto_entry_service.onServiceDepositReceived).toHaveBeenCalledWith(
      expect.objectContaining({
        deposit_id: 51,
        organization_id: 1,
        store_id: 3,
        amount: 400000,
        payment_method_type: 'cash',
        booking_id: 70,
        customer: { id: 9, type: 'customer' },
      }),
    );
  });

  it('service_deposit.refunded books the refund, not the receipt', async () => {
    const { listener, auto_entry_service } = build();

    await listener.handleServiceDepositRefunded({ ...event, deposit_id: 52 });

    expect(auto_entry_service.onServiceDepositRefunded).toHaveBeenCalledWith(
      expect.objectContaining({ deposit_id: 52, amount: 400000 }),
    );
    expect(auto_entry_service.onServiceDepositReceived).not.toHaveBeenCalled();
  });

  it('does nothing when the payments flow is disabled', async () => {
    const { listener, auto_entry_service } = build(false);

    await listener.handleServiceDepositReceived(event);

    expect(auto_entry_service.onServiceDepositReceived).not.toHaveBeenCalled();
  });
});

describe('AccountingEventsListener production.sale_cogs (QUI-995 F1)', () => {
  const build = (flowEnabled = true) => {
    const auto_entry_service = { onProductionSaleCogs: jest.fn().mockResolvedValue({ id: 5 }) };
    const listener = new AccountingEventsListener(
      auto_entry_service as any,
      { resolveForPosting: jest.fn() } as any,
      { isSubflowEnabled: jest.fn().mockResolvedValue(flowEnabled) } as any,
      { getPlatformContext: jest.fn() } as any,
      { recordSkip: jest.fn(), recordFailure: jest.fn() } as any,
    );
    return { listener, auto_entry_service };
  };
  const event = { production_order_id: 100, order_id: 77, organization_id: 1, store_id: 2, total_cost: '120', user_id: 9 };

  it('routes the event to exactly one onProductionSaleCogs call with a numeric cost', async () => {
    const { listener, auto_entry_service } = build();
    await listener.handleProductionSaleCogs(event);
    expect(auto_entry_service.onProductionSaleCogs).toHaveBeenCalledTimes(1);
    expect(auto_entry_service.onProductionSaleCogs).toHaveBeenCalledWith({
      production_order_id: 100, order_id: 77, organization_id: 1, store_id: 2, total_cost: 120, user_id: 9,
    });
  });

  it('posts nothing when the inventory accounting flow is disabled', async () => {
    const { listener, auto_entry_service } = build(false);
    await listener.handleProductionSaleCogs(event);
    expect(auto_entry_service.onProductionSaleCogs).not.toHaveBeenCalled();
  });
});

describe('AccountingEventsListener payroll accrual (P-FQ3.1)', () => {
  const build = () => {
    const auto_entry_service = {
      onPayrollApproved: jest.fn().mockResolvedValue({ id: 9 }),
    };
    const listener = new AccountingEventsListener(
      auto_entry_service as any,
      { resolveForPosting: jest.fn() } as any,
      { isSubflowEnabled: jest.fn().mockResolvedValue(true) } as any,
      { getPlatformContext: jest.fn() } as any,
      { recordSkip: jest.fn(), recordFailure: jest.fn() } as any,
    );
    return { listener, auto_entry_service };
  };
  const event = {
    payroll_run_id: 50,
    organization_id: 1,
    store_id: 2,
    total_earnings: 1000,
    total_employer_costs: 200,
    total_deductions: 100,
    total_net_pay: 900,
    health_deduction: 40,
    pension_deduction: 40,
    total_retention: 25,
    approved_by: 9,
  };

  it('payroll.approved (store without electronic payroll) books the accrual for the run', async () => {
    const { listener, auto_entry_service } = build();
    await listener.handlePayrollApproved(event);
    expect(auto_entry_service.onPayrollApproved).toHaveBeenCalledTimes(1);
    expect(auto_entry_service.onPayrollApproved).toHaveBeenCalledWith(
      expect.objectContaining({ payroll_run_id: 50, total_retention: 25, user_id: 9 }),
    );
  });

  it('payroll.dian_accepted keeps routing to the same idempotent accrual (transmitting stores unchanged)', async () => {
    const { listener, auto_entry_service } = build();
    await listener.handlePayrollDianAccepted(event);
    expect(auto_entry_service.onPayrollApproved).toHaveBeenCalledTimes(1);
    expect(auto_entry_service.onPayrollApproved).toHaveBeenCalledWith(
      expect.objectContaining({ payroll_run_id: 50 }),
    );
  });
});
