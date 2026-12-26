import { Test, TestingModule } from '@nestjs/testing';
import { OrdersController } from './orders.controller';
import { OrdersService } from './orders.service';
import { PurchaseOrdersService } from './purchase-orders/purchase-orders.service';
import { ReturnOrdersService } from './return-orders/return-orders.service';
import { OrderEtaService } from './services/order-eta.service';
import { SettingsService } from '../settings/settings.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { EcommercePrismaService } from '../../../prisma/services/ecommerce-prisma.service';
import { NotificationsSseService } from '../notifications/notifications-sse.service';
import { OrderShippingTaxRepairService } from './services/order-shipping-tax-repair.service';
import { ResponseService } from '@common/responses/response.service';
import { CreateOrderDto, UpdateOrderDto, OrderQueryDto } from './dto';
import { order_state_enum } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { Subject } from 'rxjs';
import { RequestContextService } from '@common/context/request-context.service';

describe('OrdersController', () => {
  let controller: OrdersController;
  let ordersService: OrdersService;
  let responseService: ResponseService;

  const mockOrdersService = {
    findAll: jest.fn(),
    listPaymentMethods: jest.fn(),
    create: jest.fn(),
    findOne: jest.fn(),
    update: jest.fn(),
    remove: jest.fn(),
  };

  const mockResponseService = {
    success: jest.fn(),
    created: jest.fn(),
    updated: jest.fn(),
    deleted: jest.fn(),
    error: jest.fn(),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      controllers: [OrdersController],
      providers: [
        {
          provide: OrdersService,
          useValue: mockOrdersService,
        },
        {
          provide: ResponseService,
          useValue: mockResponseService,
        },
        // El controller fue creciendo en dependencias y este spec quedó con las
        // dos originales: fallaba con "Nest can't resolve dependencies of the
        // OrdersController" desde que se le inyectó PurchaseOrdersService, sin
        // relación con lo que probaba. Los stubs quedan vacíos a propósito: los
        // tests de acá sólo ejercitan las rutas que pasan por OrdersService.
        { provide: PurchaseOrdersService, useValue: {} },
        // `ReturnOrdersService` entró al constructor junto con el `@Get
        // ('return-orders')` que se declara antes que `@Get(':id')` para que el
        // `ParseIntPipe` deje de responder 400 al listado de devoluciones.
        { provide: ReturnOrdersService, useValue: {} },
        { provide: OrderEtaService, useValue: {} },
        { provide: SettingsService, useValue: {} },
        { provide: StorePrismaService, useValue: {} },
        { provide: EcommercePrismaService, useValue: {} },
        // F-164 — `NotificationsSseService` entró al constructor (índice 8)
        // con `3aa1960ed` (@Sse('orders/stream')) y este spec nunca recibió
        // el provider: Nest fallaba en `Test.createTestingModule` antes de
        // correr un solo test. Stub vacío: ningún test de este archivo
        // ejercita el stream SSE.
        { provide: NotificationsSseService, useValue: {} },
        // El controller inyecta OrderShippingTaxRepairService desde el paso
        // de reparación del impuesto del envío; ningún test de este archivo
        // lo ejercita.
        { provide: OrderShippingTaxRepairService, useValue: {} },
      ],
    }).compile();

    controller = module.get<OrdersController>(OrdersController);
    ordersService = module.get<OrdersService>(OrdersService);
    responseService = module.get<ResponseService>(ResponseService);

    // Reset all mocks
    jest.clearAllMocks();
  });

  afterEach(() => jest.restoreAllMocks());

  it('«export» se declara antes que «:id» para no caer en ParseIntPipe', () => {
    const routes = Object.getOwnPropertyNames(OrdersController.prototype)
      .map((name) => Reflect.getMetadata('path', (OrdersController.prototype as any)[name]))
      .filter(Boolean);
    expect(routes).toContain('export');
    expect(routes.indexOf('export')).toBeLessThan(routes.indexOf(':id'));
  });

  describe('findAll', () => {
    it('should return paginated orders successfully', async () => {
      const query: OrderQueryDto = { page: 1, limit: 10 };
      const ordersData = {
        data: [
          {
            id: 1,
            order_number: 'ORD001',
            state: order_state_enum.created,
            stores: { id: 1, name: 'Store 1', store_code: 'S001' },
            order_items: [{ id: 1, product_name: 'Product 1', quantity: 1 }],
          },
        ],
        pagination: { total: 1, page: 1, limit: 10, totalPages: 1 },
      };

      const successResponse = {
        success: true as const,
        data: ordersData,
        message: 'Órdenes obtenidas exitosamente',
      };

      mockOrdersService.findAll.mockResolvedValue(ordersData);
      mockResponseService.success.mockReturnValue(successResponse);

      const result = await controller.findAll(query);

      expect(result).toEqual(successResponse);
      expect(mockOrdersService.findAll).toHaveBeenCalledWith(query);
      expect(mockResponseService.success).toHaveBeenCalledWith(
        ordersData,
        'Órdenes obtenidas exitosamente',
      );
    });

    it('should handle errors when fetching orders', async () => {
      const query: OrderQueryDto = {};
      const error = new Error('Database error');

      const errorResponse = {
        success: false as const,
        message: 'Error al obtener las órdenes',
        error: 'Database error',
        statusCode: 400,
        timestamp: '2024-01-01T00:00:00.000Z',
      };

      mockOrdersService.findAll.mockRejectedValue(error);
      mockResponseService.error.mockReturnValue(errorResponse);

      const result = await controller.findAll(query);

      expect(result).toEqual(errorResponse);
      expect(mockOrdersService.findAll).toHaveBeenCalledWith(query);
      // El controlador pasa `error.message || '<texto por defecto>'`: prefiere
      // el mensaje real del servicio y sólo cae al texto genérico cuando el
      // error no trae ninguno. Estas aserciones esperaban el texto genérico
      // aunque el doble rechaza con un mensaje — nunca se ejecutaron porque la
      // suite entera no compilaba (faltaba el doble de `ReturnOrdersService`).
      expect(mockResponseService.error).toHaveBeenCalledWith(
        'Database error',
        'Database error',
        400,
      );
    });
  });

  it('R10 expone catálogo mínimo en ruta estática bajo lectura de órdenes', async () => {
    const methods = [{ id: 17, display_name: 'Transferencia' }];
    mockOrdersService.listPaymentMethods.mockResolvedValueOnce(methods);
    mockResponseService.success.mockReturnValueOnce({ data: methods });

    expect(await controller.listPaymentMethods()).toEqual({ data: methods });
    expect(mockResponseService.success).toHaveBeenCalledWith(
      methods, 'Métodos de pago obtenidos exitosamente',
    );
    expect(Reflect.getMetadata('path', controller.listPaymentMethods)).toBe('payment-methods');
  });

  it('sanitizes KDS ticket payloads on the orders stream', () => {
    const subject = new Subject<any>();
    const getOrCreate = jest.fn().mockReturnValue(subject);
    (controller as any).sseService = { getOrCreate };
    const contextSpy = jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      store_id: 7, is_super_admin: false, is_owner: false,
    } as any);
    const req = { on: jest.fn() } as any;
    const events: any[] = [];
    const subscription = controller.stream(req).subscribe((event) => {
      events.push(JSON.parse(event.data as string));
    });
    subject.next({
      type: 'ticket.created', ts: 1791280800000,
      ticket: {
        order_id: 42, notes: 'secret note', customer: { name: 'Secret' },
        items: [{ product_name: 'Secret dish' }], private_field: 'secret',
      },
    });
    subject.next({ type: 'ticket.created', ticket: { order_id: '42', notes: 'bad id' } });
    subject.next({ type: 'ticket.unknown', ticket: { order_id: 43 } });
    expect(events).toEqual([{
      type: 'ticket.created',
      ticket: { order_id: 42 },
      ts: 1791280800000,
    }]);
    expect(JSON.stringify(events)).not.toContain('secret');
    expect(getOrCreate).toHaveBeenCalledWith(7);
    subscription.unsubscribe();
    subject.complete();
    contextSpy.mockRestore();
  });

  describe('create', () => {
    it('should create an order successfully', async () => {
      const createOrderDto: CreateOrderDto = {
        customer_id: 1,
        store_id: 1,
        order_number: 'ORD001',
        state: order_state_enum.created,
        subtotal: 100.0,
        tax_amount: 10.0,
        shipping_cost: 5.0,
        discount_amount: 0.0,
        total_amount: 115.0,
        currency: 'USD',
        billing_address_id: 1,
        shipping_address_id: 2,
        internal_notes: 'Test order',
        items: [
          {
            product_id: 1,
            product_variant_id: 1,
            product_name: 'Test Product',
            variant_sku: 'TP001',
            variant_attributes: '{"color": "red", "size": "M"}',
            quantity: 2,
            unit_price: 50.0,
            total_price: 100.0,
            tax_rate: 0.1,
            tax_amount_item: 10.0,
          },
        ],
      };

      const user = { id: 1, organization_id: 1 };
      const createdOrder = {
        id: 1,
        ...createOrderDto,
        shipping_address_snapshot: null,
        billing_address_snapshot: null,
        subtotal_amount: 100.0,
        grand_total: 115.0,
        placed_at: null,
        completed_at: null,
        created_at: new Date('2024-01-01T00:00:00.000Z'),
        updated_at: new Date('2024-01-01T00:00:00.000Z'),
        stores: { id: 1, name: 'Store 1', store_code: 'S001' },
        order_items: [
          {
            id: 1,
            ...createOrderDto.items[0],
            products: { id: 1, name: 'Test Product' },
            product_variants: { id: 1, sku: 'TP001' },
          },
        ],
      };

      const createdResponse = {
        success: true as const,
        data: createdOrder,
        message: 'Orden creada exitosamente',
      };

      mockOrdersService.create.mockResolvedValue(createdOrder);
      mockResponseService.created.mockReturnValue(createdResponse);

      const result = await controller.create(createOrderDto, { user } as any);

      expect(result).toMatchObject(createdResponse);
      // QUI-1158 r2: `POST /store/orders` checks a declared edited price.
      expect(mockOrdersService.create).toHaveBeenCalledWith(
        createOrderDto,
        user,
        { enforcePriceOverridePermission: true },
      );
      expect(mockResponseService.created).toHaveBeenCalledWith(
        createdOrder,
        'Orden creada exitosamente',
      );
    });

    it('should handle errors when creating order', async () => {
      const createOrderDto: CreateOrderDto = {
        customer_id: 1,
        store_id: 1,
        subtotal: 100.0,
        total_amount: 100.0,
        items: [],
      };

      const user = { id: 1, organization_id: 1 };
      const error = new Error('Customer not found');

      const errorResponse = {
        success: false as const,
        message: 'Error al crear la orden',
        error: 'Customer not found',
        statusCode: 400,
        timestamp: '2024-01-01T00:00:00.000Z',
      };

      mockOrdersService.create.mockRejectedValue(error);
      mockResponseService.error.mockReturnValue(errorResponse);

      const result = await controller.create(createOrderDto, { user } as any);

      expect(result).toEqual(errorResponse);
      // QUI-1158 r2: `POST /store/orders` checks a declared edited price.
      expect(mockOrdersService.create).toHaveBeenCalledWith(
        createOrderDto,
        user,
        { enforcePriceOverridePermission: true },
      );
      expect(mockResponseService.error).toHaveBeenCalledWith(
        'Customer not found',
        'Customer not found',
        400,
      );
    });
  });

  describe('findOne', () => {
    it('should return order by id successfully', async () => {
      const orderId = 1;
      const order = {
        id: 1,
        order_number: 'ORD001',
        state: order_state_enum.created,
        stores: { id: 1, name: 'Store 1', store_code: 'S001' },
        order_items: [
          {
            id: 1,
            product_name: 'Product 1',
            products: { id: 1, name: 'Product 1' },
            product_variants: { id: 1, sku: 'P001' },
          },
        ],
      };

      const successResponse = {
        success: true as const,
        data: order,
        message: 'Orden obtenida exitosamente',
      };

      mockOrdersService.findOne.mockResolvedValue(order);
      mockResponseService.success.mockReturnValue(successResponse);

      const result = await controller.findOne(orderId);

      expect(result).toEqual(successResponse);
      expect(mockOrdersService.findOne).toHaveBeenCalledWith(orderId);
      expect(mockResponseService.success).toHaveBeenCalledWith(
        order,
        'Orden obtenida exitosamente',
      );
    });

    it('propagates a typed not-found error so the HTTP filter returns 404', async () => {
      const orderId = 999;
      const error = new VendixHttpException(ErrorCodes.ORD_FIND_001);
      mockOrdersService.findOne.mockRejectedValue(error);
      await expect(controller.findOne(orderId)).rejects.toBe(error);
      expect(mockOrdersService.findOne).toHaveBeenCalledWith(orderId);
      expect(mockResponseService.error).not.toHaveBeenCalled();
    });

    it('propagates unexpected failures for generic 500 handling by the HTTP filter', async () => {
      const error = new Error('Internal Prisma details');
      mockOrdersService.findOne.mockRejectedValue(error);
      await expect(controller.findOne(999)).rejects.toBe(error);
      expect(mockResponseService.error).not.toHaveBeenCalled();
    });
  });

  describe('update', () => {
    it('should update order successfully', async () => {
      const orderId = 1;
      const updateOrderDto: UpdateOrderDto = {
        internal_notes: 'Updated notes',
      };

      const updatedOrder = {
        id: 1,
        order_number: 'ORD001',
        state: order_state_enum.created,
        internal_notes: 'Updated notes',
      };

      const updatedResponse = {
        success: true as const,
        data: updatedOrder,
        message: 'Orden actualizada exitosamente',
      };

      mockOrdersService.update.mockResolvedValue(updatedOrder);
      mockResponseService.updated.mockReturnValue(updatedResponse);

      const result = await controller.update(orderId, updateOrderDto);

      expect(result).toEqual(updatedResponse);
      expect(mockOrdersService.update).toHaveBeenCalledWith(
        orderId,
        updateOrderDto,
      );
      expect(mockResponseService.updated).toHaveBeenCalledWith(
        updatedOrder,
        'Orden actualizada exitosamente',
      );
    });

    it('should handle errors when updating order', async () => {
      const orderId = 999;
      const updateOrderDto: UpdateOrderDto = {
        internal_notes: 'Updated notes',
      };

      const error = new Error('Order not found');

      const errorResponse = {
        success: false as const,
        message: 'Error al actualizar la orden',
        error: 'Order not found',
        statusCode: 400,
        timestamp: '2024-01-01T00:00:00.000Z',
      };

      mockOrdersService.update.mockRejectedValue(error);
      mockResponseService.error.mockReturnValue(errorResponse);

      const result = await controller.update(orderId, updateOrderDto);

      expect(result).toEqual(errorResponse);
      expect(mockOrdersService.update).toHaveBeenCalledWith(
        orderId,
        updateOrderDto,
      );
      expect(mockResponseService.error).toHaveBeenCalledWith(
        'Order not found',
        'Order not found',
        400,
      );
    });

    it('propaga el error tipado de motivo para que el filtro responda HTTP 400', async () => {
      const error = new VendixHttpException(
        ErrorCodes.ORD_DELIVERED_REVERSAL_REASON_REQUIRED_001,
      );
      mockOrdersService.update.mockRejectedValue(error);
      await expect(controller.update(1, { state: order_state_enum.processing } as UpdateOrderDto))
        .rejects.toBe(error);
      expect(mockResponseService.error).not.toHaveBeenCalled();
    });

    it('propaga errores inesperados al cancelar para que el filtro responda HTTP 500', async () => {
      const error = new Error('unexpected cancellation failure');
      mockOrdersService.update.mockRejectedValue(error);

      await expect(
        controller.update(1, { state: 'cancelled' } as UpdateOrderDto),
      ).rejects.toBe(error);
      expect(mockResponseService.error).not.toHaveBeenCalled();
    });

    it('mantiene el contrato anterior ante errores inesperados de otros PATCH', async () => {
      const errorResponse = { success: false, statusCode: 400 };
      mockOrdersService.update.mockRejectedValue(new Error('notes failure'));
      mockResponseService.error.mockReturnValue(errorResponse);

      await expect(
        controller.update(1, { internal_notes: 'note' } as UpdateOrderDto),
      ).resolves.toBe(errorResponse);
      expect(mockResponseService.error).toHaveBeenCalledWith(
        'notes failure',
        'notes failure',
        400,
      );
    });
  });

  describe('remove', () => {
    it('should delete order successfully', async () => {
      const orderId = 1;

      const deletedResponse = {
        success: true as const,
        data: null,
        message: 'Orden eliminada exitosamente',
      };

      mockOrdersService.remove.mockResolvedValue(undefined);
      mockResponseService.deleted.mockReturnValue(deletedResponse);

      const result = await controller.remove(orderId);

      expect(result).toEqual(deletedResponse);
      expect(mockOrdersService.remove).toHaveBeenCalledWith(orderId);
      expect(mockResponseService.deleted).toHaveBeenCalledWith(
        'Orden eliminada exitosamente',
      );
    });

    it('propagates typed delete rejection so the exception filter preserves HTTP status/details', async () => {
      const orderId = 999;
      const error = new VendixHttpException(
        ErrorCodes.ORD_VALIDATE_001,
        'Cannot delete an order with financial records',
        { state: 'finished', reason: 'financial_evidence' },
      );

      mockOrdersService.remove.mockRejectedValue(error);
      await expect(controller.remove(orderId)).rejects.toBe(error);
      expect(mockOrdersService.remove).toHaveBeenCalledWith(orderId);
      expect(mockResponseService.error).not.toHaveBeenCalled();
      expect(mockResponseService.deleted).not.toHaveBeenCalled();
    });
  });
});
