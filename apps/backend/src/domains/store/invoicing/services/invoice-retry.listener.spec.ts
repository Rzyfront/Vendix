import { InvoiceRetryListener, InvoiceRetryEvent } from './invoice-retry.listener';

describe('InvoiceRetryListener', () => {
  const event: InvoiceRetryEvent = {
    retry_queue_id: 10,
    invoice_id: 55,
    invoice_number: 'FE100',
    store_id: 2,
    organization_id: 1,
    attempt: 1,
    max_attempts: 3,
  };

  const createListener = (overrides: any = {}) => {
    const context_runner = {
      runInStoreContext: jest.fn(
        async (_store_id: number, callback: () => Promise<unknown>) =>
          callback(),
      ),
      ...overrides.context_runner,
    };
    const prisma = {
      invoices: {
        findFirst: jest.fn().mockResolvedValue({
          id: 55,
          status: 'validated',
          invoice_number: 'FE100',
        }),
      },
      ...overrides.prisma,
    };
    const invoice_flow = {
      send: jest.fn().mockResolvedValue({ id: 55, status: 'accepted' }),
      ...overrides.invoice_flow,
    };
    const retry_queue = {
      markSuccess: jest.fn().mockResolvedValue(undefined),
      markFailed: jest.fn().mockResolvedValue(undefined),
      reschedule: jest.fn().mockResolvedValue(undefined),
      ...overrides.retry_queue,
    };

    return {
      listener: new InvoiceRetryListener(
        context_runner as any,
        prisma as any,
        invoice_flow as any,
        retry_queue as any,
      ),
      context_runner,
      prisma,
      invoice_flow,
      retry_queue,
    };
  };

  it('re-sends the invoice inside the store tenant context and marks success', async () => {
    const { listener, context_runner, invoice_flow, retry_queue } =
      createListener();

    await listener.handleInvoiceRetry(event);

    expect(context_runner.runInStoreContext).toHaveBeenCalledWith(
      2,
      expect.any(Function),
    );
    expect(invoice_flow.send).toHaveBeenCalledWith(55);
    expect(retry_queue.markSuccess).toHaveBeenCalledWith(10);
    expect(retry_queue.markFailed).not.toHaveBeenCalled();
  });

  it('marks the item failed (backoff) on a transient transmission error without throwing', async () => {
    const { listener, invoice_flow, retry_queue } = createListener({
      invoice_flow: {
        send: jest.fn().mockRejectedValue(new Error('ETIMEDOUT contacting DIAN')),
      },
    });

    await expect(listener.handleInvoiceRetry(event)).resolves.toBeUndefined();

    expect(invoice_flow.send).toHaveBeenCalledWith(55);
    // Third argument = "keep it contingency-eligible". False here: the invoice was
    // never expedited under contingency, so exhausting its retries means `failed`.
    expect(retry_queue.markFailed).toHaveBeenCalledWith(
      10,
      'ETIMEDOUT contacting DIAN',
      false,
    );
    expect(retry_queue.markSuccess).not.toHaveBeenCalled();
  });

  /**
   * A document already expedited under contingency (Anexo Técnico §12.2) must NOT
   * be downgraded to `failed` when its retries run out: it was issued legitimately
   * and the tenant still owes the DIAN the transmission within 48 h. Losing that
   * flag loses the obligation.
   */
  it('preserves contingency eligibility when the invoice was expedited under contingency', async () => {
    const { listener, retry_queue } = createListener({
      prisma: {
        invoices: {
          findFirst: jest.fn().mockResolvedValue({
            id: 55,
            status: 'validated',
            invoice_number: 'FE100',
            contingency_type: '03',
          }),
        },
      },
      invoice_flow: {
        send: jest.fn().mockRejectedValue(new Error('ETIMEDOUT contacting DIAN')),
      },
    });

    await listener.handleInvoiceRetry(event);

    expect(retry_queue.markFailed).toHaveBeenCalledWith(
      10,
      'ETIMEDOUT contacting DIAN',
      true,
    );
  });

  describe.each(['support_document', 'support_adjustment_note'])(
    'un %s en proceso (QUI-1382)',
    (invoice_type) => {
      it.each([
        ['accepted', 'markSuccess'],
        ['rejected', 'markSuccess'],
        ['not_received', 'markSuccess'],
        ['in_process', 'markFailed'],
      ] as const)('con respuesta %s solo consulta, nunca reenvía', async (outcome, closes) => {
        const { listener, invoice_flow, retry_queue } = createListener({
          prisma: {
            invoices: {
              findFirst: jest.fn().mockResolvedValue({
                id: 55,
                status: 'sent',
                invoice_type,
                invoice_number: 'DS100',
              }),
            },
          },
          invoice_flow: {
            send: jest.fn(),
            confirmSupportDocument: jest.fn().mockResolvedValue({ outcome }),
          },
        });

        await listener.handleInvoiceRetry(event);

        expect(invoice_flow.confirmSupportDocument).toHaveBeenCalledWith(55);
        expect(invoice_flow.send).not.toHaveBeenCalled();
        expect(retry_queue.markSuccess).toHaveBeenCalledTimes(closes === 'markSuccess' ? 1 : 0);
        expect(retry_queue.markFailed).toHaveBeenCalledTimes(closes === 'markFailed' ? 1 : 0);
      });
    },
  );

  describe('un documento soporte rechazado (QUI-1382)', () => {
    const retry = async (pending: boolean, outcome?: string) => {
      const setup = createListener({
        prisma: {
          invoices: {
            findFirst: jest.fn().mockResolvedValue({
              id: 55,
              status: 'rejected',
              invoice_type: 'support_document',
              invoice_number: 'DS100',
            }),
          },
        },
        invoice_flow: {
          send: jest.fn(),
          hasUnconfirmedSupport: jest.fn().mockResolvedValue(pending),
          confirmSupportDocument: jest.fn().mockResolvedValue({ outcome }),
        },
      });
      await setup.listener.handleInvoiceRetry(event);
      expect(setup.invoice_flow.send).not.toHaveBeenCalled();
      return setup;
    };

    it('sin envío pendiente cierra el reintento: lo reenvía la persona', async () => {
      const { invoice_flow, retry_queue } = await retry(false);
      expect(invoice_flow.confirmSupportDocument).not.toHaveBeenCalled();
      expect(retry_queue.markSuccess).toHaveBeenCalledWith(10);
    });

    it('con el reenvío sin respuesta consulta, y cada consulta gasta un intento', async () => {
      const { retry_queue } = await retry(true, 'in_process');
      expect(retry_queue.markFailed).toHaveBeenCalledTimes(1);
      expect(retry_queue.reschedule).not.toHaveBeenCalled();
    });

    it('si la DIAN lo rechaza de nuevo, no lo vuelve a enviar', async () => {
      const { retry_queue } = await retry(true, 'rejected');
      expect(retry_queue.markSuccess).toHaveBeenCalledWith(10);
    });
  });

  it('closes the queue item without re-sending when the invoice is already accepted', async () => {
    const { listener, invoice_flow, retry_queue } = createListener({
      prisma: {
        invoices: {
          findFirst: jest.fn().mockResolvedValue({
            id: 55,
            status: 'accepted',
            invoice_number: 'FE100',
          }),
        },
      },
    });

    await listener.handleInvoiceRetry(event);

    expect(invoice_flow.send).not.toHaveBeenCalled();
    expect(retry_queue.markSuccess).toHaveBeenCalledWith(10);
    expect(retry_queue.markFailed).not.toHaveBeenCalled();
  });

  it('marks the item failed when the invoice no longer exists in the store scope', async () => {
    const { listener, invoice_flow, retry_queue } = createListener({
      prisma: {
        invoices: { findFirst: jest.fn().mockResolvedValue(null) },
      },
    });

    await listener.handleInvoiceRetry(event);

    expect(invoice_flow.send).not.toHaveBeenCalled();
    expect(retry_queue.markFailed).toHaveBeenCalledWith(
      10,
      expect.stringContaining('not found'),
    );
  });

  it('never lets a markFailed error escape the handler', async () => {
    const { listener } = createListener({
      invoice_flow: {
        send: jest.fn().mockRejectedValue(new Error('network down')),
      },
      retry_queue: {
        markFailed: jest.fn().mockRejectedValue(new Error('db down')),
        markSuccess: jest.fn(),
      },
    });

    await expect(listener.handleInvoiceRetry(event)).resolves.toBeUndefined();
  });

  it('marks failed (not success) when send() returns a rejected invoice', async () => {
    const { listener, retry_queue } = createListener({
      invoice_flow: {
        send: jest.fn().mockResolvedValue({
          id: 55,
          status: 'rejected',
          provider_response: { message: 'CTG01 rechazo' },
        }),
      },
    });
    const warn = jest.spyOn((listener as any).logger, 'warn');
    const log = jest.spyOn((listener as any).logger, 'log');

    await listener.handleInvoiceRetry(event);

    expect(retry_queue.markFailed).toHaveBeenCalledWith(10, 'CTG01 rechazo');
    expect(retry_queue.markSuccess).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('Retry did not succeed'),
    );
    expect(log).not.toHaveBeenCalledWith(
      expect.stringContaining('Retry succeeded'),
    );
  });

  it('reschedules without markFailed when send() throws FISCAL_SEND_IN_PROGRESS', async () => {
    const err: any = new Error('in progress');
    err.errorCode = 'FISCAL_SEND_IN_PROGRESS';
    const { listener, retry_queue } = createListener({
      invoice_flow: { send: jest.fn().mockRejectedValue(err) },
    });

    await listener.handleInvoiceRetry(event);

    expect(retry_queue.reschedule).toHaveBeenCalledWith(10, 120000);
    expect(retry_queue.markFailed).not.toHaveBeenCalled();
    expect(retry_queue.markSuccess).not.toHaveBeenCalled();
  });
});
