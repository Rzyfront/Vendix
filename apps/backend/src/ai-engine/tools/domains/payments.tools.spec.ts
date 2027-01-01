import { ErrorCodes, VendixHttpException } from '@common/errors';
import {
  createPaymentTools,
  PaymentToolDeps,
} from './payments.tools';
import { RegisteredTool } from '../interfaces/tool.interface';
import { normalizeToolResult } from '../tool-result.normalizer';

/**
 * Track B paso 5 — contrato O-30 / O-31 / O-32 (POS y pagos).
 *
 * Patrón canónico T4: (a) happy/sad, (b) snapshot de salida, (c) forma
 * `{error, next_step}`, (d) permiso declarado, (e) requiresConfirmation +
 * preview con sujeto humano en writes, con re-verificación en el handler.
 */
describe('payments.tools · O-30 create_pos_payment / O-31 get_payment_status / O-32 refund_payment', () => {
  const CONTEXT = { store_id: 7, organization_id: 3, user_id: 11, roles: [] };

  function buildTools(
    overrides: {
      paymentsService?: Record<string, any>;
      storePaymentMethodsService?: Record<string, any>;
      sessionsService?: Record<string, any>;
    } = {},
  ) {
    const deps = {
      paymentsService: {
        getPaymentStatus: jest.fn(),
        getRefundChannel: jest.fn().mockResolvedValue({
          payment_row_id: 9,
          order_id: 40,
          order_number: 'ORD-40',
          method_type: 'wompi',
          channel: 'gateway',
        }),
        getRefundOrderEffects: jest.fn().mockResolvedValue(null),
        processPayment: jest.fn(),
        processPaymentWithOrder: jest.fn(),
        refundPayment: jest.fn(),
        ...overrides.paymentsService,
      } as any,
      storePaymentMethodsService: {
        findOne: jest.fn(),
        ...overrides.storePaymentMethodsService,
      } as any,
      sessionsService: {
        assertSessionForSales: jest.fn().mockResolvedValue(undefined),
        ...overrides.sessionsService,
      } as any,
    } satisfies PaymentToolDeps;
    return { deps, tools: createPaymentTools(deps) };
  }

  function getTool(tools: RegisteredTool[], name: string): RegisteredTool {
    const tool = tools.find((t) => t.name === name);
    if (!tool?.handler) throw new Error(`${name} sin handler`);
    return tool;
  }

  const CASH_METHOD = {
    id: 5,
    name: 'Efectivo caja 1',
    system_payment_method: { name: 'Efectivo', type: 'cash' },
  };

  describe('contrato de familia', () => {
    it('declara version 1 y permiso store:pos:access en las tres', () => {
      const { tools } = buildTools();
      for (const name of [
        'get_payment_status',
        'create_pos_payment',
        'refund_payment',
      ]) {
        const tool = getTool(tools, name);
        expect(tool.version).toBe('1');
        expect(tool.requiredPermissions).toEqual(['store:pos:access']);
      }
    });

    it('el read es readOnly y los writes exigen confirmación con preview', () => {
      const { tools } = buildTools();
      const read = getTool(tools, 'get_payment_status');
      expect(read.readOnly).toBe(true);
      expect(read.requiresConfirmation).toBeUndefined();

      for (const name of ['create_pos_payment', 'refund_payment']) {
        const write = getTool(tools, name);
        expect(write.requiresConfirmation).toBe(true);
        expect(typeof write.preview).toBe('function');
      }
    });
  });

  describe('get_payment_status (O-31, read habilitante)', () => {
    it('happy: compacta estado, monto y reembolsabilidad', async () => {
      const { tools } = buildTools({
        paymentsService: {
          getPaymentStatus: jest.fn().mockResolvedValue({
            success: true,
            data: {
              status: 'succeeded',
              transactionId: 'TX-100',
              amount: 85000,
              paidAt: '2026-09-20T10:00:00.000Z',
            },
          }),
        },
      });
      const tool = getTool(tools, 'get_payment_status');
      const answer = JSON.parse(
        await tool.handler!({ payment_id: 'TX-100' }, CONTEXT),
      );

      expect(answer).toEqual({
        payment_id: 'TX-100',
        estado: 'succeeded',
        monto: 85000,
        transaction_id: 'TX-100',
        pagado_en: '2026-09-20T10:00:00.000Z',
        reembolsable: true,
      });
    });

    it('happy: un pago reembolsado viaja como no reembolsable', async () => {
      const { tools } = buildTools({
        paymentsService: {
          getPaymentStatus: jest.fn().mockResolvedValue({
            success: true,
            data: { status: 'refunded', transactionId: 'TX-9' },
          }),
        },
      });
      const tool = getTool(tools, 'get_payment_status');
      const answer = JSON.parse(
        await tool.handler!({ payment_id: 'TX-9' }, CONTEXT),
      );

      expect(answer.reembolsable).toBe(false);
    });

    it('sad: pago inexistente responde {error, next_step}', async () => {
      const { tools, deps } = buildTools({
        paymentsService: {
          getPaymentStatus: jest
            .fn()
            .mockRejectedValue(
              new VendixHttpException(ErrorCodes.PAY_FIND_001),
            ),
        },
      });
      const tool = getTool(tools, 'get_payment_status');
      const answer = JSON.parse(
        await tool.handler!({ payment_id: 'TX-404' }, CONTEXT),
      );

      expect(answer.error).toMatch(/TX-404/);
      expect(answer.next_step).toMatch(/transaction_id/);
      // El user se reconstruye desde el contexto del turno.
      expect(deps.paymentsService.getPaymentStatus).toHaveBeenCalledWith(
        'TX-404',
        { id: 11, store_id: 7, organization_id: 3, roles: [] },
      );
    });

    it('sad: payment_id vacío no llama al servicio', async () => {
      const { tools, deps } = buildTools();
      const tool = getTool(tools, 'get_payment_status');
      const answer = JSON.parse(
        await tool.handler!({ payment_id: '  ' }, CONTEXT),
      );

      expect(answer.error).toMatch(/vacío/);
      expect(deps.paymentsService.getPaymentStatus).not.toHaveBeenCalled();
    });
  });

  describe('create_pos_payment (O-30)', () => {
    const EXISTING_ARGS = {
      mode: 'existing_order',
      order_id: 412,
      amount: 85000,
      store_payment_method_id: 5,
    };

    it('preview existing_order nombra orden, monto y medio humano', async () => {
      const { tools } = buildTools({
        storePaymentMethodsService: {
          findOne: jest.fn().mockResolvedValue(CASH_METHOD),
        },
      });
      const tool = getTool(tools, 'create_pos_payment');
      const preview = await tool.preview!(EXISTING_ARGS, CONTEXT);

      expect(preview).toEqual({
        status: 'warning',
        target: 'Cobro $85000 — orden #412 vía Efectivo',
        changes: [
          { field: 'order', label: 'Orden', from: null, to: '#412' },
          { field: 'amount', label: 'Monto', from: null, to: '$85000 COP' },
          { field: 'method', label: 'Medio', from: null, to: 'Efectivo' },
        ],
        message:
          'El servidor valida el monto contra el saldo de la orden (compuerta anti-sobrepago) y bloquea sin stock salvo sobreventa explícita.',
        domain: 'payments',
      });
      expect(preview.status).toBe('warning');
      expect(preview.target).toBe('Cobro $85000 — orden #412 vía Efectivo');
      expect(preview.domain).toBe('payments');
    });

    it('preview new_order nombra cliente e items', async () => {
      const { tools } = buildTools({
        storePaymentMethodsService: {
          findOne: jest.fn().mockResolvedValue(CASH_METHOD),
        },
      });
      const tool = getTool(tools, 'create_pos_payment');
      const preview = await tool.preview!(
        {
          mode: 'new_order',
          amount: 12000,
          store_payment_method_id: 5,
          customer_email: 'luis@correo.co',
          customer_name: 'Luis Pérez',
          items: [
            {
              product_id: 9,
              product_name: 'Café 500g',
              quantity: 2,
              unit_price: 6000,
              total_price: 12000,
            },
          ],
        },
        CONTEXT,
      );

      expect(preview.status).toBe('warning');
      expect(preview.target).toMatch(/Luis Pérez/);
      expect(preview.target).toMatch(/Efectivo/);
      expect(JSON.stringify(preview.changes)).toMatch(/Café 500g x2/);
    });

    it('preview con medio inexistente aborta sin acuñar token', async () => {
      const { tools } = buildTools({
        storePaymentMethodsService: {
          findOne: jest.fn().mockRejectedValue(new Error('not found')),
        },
      });
      const tool = getTool(tools, 'create_pos_payment');
      const preview = await tool.preview!(EXISTING_ARGS, CONTEXT);

      expect(preview.status).toBe('error');
      expect(preview.message).toMatch(/medio de pago 5/);
    });

    it('handler existing_order valida DTO real y delega en processPayment', async () => {
      const { tools, deps } = buildTools({
        paymentsService: {
          processPayment: jest
            .fn()
            .mockResolvedValue({ success: true, data: { id: 1 } }),
        },
        storePaymentMethodsService: {
          findOne: jest.fn().mockResolvedValue(CASH_METHOD),
        },
      });
      const tool = getTool(tools, 'create_pos_payment');
      const answer = JSON.parse(
        await tool.handler!(EXISTING_ARGS, CONTEXT),
      );

      expect(answer.resumen).toMatch(/orden #412/);
      expect(answer.medio).toBe('Efectivo');
      expect(deps.paymentsService.processPayment).toHaveBeenCalledWith(
        expect.objectContaining({
          orderId: 412,
          amount: 85000,
          currency: 'COP',
          storePaymentMethodId: 5,
          storeId: 7,
        }),
        expect.objectContaining({ id: 11 }),
      );
    });

    it.each([
      ['pending', /PENDIENTE/],
      ['succeeded', /aplicado a la orden/],
    ])('un cobro «%s» se dice como tal', async (status, text) => {
      const { tools } = buildTools({
        paymentsService: {
          processPayment: jest.fn().mockResolvedValue({
            data: { success: true, status, transactionId: 'TX-1' },
          }),
          getSavedPayment: jest
            .fn()
            .mockResolvedValue({ id: 90, state: status, amount: 85000, order_id: 412, order_number: 'ORD-412' }),
        },
        storePaymentMethodsService: { findOne: jest.fn().mockResolvedValue(CASH_METHOD) },
      });
      const answer = JSON.parse(
        await getTool(tools, 'create_pos_payment').handler!(EXISTING_ARGS, CONTEXT),
      );
      expect(answer.resumen).toMatch(text);
      expect(answer.quedo).toMatchObject({ estado: status, monto: 85000 });
      expect(answer.ticket_cobro).toEqual({ order_id: 412, payment_id: 90 });
    });

    it.each([
      ['wompi', true],
      ['wallet', true],
      // Piden `await` igual que la pasarela, pero los verifica una persona y ahí sale su ticket.
      ['bank_transfer', false],
      ['cash_on_delivery', false],
    ])('un cobro pendiente con «%s»: en seguimiento = %s', async (method_type, followed) => {
      const { tools } = buildTools({
        paymentsService: {
          processPayment: jest.fn().mockResolvedValue({
            data: { success: true, status: 'pending', transactionId: 'TX-1', nextAction: { type: 'await' } },
          }),
          getSavedPayment: jest
            .fn()
            .mockResolvedValue({ id: 90, state: 'pending', amount: 85000, order_id: 412, order_number: 'ORD-412', method_type }),
        },
        storePaymentMethodsService: { findOne: jest.fn().mockResolvedValue(CASH_METHOD) },
      });
      const answer = JSON.parse(await getTool(tools, 'create_pos_payment').handler!(EXISTING_ARGS, CONTEXT));
      expect(answer.ticket_cobro).toEqual({
        order_id: 412,
        payment_id: 90,
        ...(followed && { pending: true }),
        ...(method_type === 'bank_transfer' && { awaiting_transfer: true }),
      });
    });

    it.each([
      ['succeeded', { order_id: 412, payment_id: 90 }],
      ['pending', { order_id: 412, payment_id: 90, awaiting_transfer: true }],
    ])('si no se pudo releer el cobro «%s», el panel igual sabe qué orden revisar', async (status, ticket) => {
      const { tools } = buildTools({
        paymentsService: {
          processPayment: jest.fn().mockResolvedValue({ data: { success: true, status, transactionId: 'TX-1', paymentId: 90 } }),
          getSavedPayment: jest.fn().mockRejectedValue(new Error('db down')),
        },
        storePaymentMethodsService: { findOne: jest.fn().mockResolvedValue(CASH_METHOD) },
      });
      const answer = JSON.parse(await getTool(tools, 'create_pos_payment').handler!(EXISTING_ARGS, CONTEXT));
      expect(answer.verificado).toBe(false);
      expect(answer.ticket_cobro).toEqual(ticket);
    });

    it('un cobro rechazado por el medio no se presenta como aplicado', async () => {
      const { tools } = buildTools({
        paymentsService: {
          processPayment: jest.fn().mockResolvedValue({
            success: true,
            data: { success: false, status: 'failed', message: 'Fondos insuficientes' },
          }),
        },
        storePaymentMethodsService: { findOne: jest.fn().mockResolvedValue(CASH_METHOD) },
      });
      const answer = JSON.parse(
        await getTool(tools, 'create_pos_payment').handler!(EXISTING_ARGS, CONTEXT),
      );
      expect(answer.error).toMatch(/no entró: Fondos insuficientes/);
      expect(answer.ticket_cobro).toBeUndefined();
      expect(answer.resumen).toBeUndefined();
    });

    it('handler new_order crea+cobra vía processPaymentWithOrder', async () => {
      const { tools, deps } = buildTools({
        paymentsService: {
          processPaymentWithOrder: jest
            .fn()
            .mockResolvedValue({ success: true, data: { id: 2 } }),
        },
        storePaymentMethodsService: {
          findOne: jest.fn().mockResolvedValue(CASH_METHOD),
        },
      });
      const tool = getTool(tools, 'create_pos_payment');
      const answer = JSON.parse(
        await tool.handler!(
          {
            mode: 'new_order',
            amount: 12000,
            store_payment_method_id: 5,
            customer_email: 'luis@correo.co',
            customer_name: 'Luis Pérez',
            items: [
              {
                product_id: 9,
                product_name: 'Café 500g',
                quantity: 2,
                unit_price: 6000,
                total_price: 12000,
              },
            ],
          },
          CONTEXT,
        ),
      );

      expect(answer.resumen).toMatch(/Luis Pérez/);
      expect(
        deps.paymentsService.processPaymentWithOrder,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          customerEmail: 'luis@correo.co',
          storeId: 7,
        }),
        expect.objectContaining({ id: 11 }),
        { createdByAgent: true },
      );
    });

    it('sin caja abierta: lo dice en español y propone abrirla', async () => {
      const { tools } = buildTools({
        paymentsService: {
          processPayment: jest
            .fn()
            .mockRejectedValue(
              new VendixHttpException(ErrorCodes.CASH_SESSION_REQUIRED_001),
            ),
        },
        storePaymentMethodsService: {
          findOne: jest.fn().mockResolvedValue(CASH_METHOD),
        },
      });
      const answer = JSON.parse(
        await getTool(tools, 'create_pos_payment').handler!(
          EXISTING_ARGS,
          CONTEXT,
        ),
      );

      expect(answer.error).toMatch(/caja/i);
      expect(answer.next_step).toMatch(/¿La abro con qué base\?/);
      expect(answer.next_step).toMatch(/open_cash_session/);
      expect(answer.code).toBe('CASH_SESSION_REQUIRED_001');
    });

    const NEW_ORDER_ARGS = {
      mode: 'new_order',
      amount: 12000,
      store_payment_method_id: 5,
      customer_email: 'luis@correo.co',
      customer_name: 'Luis Pérez',
      items: [
        {
          product_id: 9,
          product_name: 'Café',
          quantity: 2,
          unit_price: 6000,
          total_price: 12000,
        },
      ],
    };

    it.each([
      ['existing_order', EXISTING_ARGS],
      ['new_order', NEW_ORDER_ARGS],
    ])(
      'preview %s: con la caja cerrada no sale tarjeta',
      async (_mode, args) => {
        const assertSessionForSales = jest
          .fn()
          .mockRejectedValueOnce(
            new VendixHttpException(ErrorCodes.CASH_SESSION_REQUIRED_001),
          )
          .mockResolvedValue(undefined);
        const { tools } = buildTools({
          storePaymentMethodsService: {
            findOne: jest.fn().mockResolvedValue(CASH_METHOD),
          },
          sessionsService: { assertSessionForSales },
        });
        const { preview } = getTool(tools, 'create_pos_payment');

        const closed = await preview!(args, CONTEXT);
        expect(closed.status).toBe('error');
        expect(closed.errorCode).toBe('CASH_SESSION_REQUIRED_001');
        expect(closed.message).toMatch(/abre tu caja/i);
        expect(assertSessionForSales).toHaveBeenCalledWith(11);

        expect((await preview!(args, CONTEXT)).status).toBe('warning');
      },
    );

    it.each([
      [
        'caja cerrada con la orden quizá creada',
        NEW_ORDER_ARGS,
        ErrorCodes.CASH_SESSION_REQUIRED_001,
        'unknown',
      ],
      [
        'caja cerrada al cobrar una orden que ya existía',
        EXISTING_ARGS,
        ErrorCodes.CASH_SESSION_REQUIRED_001,
        'not_applied',
      ],
      [
        'pago rechazado con la orden quizá creada',
        NEW_ORDER_ARGS,
        ErrorCodes.PAY_VALIDATE_001,
        'unknown',
      ],
      [
        'pago rechazado de una orden que ya existía',
        EXISTING_ARGS,
        ErrorCodes.PAY_VALIDATE_001,
        'not_applied',
      ],
      [
        'falla de la pasarela',
        EXISTING_ARGS,
        ErrorCodes.PAY_PROCESSOR_001,
        'unknown',
      ],
    ])(
      '%s: dice si el cobro quedó aplicado',
      async (_case, args, entry, effect) => {
        const reject = jest
          .fn()
          .mockRejectedValue(new VendixHttpException(entry));
        const { tools } = buildTools({
          paymentsService: {
            processPayment: reject,
            processPaymentWithOrder: reject,
          },
          storePaymentMethodsService: {
            findOne: jest.fn().mockResolvedValue(CASH_METHOD),
          },
        });
        const answer = await getTool(tools, 'create_pos_payment').handler!(
          args,
          CONTEXT,
        );
        expect(reject).toHaveBeenCalled();
        expect(normalizeToolResult(answer, { write: true }).effect_status).toBe(
          effect,
        );
      },
    );

    it('venta nueva con la caja recién cerrada: manda a buscar la orden, no a repetirla', async () => {
      const { tools } = buildTools({
        paymentsService: {
          processPaymentWithOrder: jest
            .fn()
            .mockRejectedValue(
              new VendixHttpException(ErrorCodes.CASH_SESSION_REQUIRED_001),
            ),
        },
        storePaymentMethodsService: {
          findOne: jest.fn().mockResolvedValue(CASH_METHOD),
        },
      });
      const answer = JSON.parse(
        await getTool(tools, 'create_pos_payment').handler!(
          NEW_ORDER_ARGS,
          CONTEXT,
        ),
      );

      expect(answer.error).toMatch(/caja/i);
      expect(answer.next_step).toMatch(/pudo quedar creada sin pagar/);
      expect(answer.next_step).toMatch(/find_order/);
      expect(answer.next_step).toMatch(/open_cash_session/);
      expect(answer.next_step).toMatch(/existing_order/);
    });

    it('handler re-verifica el medio: si se deshabilitó, no cobra', async () => {
      const { tools, deps } = buildTools({
        storePaymentMethodsService: {
          findOne: jest.fn().mockRejectedValue(new Error('disabled')),
        },
      });
      const tool = getTool(tools, 'create_pos_payment');
      const answer = JSON.parse(
        await tool.handler!(EXISTING_ARGS, CONTEXT),
      );

      expect(answer.error).toMatch(/ya no está habilitado/);
      expect(deps.paymentsService.processPayment).not.toHaveBeenCalled();
    });

    it('handler traduce el fallo del dominio a {error, next_step}', async () => {
      const { tools } = buildTools({
        paymentsService: {
          processPayment: jest
            .fn()
            .mockRejectedValue(new Error('Monto excede el saldo')),
        },
        storePaymentMethodsService: {
          findOne: jest.fn().mockResolvedValue(CASH_METHOD),
        },
      });
      const tool = getTool(tools, 'create_pos_payment');
      const answer = JSON.parse(
        await tool.handler!(EXISTING_ARGS, CONTEXT),
      );

      expect(answer.error).toMatch(/Monto excede/);
      expect(answer.next_step).toMatch(/saldo/);
    });
  });

  describe('refund_payment (O-32)', () => {
    it('no devuelve la respuesta cruda de la pasarela', async () => {
      const { tools } = buildTools({
        paymentsService: {
          getPaymentStatus: jest.fn().mockResolvedValue({
            data: { status: 'succeeded' },
          }),
          refundPayment: jest.fn().mockResolvedValue({
            data: { status: 'pending', gatewayResponse: { token: 'secreto' } },
          }),
          getRefundChannel: jest
            .fn()
            .mockResolvedValue({ channel: 'gateway', payment_row_id: 1 }),
        },
      });
      const raw = await getTool(tools, 'refund_payment').handler!(
        { payment_id: 'TX-100' },
        CONTEXT,
      );

      expect(raw).not.toContain('secreto');
    });

    const STATUS = {
      success: true,
      data: { status: 'succeeded', transactionId: 'TX-100', amount: 85000 },
    };

    it('B05: un pago de mostrador se rechaza con PAY_REFUND_USE_ORDER_FLOW (no mueve caja por esta vía)', async () => {
      const { tools } = buildTools({
        paymentsService: {
          getPaymentStatus: jest.fn().mockResolvedValue(STATUS),
          refundPayment: jest
            .fn()
            .mockRejectedValue(
              new VendixHttpException(ErrorCodes.PAY_REFUND_USE_ORDER_FLOW),
            ),
        },
      });
      const tool = getTool(tools, 'refund_payment');
      const answer = JSON.parse(
        await tool.handler!({ payment_id: 'TX-100' }, CONTEXT),
      );

      expect(answer.error_code ?? answer.code).toBe('PAY_REFUND_USE_ORDER_FLOW');
    });

    it('D6: un pago de mostrador no llega a la tarjeta y se manda a su orden', async () => {
      const { tools } = buildTools({
        paymentsService: {
          getPaymentStatus: jest.fn().mockResolvedValue(STATUS),
          getRefundChannel: jest.fn().mockResolvedValue({
            order_id: 40,
            order_number: 'ORD-40',
            method_type: 'cash',
            channel: 'order_flow',
          }),
        },
      });
      const preview = await getTool(tools, 'refund_payment').preview!(
        { payment_id: 'TX-100' },
        CONTEXT,
      );
      expect(preview.status).toBe('error');
      expect(preview.message).toContain('ORD-40');
      expect(preview.message).toContain('order_id 40');
      expect(preview.message).toContain('refund_order');
      // QUI-1520: el detalle ya no tiene «Devolver solo dinero».
      expect(preview.message).toContain('«Procesar Reembolso»');
      expect(preview.message).not.toContain('Devolver solo dinero');
    });

    it('QUI-1397: un pago con billetera se manda a su orden, con el saldo de vuelta a la billetera', async () => {
      const { tools } = buildTools({
        paymentsService: {
          getPaymentStatus: jest.fn().mockResolvedValue(STATUS),
          getRefundChannel: jest.fn().mockResolvedValue({
            order_id: 40,
            order_number: 'ORD-40',
            method_type: 'wallet',
            channel: 'order_flow',
          }),
        },
      });
      const tool = getTool(tools, 'refund_payment');
      const preview = await tool.preview!({ payment_id: 'TX-100' }, CONTEXT);
      expect(preview.status).toBe('error');
      expect(preview.message).toContain('order_id 40');
      expect(preview.message).toContain('store_credit');
      expect(preview.message).not.toContain('mostrador');
      expect(tool.description).not.toContain('Wompi, billetera');
    });

    it('preview cita cobertura y destino (total vs parcial)', async () => {
      const { tools } = buildTools({
        paymentsService: {
          getPaymentStatus: jest.fn().mockResolvedValue(STATUS),
        },
      });
      const tool = getTool(tools, 'refund_payment');
      const preview = await tool.preview!(
        { payment_id: 'TX-100', amount: 20000 },
        CONTEXT,
      );

      expect(preview).toEqual({
        status: 'warning',
        target: 'Reembolso de pago TX-100 ($85000)',
        changes: [
          {
            field: 'payment_status',
            label: 'Estado del pago',
            from: 'succeeded',
            to: 'partially_refunded',
          },
          {
            field: 'amount',
            label: 'Monto a reembolsar',
            from: null,
            to: '$20000',
          },
        ],
        message:
          'Mueve dinero de vuelta al cliente. No toca el estado de la orden: si hay que devolver la orden completa, usa refund_order.',
        domain: 'payments',
      });
      expect(preview.status).toBe('warning');
      expect(preview.target).toBe('Reembolso de pago TX-100 ($85000)');
      expect(preview.changes).toContainEqual(
        expect.objectContaining({ to: 'partially_refunded' }),
      );
    });

    describe('QUI-1397: qué pasa con el pedido lo elige la persona', () => {
      const EFFECTS = {
        now: { total: 100000, paid: 100000, balance: 0 },
        owed: { total: 100000, paid: 80000, balance: 20000 },
        discount: { total: 80000, paid: 80000, balance: 0 },
        discount_blocked_reason: null,
      };
      const build = (
        effects: object = EFFECTS,
        saved: object | null = { state: 'completed', amount: 20000, order_effect: 'discount' },
      ) =>
        buildTools({
          paymentsService: {
            getPaymentStatus: jest.fn().mockResolvedValue(STATUS),
            getRefundOrderEffects: jest.fn().mockResolvedValue(effects),
            refundPayment: jest.fn().mockResolvedValue({ data: { status: 'succeeded' } }),
            getSavedRefund: jest.fn().mockResolvedValue(saved),
          },
        });
      const ARGS = { payment_id: 'TX-100', amount: 20000 };

      it('sin respuesta no propone ni devuelve: pregunta con los valores de las dos opciones', async () => {
        const { tools, deps } = build();
        const tool = getTool(tools, 'refund_payment');
        const preview = await tool.preview!(ARGS, CONTEXT);
        expect(preview.status).toBe('error');
        expect(preview.message).toContain('lo sigue debiendo');
        expect(preview.message).toContain('saldo $20000');
        expect(preview.message).toContain('descuento');
        const answer = JSON.parse(await tool.handler!(ARGS, CONTEXT));
        expect(answer.error).toContain('elija');
        const invented = JSON.parse(await tool.handler!({ ...ARGS, order_effect: 'lo que sea' }, CONTEXT));
        expect(invented.error).toBeTruthy();
        expect(deps.paymentsService.refundPayment).not.toHaveBeenCalled();
      });

      it('con la respuesta muestra total, pagado y saldo, y la manda tal cual', async () => {
        const { tools, deps } = build();
        const tool = getTool(tools, 'refund_payment');
        const args = { ...ARGS, order_effect: 'discount' };
        const preview = await tool.preview!(args, CONTEXT);
        expect(preview.status).toBe('warning');
        expect(preview.changes.slice(-3).map((row) => [row.from, row.to])).toEqual([
          ['$100000', '$80000'], ['$100000', '$80000'], ['$0', '$0'],
        ]);
        const answer = JSON.parse(await tool.handler!(args, CONTEXT));
        expect(answer.pedido).toBe('Queda como descuento');
        expect(deps.paymentsService.refundPayment.mock.calls[0][1]).toMatchObject({
          amount: 20000, order_effect: 'discount',
        });
      });

      it('si el descuento ya no cupo al cerrar, dice que el cliente lo sigue debiendo', async () => {
        const { tools } = build(EFFECTS, { state: 'completed', amount: 20000, order_effect: 'owed' });
        const answer = JSON.parse(
          await getTool(tools, 'refund_payment').handler!({ ...ARGS, order_effect: 'discount' }, CONTEXT),
        );
        expect(answer.pedido).toBe('El cliente lo sigue debiendo');
        expect(answer.aviso).toContain('el descuento ya no cabe');
        expect(JSON.stringify(answer)).not.toContain('Queda como descuento');
      });

      it('sin poder leer lo guardado no afirma cómo quedó el pedido', async () => {
        const { tools } = build(EFFECTS, null);
        const answer = JSON.parse(
          await getTool(tools, 'refund_payment').handler!({ ...ARGS, order_effect: 'discount' }, CONTEXT),
        );
        expect(answer.verificado).toBe(false);
        expect(answer.pedido).toBeUndefined();
      });

      it('un descuento que no cabe se dice antes de mover dinero', async () => {
        const { tools, deps } = build({ ...EFFECTS, discount_blocked_reason: 'No cabe en los productos.' });
        const tool = getTool(tools, 'refund_payment');
        const args = { ...ARGS, order_effect: 'discount' };
        expect((await tool.preview!(args, CONTEXT)).message).toContain('No cabe');
        expect(JSON.parse(await tool.handler!(args, CONTEXT)).error).toContain('No cabe');
        expect(deps.paymentsService.refundPayment).not.toHaveBeenCalled();
      });
    });

    it('preview sobre pago ya reembolsado aborta sin token', async () => {
      const { tools } = buildTools({
        paymentsService: {
          getPaymentStatus: jest.fn().mockResolvedValue({
            success: true,
            data: { status: 'refunded', transactionId: 'TX-9' },
          }),
        },
      });
      const tool = getTool(tools, 'refund_payment');
      const preview = await tool.preview!({ payment_id: 'TX-9' }, CONTEXT);

      expect(preview.status).toBe('error');
      expect(preview.message).toMatch(/refunded/);
    });

    it('handler re-verifica el estado antes de reembolsar', async () => {
      const getPaymentStatus = jest
        .fn()
        .mockResolvedValueOnce(STATUS) // preview implícito del flujo
        .mockResolvedValueOnce({
          success: true,
          data: { status: 'refunded', transactionId: 'TX-100' },
        });
      const refundPayment = jest.fn();
      const { tools } = buildTools({
        paymentsService: { getPaymentStatus, refundPayment },
      });
      const tool = getTool(tools, 'refund_payment');

      // El mundo se movió entre el preview y el apply: otro operador reembolsó.
      await tool.preview!({ payment_id: 'TX-100' }, CONTEXT);
      const answer = JSON.parse(
        await tool.handler!({ payment_id: 'TX-100' }, CONTEXT),
      );

      expect(answer.error).toMatch(/ya está en/);
      expect(refundPayment).not.toHaveBeenCalled();
    });

    it('handler happy delega en refundPayment con DTO validado', async () => {
      const { tools, deps } = buildTools({
        paymentsService: {
          getPaymentStatus: jest.fn().mockResolvedValue(STATUS),
          refundPayment: jest
            .fn()
            .mockResolvedValue({ success: true, data: { id: 3 } }),
        },
      });
      const tool = getTool(tools, 'refund_payment');
      const answer = JSON.parse(
        await tool.handler!(
          { payment_id: 'TX-100', reason: 'Producto defectuoso' },
          CONTEXT,
        ),
      );

      expect(answer.resumen).toMatch(/TX-100/);
      expect(deps.paymentsService.refundPayment).toHaveBeenCalledWith(
        'TX-100',
        expect.objectContaining({
          paymentId: 'TX-100',
          reason: 'Producto defectuoso',
        }),
        expect.objectContaining({ id: 11 }),
      );
    });

    describe('la relectura sale de la devolución guardada, no de la pasarela', () => {
      // Wompi responde «failed» si no contesta y «cancelled» cuando sí devolvió.
      const run = async (gatewayAfter: string, saved: unknown) => {
        const { tools } = buildTools({
          paymentsService: {
            getPaymentStatus: jest
              .fn()
              .mockResolvedValueOnce(STATUS)
              .mockResolvedValue({ data: { status: gatewayAfter } }),
            refundPayment: jest.fn().mockResolvedValue({ data: { status: 'succeeded' } }),
            getSavedRefund: jest.fn().mockResolvedValue(saved),
          },
        });
        return JSON.parse(
          await getTool(tools, 'refund_payment').handler!({ payment_id: 'TX-100' }, CONTEXT),
        );
      };

      it.each(['failed', 'cancelled'])('pasarela en «%s»: confirma la devolución', async (after) => {
        const answer = await run(after, { state: 'completed', amount: 85000 });
        expect(answer.verificado).toBe(true);
        expect(answer.quedo).toEqual({ devolucion: 'completada', monto_devuelto: 85000 });
        expect(JSON.stringify(answer)).not.toMatch(/failed|cancelled/);
      });

      it.each([
        ['sin fila', null],
        ['en otro estado', { state: 'processing', amount: 85000 }],
      ])('%s: queda sin comprobar, nunca como fallida', async (_name, saved) => {
        const answer = await run('failed', saved);
        expect(answer.error).toBeUndefined();
        expect(answer.verificado).toBe(false);
        expect(answer.nota).toMatch(/No lo repitas.*historial de reembolsos/);
      });
    });

    describe('QUI-1359: solo dice «reembolsado» si la pasarela confirmó', () => {
      const run = async (refundPayment: jest.Mock) => {
        const { tools } = buildTools({
          paymentsService: {
            getPaymentStatus: jest.fn().mockResolvedValue(STATUS),
            refundPayment,
          },
        });
        return JSON.parse(
          await getTool(tools, 'refund_payment').handler!({ payment_id: 'TX-100' }, CONTEXT),
        );
      };

      it('sin confirmar: informa que quedó en proceso y que no se pida otra vez', async () => {
        const answer = await run(
          jest.fn().mockResolvedValue({ success: false, data: { success: true, status: 'pending' } }),
        );

        expect(answer.resumen).toContain('EN PROCESO');
        expect(answer.resumen).not.toMatch(/reembolsado/i);
        expect(answer.confirmado).toBe(false);
        expect(answer.nota).toContain('No la pidas otra vez');
      });

      it('rechazada: responde el error con el motivo', async () => {
        const answer = await run(
          jest.fn().mockRejectedValue(
            new VendixHttpException(ErrorCodes.REFUND_GATEWAY_REJECTED_001, 'Motivo: fondos'),
          ),
        );

        expect(answer.error_code ?? answer.code).toBe('REFUND_GATEWAY_REJECTED_001');
        expect(JSON.stringify(answer)).not.toMatch(/Pago TX-100 reembolsado/);
      });
    });
  });
});
