import { Test, TestingModule } from '@nestjs/testing';
import {
  PaymentValidatorService,
  getPaidTowardSale,
  getSettledOrderAmount,
  isOrderFullyPaid,
} from './services/payment-validator.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { OrderValidationResult } from './interfaces';
import { ErrorCodes } from '../../../common/errors/error-codes';

describe('shared order settlement predicate', () => {
  it('sums only settled payments with Decimal precision', () => {
    const order = {
      grand_total: '0.30',
      payments: [
        { state: 'succeeded', amount: '0.10', withheld_amount: 0 },
        { state: 'captured', amount: '0.20', withheld_amount: 0 },
        { state: 'pending', amount: '100.00', withheld_amount: 0 },
      ],
    };

    expect(getSettledOrderAmount(order).equals('0.30')).toBe(true);
    expect(isOrderFullyPaid(order)).toBe(true);
    expect(isOrderFullyPaid({ ...order, grand_total: '0.31' })).toBe(false);
  });

  // QUI-576 — venta POS de contado a un cliente agente retenedor: se cobra el
  // NETO y la retención sufrida salda el resto de la orden.
  it('QUI-576: orden POS saldada con amount neto + withheld_amount cuenta como pagada', () => {
    const order = {
      grand_total: '100000.00',
      payments: [
        { state: 'succeeded', amount: '97310.91', withheld_amount: '2689.09' },
      ],
    };

    expect(getSettledOrderAmount(order).equals('100000.00')).toBe(true);
    expect(isOrderFullyPaid(order)).toBe(true);
  });

  it('QUI-576: multimétodo con retención repartida entre tramos queda saldada', () => {
    const order = {
      grand_total: '100000.00',
      payments: [
        { state: 'succeeded', amount: '20000.00', withheld_amount: '552.67' },
        { state: 'succeeded', amount: '77310.91', withheld_amount: '2136.42' },
      ],
    };

    expect(isOrderFullyPaid(order)).toBe(true);
  });

  it('QUI-576: con withheld_amount en 0 la orden con amount neto sigue debiendo la diferencia', () => {
    const order = {
      grand_total: '100000.00',
      payments: [{ state: 'succeeded', amount: '97310.91', withheld_amount: 0 }],
    };

    expect(isOrderFullyPaid(order)).toBe(false);
  });

  it('QUI-576: fila histórica sin la columna usa metadata.withholding_amount', () => {
    // El tipo exige `withheld_amount`, pero una fila leída antes de la
    // migración no lo trae: el helper cae al metadata del pago.
    const legacyPayment = {
      state: 'succeeded',
      amount: '97310.91',
      gateway_response: { metadata: { withholding_amount: 2689.09 } },
    } as unknown as { state: string; amount: string; withheld_amount: string };
    const order = { grand_total: '100000.00', payments: [legacyPayment] };

    expect(getSettledOrderAmount(order).equals('100000.00')).toBe(true);
    expect(isOrderFullyPaid(order)).toBe(true);
  });
});

describe('PaymentValidatorService', () => {
  let service: PaymentValidatorService;
  let prisma: StorePrismaService;

  beforeEach(async () => {
    const mockPrismaService = {
      order_events: { findMany: jest.fn().mockResolvedValue([]) },
      orders: {
        findUnique: jest.fn(),
      },
      store_payment_methods: {
        findFirst: jest.fn(),
      },
      payments: {
        findFirst: jest.fn(),
      },
      stores: {
        findUnique: jest.fn(),
      },
      users: {
        findFirst: jest.fn(),
      },
      store_users: {
        findMany: jest.fn(),
      },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PaymentValidatorService,
        {
          provide: StorePrismaService,
          useValue: mockPrismaService,
        },
      ],
    }).compile();

    service = module.get<PaymentValidatorService>(PaymentValidatorService);
    prisma = module.get<StorePrismaService>(StorePrismaService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('validateOrder', () => {
    it('should validate a valid order', async () => {
      const mockOrder = {
        id: 1,
        state: 'created',
        store_id: 1,
        grand_total: 100.0,
        order_items: [
          {
            product_id: 1,
            product_name: 'Test Product',
            quantity: 1,
            unit_price: 100.0,
            total_price: 100.0,
          },
        ],
        payments: [],
      };

      jest.spyOn(prisma.orders, 'findUnique').mockResolvedValue(mockOrder);

      const result: OrderValidationResult = await service.validateOrder(1, 1);

      expect(result.valid).toBe(true);
      expect(result.order).toEqual(mockOrder);
    });

    it('should reject non-existent order', async () => {
      jest.spyOn(prisma.orders, 'findUnique').mockResolvedValue(null);

      const result = await service.validateOrder(999, 1);

      expect(result.valid).toBe(false);
      expect(result.errors).toContain('Order not found');
    });

    it('should reject cancelled order', async () => {
      const mockOrder = {
        id: 1,
        state: 'cancelled',
        store_id: 1,
        order_items: [],
        payments: [],
      };

      jest.spyOn(prisma.orders, 'findUnique').mockResolvedValue(mockOrder);

      const result = await service.validateOrder(1, 1);

      expect(result.valid).toBe(false);
      expect(result.errors).toContain(
        'Cannot process payment for cancelled order',
      );
    });

    it('should reject order from different store', async () => {
      const mockOrder = {
        id: 1,
        state: 'created',
        store_id: 2, // Different store
        order_items: [],
        payments: [],
      };

      jest.spyOn(prisma.orders, 'findUnique').mockResolvedValue(mockOrder);

      const result = await service.validateOrder(1, 1);

      expect(result.valid).toBe(false);
      expect(result.errors).toContain('Order does not belong to this store');
    });

    it('should reject a fully paid order with the typed conflict code', async () => {
      const mockOrder = {
        id: 1,
        state: 'created',
        store_id: 1,
        grand_total: 100.0,
        order_items: [
          {
            product_id: 1,
            product_name: 'Test Product',
            quantity: 1,
            unit_price: 100.0,
            total_price: 100.0,
          },
        ],
        payments: [
          {
            state: 'succeeded',
            amount: 100.0,
          },
        ],
      };

      jest.spyOn(prisma.orders, 'findUnique').mockResolvedValue(mockOrder);

      const result = await service.validateOrder(1, 1);

      expect(result.valid).toBe(false);
      expect(result.errorCode).toBe('ORD_PAY_ALREADY_PAID_001');
      expect(ErrorCodes.ORD_PAY_ALREADY_PAID_001.httpStatus).toBe(409);
      expect(result.errors).toContain('Order is already fully paid');
      expect(result.warnings).toBeUndefined();
    });

    it.each(['succeeded', 'captured'])(
      'should still allow a partial %s payment with a remaining balance',
      async (state) => {
        jest.spyOn(prisma.orders, 'findUnique').mockResolvedValue({
          id: 1,
          state: 'processing',
          store_id: 1,
          grand_total: 100,
          order_items: [{ product_name: 'Test Product', quantity: 1 }],
          payments: [{ state, amount: 40 }],
        });

        const result = await service.validateOrder(1, 1);

        expect(result.valid).toBe(true);
        expect(result.errorCode).toBeUndefined();
        expect(result.errors).toBeUndefined();
      },
    );

    it('should reject order with no items', async () => {
      const mockOrder = {
        id: 1,
        state: 'created',
        store_id: 1,
        order_items: [], // No items
        payments: [],
      };

      jest.spyOn(prisma.orders, 'findUnique').mockResolvedValue(mockOrder);

      const result = await service.validateOrder(1, 1);

      expect(result.valid).toBe(false);
      expect(result.errors).toContain('Order has no items');
    });
  });

  describe('validatePaymentMethod', () => {
    it('should validate enabled payment method', async () => {
      const mockPaymentMethod = {
        id: 1,
        store_id: 1,
        state: 'enabled',
        system_payment_method: {
          is_active: true,
        },
      };

      jest
        .spyOn(prisma.store_payment_methods, 'findFirst')
        .mockResolvedValue(mockPaymentMethod);

      const result = await service.validatePaymentMethod(1, 1);

      expect(result).toBe(true);
    });

    it('should reject disabled payment method', async () => {
      const mockPaymentMethod = {
        id: 1,
        store_id: 1,
        state: 'disabled',
      };

      jest
        .spyOn(prisma.store_payment_methods, 'findFirst')
        .mockResolvedValue(mockPaymentMethod);

      const result = await service.validatePaymentMethod(1, 1);

      expect(result).toBe(false);
    });

    it('should reject non-existent payment method', async () => {
      jest
        .spyOn(prisma.store_payment_methods, 'findFirst')
        .mockResolvedValue(null);

      const result = await service.validatePaymentMethod(999, 1);

      expect(result).toBe(false);
    });
  });

  describe('validatePaymentAmount', () => {
    it('should validate correct amount', async () => {
      const mockOrder = {
        id: 1,
        grand_total: 100.0,
        payments: [
          {
            state: 'succeeded',
            amount: 50.0,
          },
        ],
      };

      jest.spyOn(prisma.orders, 'findUnique').mockResolvedValue(mockOrder);

      const result = await service.validatePaymentAmount(50.0, 1);

      expect(result).toBe(true);
    });

    it('should reject amount exceeding remaining balance', async () => {
      const mockOrder = {
        id: 1,
        grand_total: 100.0,
        payments: [
          {
            state: 'succeeded',
            amount: 80.0,
          },
        ],
      };

      jest.spyOn(prisma.orders, 'findUnique').mockResolvedValue(mockOrder);

      const result = await service.validatePaymentAmount(30.0, 1); // 80 + 30 > 100

      expect(result).toBe(false);
    });

    it('QUI-576: la retención sufrida del pago cuenta como saldada (no queda saldo para cobrar otra vez)', async () => {
      const mockOrder = {
        id: 1,
        grand_total: 100000.0,
        payments: [
          { state: 'succeeded', amount: 97310.91, withheld_amount: 2689.09 },
        ],
      };

      jest.spyOn(prisma.orders, 'findUnique').mockResolvedValue(mockOrder as any);

      expect(await service.validatePaymentAmount(2689.09, 1)).toBe(false);
    });

    it('should reject zero amount', async () => {
      const mockOrder = {
        id: 1,
        grand_total: 100.0,
        payments: [],
      };

      jest.spyOn(prisma.orders, 'findUnique').mockResolvedValue(mockOrder);

      const result = await service.validatePaymentAmount(0, 1);

      expect(result).toBe(false);
    });

    it('should reject negative amount', async () => {
      const mockOrder = {
        id: 1,
        grand_total: 100.0,
        payments: [],
      };

      jest.spyOn(prisma.orders, 'findUnique').mockResolvedValue(mockOrder);

      const result = await service.validatePaymentAmount(-10, 1);

      expect(result).toBe(false);
    });
  });

  describe('validateCurrency', () => {
    it('should validate valid currency', async () => {
      const mockStore = {
        id: 1,
      };

      jest
        .spyOn(prisma.stores, 'findUnique')
        .mockResolvedValue(mockStore as any);

      const result = await service.validateCurrency('USD', 1);

      expect(result).toBe(true);
    });

    it('should reject empty currency', async () => {
      const mockStore = {
        id: 1,
      };

      jest
        .spyOn(prisma.stores, 'findUnique')
        .mockResolvedValue(mockStore as any);

      const result = await service.validateCurrency('', 1);

      expect(result).toBe(false);
    });

    it('should reject currency that is too long', async () => {
      const mockStore = {
        id: 1,
      };

      jest
        .spyOn(prisma.stores, 'findUnique')
        .mockResolvedValue(mockStore as any);

      const result = await service.validateCurrency('VERYLONGCURRENCY', 1);

      expect(result).toBe(false);
    });

    it('should handle non-existent store', async () => {
      jest.spyOn(prisma.stores, 'findUnique').mockResolvedValue(null);

      const result = await service.validateCurrency('USD', 999);

      expect(result).toBe(false);
    });
  });

  describe('validateCustomer', () => {
    it('should validate valid customer', async () => {
      const mockCustomer = {
        id: 1,
        organization_id: 1,
      };

      jest
        .spyOn(prisma.users, 'findFirst')
        .mockResolvedValue(mockCustomer as any);

      const result = await service.validateCustomer(1, 1);

      expect(result).toBe(true);
    });

    it('should reject customer from different organization', async () => {
      const mockCustomer = {
        id: 1,
        organization_id: 2, // Different organization
      };

      jest.spyOn(prisma.users, 'findFirst').mockResolvedValue(null);

      const result = await service.validateCustomer(1, 1);

      expect(result).toBe(false);
    });

    it('should reject non-existent customer', async () => {
      jest.spyOn(prisma.users, 'findFirst').mockResolvedValue(null);

      const result = await service.validateCustomer(999, 1);

      expect(result).toBe(false);
    });
  });

  it('QUI-1360: lo devuelto por un producto sin entregar no paga el resto de la orden', () => {
    const order = (payments: Array<[string, number]>, grand_total = 50000) => ({
      grand_total,
      payments: payments.map(([state, amount]) => ({ state, amount, withheld_amount: 0 })),
      refunds: [{
        state: 'completed', amount: 50000,
        refund_items: [{ refund_amount: 50000, tax_amount: 0, order_items: { cancelled_at: new Date() } }],
      }],
    });
    // 100.000 pagados, 50.000 devueltos antes de entregar: el total bajó a 50.000.
    expect(isOrderFullyPaid(order([['partially_refunded', 60000], ['succeeded', 40000]]))).toBe(true);
    // Anulado el cobro de 40.000 solo quedan 10.000 en la tienda.
    expect(isOrderFullyPaid(order([['partially_refunded', 60000], ['cancelled', 40000]]))).toBe(false);
  });

  describe('un cobro devuelto sin quitar productos', () => {
    const charge = (id: number, amount: number, state = 'succeeded') => ({ id, state, amount, withheld_amount: 0 });
    const back = (amount: number, extra = {}) => ({
      state: 'completed', amount, payment_id: 1, subtotal_refund: 0, tax_refund: 0, shipping_refund: 0, refund_items: [], ...extra,
    });
    const line = (amount: number, cancelled_at: Date | null) => ({
      payment_id: 1, refund_items: [{ refund_amount: amount, tax_amount: 0, order_items: { cancelled_at } }],
    });
    const sale = (payments: ReturnType<typeof charge>[], refunds: any[], extra = {}) =>
      ({ grand_total: 100000, tip_amount: 0, payments, refunds, ...extra });

    it.each([
      ['30.000 + 30.000 con uno devuelto', sale([charge(1, 30000), charge(2, 30000)], [back(30000)]), 30000, false],
      ['pagada y devuelta una parte', sale([charge(1, 100000)], [back(20000)]), 80000, false],
      ['pagada dos veces y devuelto el repetido', sale([charge(1, 100000), charge(2, 100000)], [back(100000)]), 100000, true],
      ['solo el envío', sale([charge(1, 100000)], [back(10000, { shipping_refund: 10000 })]), 100000, true],
      ['solo la propina', sale([charge(1, 100000)], [back(5000)], { tip_amount: 5000 }), 100000, true],
      ['productos ya entregados', sale([charge(1, 100000)], [back(40000, line(40000, null))]), 100000, true],
      ['producto que salió antes de entregarse', sale([charge(1, 140000)], [back(40000, line(40000, new Date()))]), 100000, true],
      // Límite 3 de #2090: 60.000 + 40.000, vuelven 50.000 en productos entregados y se anulan los 40.000.
      ['entregados por más de lo anulado', sale([charge(1, 60000, 'partially_refunded'), charge(2, 40000, 'cancelled')],
        [back(50000, line(50000, null))]), 60000, false],
      ['la devolución de un cobro ya anulado', sale([charge(1, 100000, 'cancelled'), charge(2, 100000)], [back(100000)]), 100000, true],
      ['una devolución que sigue en proceso', sale([charge(1, 100000)], [back(20000, { state: 'processing' })]), 100000, true],
    ])('%s', (_name, order, paid, fullyPaid) => {
      expect(getPaidTowardSale(order).toNumber()).toBe(paid);
      expect(isOrderFullyPaid(order)).toBe(fullyPaid);
    });
  });
});
