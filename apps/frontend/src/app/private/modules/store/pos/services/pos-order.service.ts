import { Injectable, signal } from '@angular/core';
import { Observable, of, throwError } from 'rxjs';
import { catchError, delay, map, tap } from 'rxjs/operators';
import { HttpClient } from '@angular/common/http';
import { toObservable } from '@angular/core/rxjs-interop';
import { environment } from '../../../../../../environments/environment';
import { StoreContextService } from '../../../../../core/services/store-context.service';
import {
  PosOrder,
  PosOrderStatus,
  PosPaymentStatus,
  CreatePosOrderRequest,
  UpdatePosOrderRequest,
  ProcessPaymentRequest,
  ProcessPaymentResponse,
  OrderSearchRequest,
  PaginatedOrdersResponse,
  OrderStats,
  OrderValidationError,
} from '../models/order.model';

// Re-export types for component usage
export type { ProcessPaymentRequest, PosOrder } from '../models/order.model';
import {
  CartItem,
  CartState,
  CartDiscount,
  fulfillmentModeForLine,
} from '../models/cart.model';
import {
  resolveLineUnits,
  resolveSaleUnitSnapshot,
} from '../utils/line-units.util';
import { PosCustomer } from '../models/customer.model';
import { PosCashRegisterService } from './pos-cash-register.service';
import { newBookingBlock } from './pos-station-booking.service';

/**
 * Frontend guard for CP-POS-CREAR-EDITAR-COBRAR-001 / ERR-01.
 *
 * Mirrors the backend `POS_CUSTOMER_REQUIRED_001` so the POS UI rejects
 * `customer_id=null` calls BEFORE the request leaves the browser. The backend
 * is still authoritative and re-checks the same policy via `require_customer_data`,
 * but failing locally saves a network round-trip and surfaces a typed message
 * (via `parseApiError` → `ERROR_MESSAGES[POS_CUSTOMER_REQUIRED_001]`) instead
 * of a generic Prisma/container string.
 *
 * Why a typed class (not a plain `Error`): downstream code can branch on
 * `error.name === 'PosCustomerRequiredError'` (or the `errorCode` field) to
 * focus the customer control, open the customer modal, etc., without parsing
 * free-form message strings.
 */
export class PosCustomerRequiredError extends Error {
  override readonly name = 'PosCustomerRequiredError';
  readonly errorCode = 'POS_CUSTOMER_REQUIRED_001';
  constructor(message?: string) {
    super(
      message ??
        'Selecciona o crea un cliente antes de guardar la orden.',
    );
  }
}

@Injectable({
  providedIn: 'root',
})
export class PosOrderService {
  private readonly apiUrl = environment.apiUrl;
  readonly orders = signal<PosOrder[]>([]);
  readonly loading = signal<boolean>(false);
  readonly currentOrder = signal<PosOrder | null>(null);

  constructor(
    private http: HttpClient,
    private storeContextService: StoreContextService,
    private posCashRegisterService: PosCashRegisterService,
  ) {
    this.initializeMockData();
  }

  // Observable getters
  get orders$(): Observable<PosOrder[]> {
    return toObservable(this.orders);
  }

  get loading$(): Observable<boolean> {
    return toObservable(this.loading);
  }

  get currentOrder$(): Observable<PosOrder | null> {
    return toObservable(this.currentOrder);
  }

  /**
   * Create order from cart state
   */
  createOrderFromCart(
    cartState: CartState,
    createdBy: string,
  ): Observable<PosOrder> {
    this.loading.set(true);

    // Validate cart state
    const validationErrors = this.validateCartForOrder(cartState);
    if (validationErrors.length > 0) {
      this.loading.set(false);
      return throwError(
        () => new Error(validationErrors.map((e) => e.message).join(', ')),
      );
    }

    // CP-POS-CREAR-EDITAR-COBRAR-001 / B.3 — never fabricate a customer.
    // The policy source is `settings.checkout.require_customer_data`; the
    // backend is authoritative, but failing here saves a round-trip and
    // surfaces the typed `POS_CUSTOMER_REQUIRED_001` code to the cashier.
    if (!cartState.customer || cartState.customer.id == null) {
      this.loading.set(false);
      return throwError(() => new PosCustomerRequiredError());
    }

    const activeSession = this.posCashRegisterService.getActiveSessionSnapshot();

    // Build POS payment request for credit sale (no payment). Customer is
    // guaranteed to be present by the guard above — no `|| 1` / synthetic
    // email fallbacks.
    const customer = cartState.customer;
    const posPaymentRequest = {
      customer_id: customer.id,
      customer_name: this.composeCustomerName(customer),
      customer_email: customer.email,
      customer_phone: customer.phone ?? '',
      store_id: this.getStoreId(),
      items: this.mapCartItemsForPos(cartState),
      subtotal: Number(cartState.summary.subtotal.toFixed(2)),
      tax_amount: Number(cartState.summary.taxAmount.toFixed(2)),
      discount_amount: Number(cartState.summary.discountAmount.toFixed(2)),
      promotion_ids: this.extractPromotionIds(cartState),
      total_amount: Number(cartState.summary.total.toFixed(2)),
      requires_payment: false,
      cash_register_session_id: activeSession?.id ?? undefined,
      seller_user_id: createdBy,
      notes: cartState.notes,
      update_inventory: true,
      coupon_id: this.extractCouponId(cartState),
      coupon_code: this.extractCouponCode(cartState),
    };

    // Call unified POS endpoint
    return this.http
      .post(`${this.apiUrl}/store/payments/pos`, posPaymentRequest)
      .pipe(
        map((response: any) => {
          if (response.success) {
            // If the response order is simplified, we might want to merge it with our request data
            // to have a complete local object until we refresh
            const fullOrder = {
              ...response.order,
              items: posPaymentRequest.items,
              customer_id: posPaymentRequest.customer_id,
              customer_name: posPaymentRequest.customer_name,
              subtotal_amount: posPaymentRequest.subtotal,
              tax_amount: posPaymentRequest.tax_amount,
              total_amount: posPaymentRequest.total_amount,
              created_at: new Date(),
              updated_at: new Date(),
            };
            return this.mapBackendOrderToPosOrder(fullOrder);
          } else {
            throw new Error(response.message || 'Error creating order');
          }
        }),
        tap((order) => {
          const currentOrders = this.orders();
          this.orders.set([order, ...currentOrders]);
          this.currentOrder.set(order);
          this.loading.set(false);
        }),
        catchError((error) => {
          this.loading.set(false);
          return throwError(() => error);
        }),
      );
  }

  /**
   * Create draft order
   */
  createDraftOrder(
    cartState: CartState,
    createdBy: string,
  ): Observable<PosOrder> {
    this.loading.set(true);

    const request: CreatePosOrderRequest = {
      customer: cartState.customer,
      items: cartState.items,
      summary: cartState.summary,
      discounts: cartState.appliedDiscounts,
      notes: cartState.notes,
      createdBy,
    };

    return of(request).pipe(
      delay(300),
      map((req) => this.createOrderFromRequest(req, 'draft')),
      tap((order) => {
        const currentOrders = this.orders();
        this.orders.set([order, ...currentOrders]);
        this.currentOrder.set(order);
        this.loading.set(false);
      }),
      catchError((error) => {
        this.loading.set(false);
        return throwError(() => error);
      }),
    );
  }

  /**
   * Update existing order
   */
  updateOrder(
    orderId: string,
    request: UpdatePosOrderRequest,
  ): Observable<PosOrder> {
    this.loading.set(true);

    return of({ orderId, request }).pipe(
      delay(400),
      map(({ orderId, request }) => this.updateOrderInternal(orderId, request)),
      tap((order) => {
        const currentOrders = this.orders();
        const orderIndex = currentOrders.findIndex((o) => o.id === orderId);
        if (orderIndex >= 0) {
          currentOrders[orderIndex] = order;
          this.orders.set([...currentOrders]);
        }
        if (this.currentOrder()?.id === orderId) {
          this.currentOrder.set(order);
        }
        this.loading.set(false);
      }),
      catchError((error) => {
        this.loading.set(false);
        return throwError(() => error);
      }),
    );
  }

  /**
   * Process payment for order (using unified POS endpoint)
   */
  processPayment(
    request: ProcessPaymentRequest,
  ): Observable<ProcessPaymentResponse> {
    this.loading.set(true);

    // CP-POS-CREAR-EDITAR-COBRAR-001 / B.3 — never fabricate a customer.
    // `ProcessPaymentRequest` may carry an optional `customer` for the
    // "pay an existing draft" flow; if it does, the backend requires a real
    // `customer_id`. Anonymous `|| 1` fallbacks are not allowed.
    if (!request.customer || request.customer.id == null) {
      this.loading.set(false);
      return throwError(() => new PosCustomerRequiredError());
    }

    const activeSession = this.posCashRegisterService.getActiveSessionSnapshot();

    // Build POS payment request for cash sale. Customer is guaranteed
    // non-null by the guard above.
    const customer = request.customer;
    const posPaymentRequest = {
      customer_id: customer.id,
      customer_name: this.composeCustomerName(customer),
      customer_email: customer.email,
      customer_phone: customer.phone ?? '',
      store_id: this.getStoreId(),
      items: (request.items || []).map((item) => ({
        product_id: parseInt(item.productId),
        product_name: item.productName,
        product_sku: item.productSku,
        quantity: item.quantity,
        unit_price: Number(item.unitPrice.toFixed(2)),
        total_price: Number(item.totalPrice.toFixed(2)),
        cost: item.cost,
        product_variant_id: (item as any).variant_id || null,
        variant_sku: (item as any).variant_sku || null,
        variant_attributes: (item as any).variant_attributes || null,
        weight: (item as any).weight || undefined,
        weight_unit: (item as any).weight_unit || undefined,
      })),
      subtotal: Number((request.subtotal || 0).toFixed(2)),
      tax_amount: Number((request.taxAmount || 0).toFixed(2)),
      discount_amount: Number((request.discountAmount || 0).toFixed(2)),
      promotion_ids: this.extractPromotionIdsFromDiscounts(
        (request as any).discounts,
      ),
      total_amount: Number(request.amount.toFixed(2)),
      requires_payment: true,
      store_payment_method_id: parseInt(request.paymentMethod.id),
      amount_received: request.cashReceived
        ? Number(request.cashReceived.toFixed(2))
        : undefined,
      payment_reference: request.reference,
      cash_register_session_id: activeSession?.id ?? undefined,
      seller_user_id: request.sellerUserId || 'current_user',
      notes: request.notes || '',
      update_inventory: true,
      coupon_id: (request as any).coupon_id,
      coupon_code: (request as any).coupon_code,
    };

    // Call unified POS endpoint
    return this.http
      .post(`${this.apiUrl}/store/payments/pos`, posPaymentRequest)
      .pipe(
        map((response: any) => {
          if (response.success) {
            // Reconstruct simplified order from response + request data
            const fullOrder = {
              ...response.order,
              items: posPaymentRequest.items,
              customer_id: posPaymentRequest.customer_id,
              customer_name: posPaymentRequest.customer_name,
              subtotal_amount: posPaymentRequest.subtotal,
              tax_amount: posPaymentRequest.tax_amount,
              total_amount: posPaymentRequest.total_amount,
              created_at: new Date(),
              updated_at: new Date(),
            };

            // Map backend payment to frontend model
            let mappedPayment: any = undefined;
            if (response.payment) {
              mappedPayment = {
                id: response.payment.id?.toString() || this.generatePaymentId(),
                paymentMethod: request.paymentMethod,
                amount: response.payment.amount,
                status: response.payment.status,
                transactionId: response.payment.transaction_id,
                createdAt: new Date(),
              };
            }

            return {
              success: true,
              payment: mappedPayment,
              order: this.mapBackendOrderToPosOrder(fullOrder),
              change: response.payment?.change,
              message: response.message,
            };
          } else {
            return {
              success: false,
              message: response.message || 'Error processing payment',
              errors: response.errors,
            };
          }
        }),
        tap((response) => {
          if (response.success && response.order) {
            const currentOrders = this.orders();
            this.orders.set([response.order, ...currentOrders]);
            this.currentOrder.set(response.order);
          }
          this.loading.set(false);
        }),
        catchError((error) => {
          this.loading.set(false);
          return throwError(() => error);
        }),
      );
  }

  /**
   * Map backend order to POS order format
   *
   * CP-POS-CREAR-EDITAR-COBRAR-001 / B.3 — backend never returns an order
   * without a customer (the customer gate runs at create time). If the wire
   * shape is malformed (defensive only) we keep the customer placeholder
   * fields empty rather than fabricate a name.
   */
  private mapBackendOrderToPosOrder(backendOrder: any): PosOrder {
    return {
      id: backendOrder.id.toString(),
      orderNumber: backendOrder.order_number,
      customer: {
        id: backendOrder.customer_id?.toString() || '0',
        first_name: backendOrder.customer_name || '',
        last_name: backendOrder.customer_name?.split(' ')[1] || '',
        name: backendOrder.customer_name || '',
        email: backendOrder.customer_email || '',
        phone: backendOrder.customer_phone || '',
        created_at: new Date(),
        updated_at: new Date(),
      },
      items:
        backendOrder.items?.map((item: any) => ({
          id: `ITEM_${item.product_id}`,
          productId: item.product_id.toString(),
          productName: item.product_name,
          productSku: item.product_sku,
          quantity: item.quantity,
          unitPrice: item.unit_price,
          totalPrice: item.total_price,
          cost: item.cost,
        })) || [],
      summary: {
        subtotal: backendOrder.subtotal_amount,
        discountAmount: backendOrder.discount_amount,
        taxAmount: backendOrder.tax_amount,
        total: backendOrder.total_amount,
        itemCount: backendOrder.items?.length || 0,
        totalItems:
          backendOrder.items?.reduce(
            (sum: number, item: any) => sum + item.quantity,
            0,
          ) || 0,
        profit: 0, // Will be calculated if needed
      },
      status: backendOrder.state,
      paymentStatus: backendOrder.payment_status,
      payments: [],
      notes: backendOrder.notes || '',
      createdAt: new Date(backendOrder.created_at),
      updatedAt: new Date(backendOrder.updated_at),
      createdBy: backendOrder.created_by,
      storeId: backendOrder.store_id?.toString(),
      organizationId: backendOrder.organization_id?.toString(),
    };
  }

  /**
   * Get order by ID
   */
  getOrderById(orderId: string): Observable<PosOrder | null> {
    const order = this.orders().find((o) => o.id === orderId);
    return of(order || null).pipe(delay(100));
  }

  /**
   * Get order by order number
   */
  getOrderByOrderNumber(orderNumber: string): Observable<PosOrder | null> {
    const order = this.orders().find((o) => o.orderNumber === orderNumber);
    return of(order || null).pipe(delay(100));
  }

  /**
   * Search orders
   */
  searchOrders(
    request: OrderSearchRequest = {},
  ): Observable<PaginatedOrdersResponse> {
    this.loading.set(true);

    const {
      query = '',
      status,
      paymentStatus,
      customerId,
      dateFrom,
      dateTo,
      limit = 20,
      offset = 0,
    } = request;

    return of(this.orders()).pipe(
      delay(300),
      map((orders) => {
        let filteredOrders = [...orders];

        // Filter by query
        if (query.trim()) {
          const searchTerm = query.toLowerCase().trim();
          filteredOrders = filteredOrders.filter(
            (order) =>
              order.orderNumber.toLowerCase().includes(searchTerm) ||
              (order.customer?.first_name + ' ' + order.customer?.last_name)
                .toLowerCase()
                .includes(searchTerm) ||
              order.customer?.email.toLowerCase().includes(searchTerm),
          );
        }

        // Filter by status
        if (status) {
          filteredOrders = filteredOrders.filter(
            (order) => order.status === status,
          );
        }

        // Filter by payment status
        if (paymentStatus) {
          filteredOrders = filteredOrders.filter(
            (order) => order.paymentStatus === paymentStatus,
          );
        }

        // Filter by customer
        if (customerId) {
          filteredOrders = filteredOrders.filter(
            (order) => order.customer?.id === parseInt(customerId),
          );
        }

        // Filter by date range
        if (dateFrom) {
          filteredOrders = filteredOrders.filter(
            (order) => order.createdAt >= dateFrom,
          );
        }
        if (dateTo) {
          filteredOrders = filteredOrders.filter(
            (order) => order.createdAt <= dateTo,
          );
        }

        // Sort
        if (request.sortBy) {
          filteredOrders.sort((a, b) => {
            let aValue: any;
            let bValue: any;

            if (request.sortBy === 'orderNumber') {
              aValue = parseInt(a.orderNumber.replace('ORD-', ''));
              bValue = parseInt(b.orderNumber.replace('ORD-', ''));
            } else if (request.sortBy === 'createdAt') {
              aValue = a.createdAt.getTime();
              bValue = b.createdAt.getTime();
            } else if (request.sortBy === 'total') {
              aValue = a.summary.total;
              bValue = b.summary.total;
            }

            if (request.sortOrder === 'desc') {
              return aValue > bValue ? -1 : aValue < bValue ? 1 : 0;
            } else {
              return aValue < bValue ? -1 : aValue > bValue ? 1 : 0;
            }
          });
        } else {
          // Default sort by creation date descending
          filteredOrders.sort(
            (a, b) => b.createdAt.getTime() - a.createdAt.getTime(),
          );
        }

        const total = filteredOrders.length;
        const paginatedOrders = filteredOrders.slice(offset, offset + limit);
        const hasMore = offset + limit < total;

        return {
          orders: paginatedOrders,
          total,
          limit,
          offset,
          hasMore,
        };
      }),
      tap(() => this.loading.set(false)),
      catchError((error) => {
        this.loading.set(false);
        return throwError(() => error);
      }),
    );
  }

  /**
   * Get order statistics
   */
  getOrderStats(dateFrom?: Date, dateTo?: Date): Observable<OrderStats> {
    return of(this.orders()).pipe(
      delay(200),
      map((orders) => {
        let filteredOrders = [...orders];

        if (dateFrom) {
          filteredOrders = filteredOrders.filter(
            (order) => order.createdAt >= dateFrom,
          );
        }
        if (dateTo) {
          filteredOrders = filteredOrders.filter(
            (order) => order.createdAt <= dateTo,
          );
        }

        const completedOrders = filteredOrders.filter(
          (order) => order.status === 'completed',
        );
        const totalRevenue = completedOrders.reduce(
          (sum, order) => sum + order.summary.total,
          0,
        );
        const averageOrderValue =
          completedOrders.length > 0
            ? totalRevenue / completedOrders.length
            : 0;

        // Orders by status
        const ordersByStatus = filteredOrders.reduce(
          (acc, order) => {
            acc[order.status] = (acc[order.status] || 0) + 1;
            return acc;
          },
          {} as Record<PosOrderStatus, number>,
        );

        // Payment methods
        const paymentMethods = completedOrders.reduce(
          (acc, order) => {
            order.payments.forEach((payment) => {
              if (payment.status === 'completed') {
                acc[payment.paymentMethod.name] =
                  (acc[payment.paymentMethod.name] || 0) + payment.amount;
              }
            });
            return acc;
          },
          {} as Record<string, number>,
        );

        // Top products
        const topProducts = filteredOrders
          .reduce(
            (acc, order) => {
              order.items.forEach((item) => {
                const existing = acc.find(
                  (p) => p.productId === item.productId,
                );
                if (existing) {
                  existing.quantity += item.quantity;
                  existing.revenue += item.totalPrice;
                } else {
                  acc.push({
                    productId: item.productId,
                    productName: item.productName,
                    quantity: item.quantity,
                    revenue: item.totalPrice,
                  });
                }
              });
              return acc;
            },
            [] as Array<{
              productId: string;
              productName: string;
              quantity: number;
              revenue: number;
            }>,
          )
          .sort((a, b) => b.revenue - a.revenue)
          .slice(0, 10);

        return {
          totalOrders: filteredOrders.length,
          totalRevenue,
          averageOrderValue,
          ordersByStatus,
          paymentMethods,
          topProducts,
        };
      }),
    );
  }

  /**
   * Cancel order
   */
  cancelOrder(orderId: string, reason?: string): Observable<PosOrder> {
    return this.updateOrder(orderId, {
      status: 'cancelled',
      notes: reason ? `Cancelado: ${reason}` : undefined,
    });
  }

  /**
   * Refund order
   */
  refundOrder(orderId: string, reason?: string): Observable<PosOrder> {
    return this.updateOrder(orderId, {
      status: 'refunded',
      notes: reason ? `Reembolsado: ${reason}` : undefined,
    });
  }

  /**
   * Set current order
   */
  setCurrentOrder(order: PosOrder | null): void {
    this.currentOrder.set(order);
  }

  /**
   * Clear current order
   */
  clearCurrentOrder(): void {
    this.currentOrder.set(null);
  }

  /**
   * Get current order value
   */
  getCurrentOrderValue(): PosOrder | null {
    return this.currentOrder();
  }

  /**
   * Validate cart for order creation
   */
  private validateCartForOrder(cartState: CartState): OrderValidationError[] {
    const errors: OrderValidationError[] = [];

    if (!cartState.items || cartState.items.length === 0) {
      errors.push({ field: 'items', message: 'El carrito está vacío' });
    }

    // Total 0 es válido cuando viene de descuentos (cupón 100 %): venta de $0
    // con impuesto 0. Solo un total negativo es inválido.
    if (cartState.summary.total < 0) {
      errors.push({ field: 'total', message: 'El total debe ser mayor a 0' });
    }

    return errors;
  }

  /**
   * Process create order
   */
  private processCreateOrder(request: CreatePosOrderRequest): PosOrder {
    const order = this.createOrderFromRequest(request, 'confirmed');
    order.completedAt = new Date();
    return order;
  }

  /**
   * Create order from request
   */
  private createOrderFromRequest(
    request: CreatePosOrderRequest,
    status: PosOrderStatus,
  ): PosOrder {
    const orderItems = request.items.map((item) => ({
      id: this.generateOrderItemId(),
      productId: item.product.id,
      productName: item.product.name,
      productSku: item.product.sku,
      quantity: item.quantity,
      unitPrice: item.unitPrice,
      totalPrice: item.totalPrice,
      cost: item.product.cost,
      notes: item.notes,
      discounts:
        item.discounts?.map((discount) => ({
          id: this.generateDiscountId(),
          type: discount.type,
          value: discount.value,
          description: discount.description,
          amount: discount.amount,
        })) || [],
    }));

    const profit = orderItems.reduce((sum, item) => {
      const itemProfit = (item.unitPrice - (item.cost || 0)) * item.quantity;
      return sum + itemProfit;
    }, 0);

    return {
      id: this.generateOrderId(),
      orderNumber: this.generateOrderNumber(),
      customer: request.customer,
      items: orderItems,
      summary: {
        ...request.summary,
        profit,
      },
      status,
      paymentStatus: status === 'confirmed' ? 'pending' : 'pending',
      payments: [],
      notes: request.notes,
      createdAt: new Date(),
      updatedAt: new Date(),
      completedAt: status === 'confirmed' ? new Date() : undefined,
      createdBy: request.createdBy,
      storeId: request.storeId || 'store_001',
      organizationId: request.organizationId || 'org_001',
    };
  }

  /**
   * Process payment request
   */
  private processPaymentRequest(
    request: ProcessPaymentRequest,
  ): ProcessPaymentResponse {
    const order = this.orders().find((o) => o.id === request.orderId);
    if (!order) {
      return {
        success: false,
        message: 'Orden no encontrada',
      };
    }

    const payment = {
      id: this.generatePaymentId(),
      paymentMethod: request.paymentMethod,
      amount: request.amount,
      status: 'completed' as const,
      transactionId: this.generateTransactionId(),
      reference: request.reference,
      details:
        request.paymentMethod.type === 'cash'
          ? {
              amountReceived: request.cashReceived || request.amount,
              change: (request.cashReceived || request.amount) - request.amount,
            }
          : undefined,
      createdAt: new Date(),
      processedAt: new Date(),
    };

    return {
      success: true,
      payment,
      message: 'Pago procesado correctamente',
      change:
        request.paymentMethod.type === 'cash' && request.cashReceived
          ? request.cashReceived - request.amount
          : undefined,
    };
  }

  /**
   * Update order payment status
   */
  private updateOrderPaymentStatus(orderId: string, payment: any): void {
    const currentOrders = this.orders();
    const orderIndex = currentOrders.findIndex((o) => o.id === orderId);

    if (orderIndex >= 0) {
      const order = currentOrders[orderIndex];
      const updatedPayments = [...order.payments, payment];
      const totalPaid = updatedPayments
        .filter((p) => p.status === 'completed')
        .reduce((sum, p) => sum + p.amount, 0);

      let paymentStatus: PosPaymentStatus = 'pending';
      if (totalPaid >= order.summary.total) {
        paymentStatus = totalPaid > order.summary.total ? 'overpaid' : 'paid';
      } else if (totalPaid > 0) {
        paymentStatus = 'partial';
      }

      const updatedOrder = {
        ...order,
        payments: updatedPayments,
        paymentStatus,
        updatedAt: new Date(),
      };

      currentOrders[orderIndex] = updatedOrder;
      this.orders.set([...currentOrders]);

      if (this.currentOrder()?.id === orderId) {
        this.currentOrder.set(updatedOrder);
      }
    }
  }

  /**
   * Initialize mock data
   */
  private initializeMockData(): void {
    const mockOrders: PosOrder[] = [
      {
        id: 'ORDER_001',
        orderNumber: 'ORD-2024-001',
        customer: {
          id: 1,
          email: 'juan.perez@email.com',
          first_name: 'Juan',
          last_name: 'Pérez',
          phone: '+5491123456789',
          document_type: 'dni',
          document_number: '12345678',
          created_at: new Date('2024-01-15'),
          updated_at: new Date('2024-01-15'),
        },
        items: [
          {
            id: 'ITEM_001',
            productId: '1',
            productName: 'Laptop Dell Inspiron 15',
            productSku: 'LAP-DEL-001',
            quantity: 1,
            unitPrice: 899.99,
            totalPrice: 899.99,
            cost: 650,
          },
        ],
        summary: {
          subtotal: 899.99,
          discountAmount: 0,
          taxAmount: 188.9979,
          total: 1088.9879,
          itemCount: 1,
          totalItems: 1,
          profit: 249.99,
        },
        status: 'completed',
        paymentStatus: 'paid',
        payments: [
          {
            id: 'PAY_001',
            paymentMethod: {
              id: 'card',
              name: 'Tarjeta de Crédito/Débito',
              type: 'card',
              icon: 'credit-card',
              enabled: true,
            },
            amount: 1088.99,
            status: 'completed',
            transactionId: 'TXN_001',
            reference: '1234',
            createdAt: new Date('2024-01-15'),
            processedAt: new Date('2024-01-15'),
          },
        ],
        notes: '',
        createdAt: new Date('2024-01-15T10:30:00'),
        updatedAt: new Date('2024-01-15T10:35:00'),
        completedAt: new Date('2024-01-15T10:35:00'),
        createdBy: 'user_001',
        storeId: 'store_001',
        organizationId: 'org_001',
      },
    ];

    this.orders.set(mockOrders);
  }

  /**
   * Update order internal
   */
  private updateOrderInternal(
    orderId: string,
    request: UpdatePosOrderRequest,
  ): PosOrder {
    const currentOrders = this.orders();
    const orderIndex = currentOrders.findIndex((o) => o.id === orderId);

    if (orderIndex === -1) {
      throw new Error('Order not found');
    }

    const order = currentOrders[orderIndex];
    const updatedOrder: PosOrder = {
      ...order,
      customer:
        request.customer !== undefined ? request.customer : order.customer,
      notes: request.notes !== undefined ? request.notes : order.notes,
      status: request.status !== undefined ? request.status : order.status,
      updatedAt: new Date(),
    };

    return updatedOrder;
  }

  /**
   * Generate unique order ID
   */
  private generateOrderId(): string {
    return 'ORDER_' + Date.now() + '_' + Math.random().toString(36).slice(2, 9);
  }

  /**
   * Generate order number
   */
  private generateOrderNumber(): string {
    const date = new Date();
    const year = date.getFullYear();
    const sequence = Math.floor(Math.random() * 9999) + 1;
    return `ORD-${year}-${sequence.toString().padStart(3, '0')}`;
  }

  /**
   * Generate order item ID
   */
  private generateOrderItemId(): string {
    return 'OITEM_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
  }

  /**
   * Generate discount ID
   */
  private generateDiscountId(): string {
    return 'ODISC_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
  }

  /**
   * Generate payment ID
   */
  private generatePaymentId(): string {
    return 'PAY_' + Date.now() + '_' + Math.random().toString(36).slice(2, 9);
  }

  /**
   * Generate transaction ID
   */
  private generateTransactionId(): string {
    return (
      'TXN_' +
      Date.now() +
      '_' +
      Math.random().toString(36).slice(2, 11).toUpperCase()
    );
  }

  /**
   * Get current store ID
   */
  /**
   * Update order items for an existing order (edit mode)
   */
  updateOrderItems(orderId: string, cartState: CartState): Observable<any> {
    const dto = {
      items: this.mapCartItemsForPos(cartState),
      subtotal: Number(cartState.summary.subtotal.toFixed(2)),
      tax_amount: Number(cartState.summary.taxAmount.toFixed(2)),
      discount_amount: Number(cartState.summary.discountAmount.toFixed(2)),
      total_amount: Number(cartState.summary.total.toFixed(2)),
    };

    return this.http.put(`${this.apiUrl}/store/orders/${orderId}/items`, dto).pipe(
      map((response: any) => response.data || response),
      catchError((error) => {
        return throwError(() => new Error(error?.error?.message || 'Error updating order items'));
      }),
    );
  }

  private calculateItemTaxRate(item: any): number | undefined {
    const product = item.product;
    if (!product?.tax_assignments?.length) return undefined;
    // Tax rates are stored as decimals in DB (e.g., 0.19 for 19%) — do NOT divide by 100
    const rateSum = product.tax_assignments.reduce((sum: number, assignment: any) => {
      const assignmentRate = assignment.tax_categories?.tax_rates?.reduce(
        (rSum: number, tr: any) => rSum + parseFloat(tr.rate || '0'),
        0,
      ) || 0;
      return sum + assignmentRate;
    }, 0);
    return rateSum || undefined;
  }

  private getStoreId(): number {
    return this.storeContextService.getStoreIdOrThrow();
  }

  /**
   * Compose a customer full name without inventing one when parts are missing.
   * `PosCustomer.name` is the legacy single-string alias; prefer it when set,
   * otherwise join `first_name` + `last_name` with a single space and trim.
   */
  private composeCustomerName(customer: PosCustomer): string {
    if (customer.name && customer.name.trim()) {
      return customer.name.trim();
    }
    const first = customer.first_name?.trim() ?? '';
    const last = customer.last_name?.trim() ?? '';
    const joined = `${first} ${last}`.trim();
    return joined;
  }

  private mapCartItemsForPos(cartState: CartState): any[] {
    // QUI-1089 — the schedule of a service line travels with the order
    // creation (`booking`); an order in progress gets it through `PUT /items`.
    const carriesBookings = cartState.linkedOrderId == null;
    return cartState.items.map((item) => {
      const mapped = this.mapCartItemForPos(item);
      const booking = carriesBookings ? newBookingBlock(item) : undefined;
      return booking ? { ...mapped, booking } : mapped;
    });
  }

  private mapCartItemForPos(item: CartItem): any {
    const isCustomItem =
      item.itemType === 'custom' || item.product.id.startsWith('custom-');
    // QUI-648 — un solo multiplicador para peso legado, presentación y precio
    // por N unidades. Con escala 1 devuelve la cantidad, como siempre.
    const lineUnits = resolveLineUnits(item);
    const categoryIds = this.getProductCategoryIds(item);
    return {
      item_type: isCustomItem ? 'custom' : 'product',
      product_id: isCustomItem ? null : parseInt(item.product.id, 10),
      category_id: isCustomItem ? undefined : categoryIds[0],
      category_ids: isCustomItem ? undefined : categoryIds,
      product_name: item.product.name,
      description: item.description || item.product.description || undefined,
      // QUI-787 — la nota por línea viaja al campo `notes` del
      // `CreateOrderItemDto` (no se concatena a `description`, que es público
      // y NO se propaga al KDS). Trim para evitar whitespace-only.
      notes: item.notes?.trim() || undefined,
      product_sku: isCustomItem ? undefined : item.product.sku,
      quantity: item.quantity,
      unit_price: Number(item.unitPrice.toFixed(2)),
      // QUI-1158 / F-218 — igual que `pos-payment.service.ts`: `final_unit_price`
      // viaja SOLO con edición real del cajero (`isPriceOverridden`) o ítem custom.
      ...((item.isPriceOverridden === true || isCustomItem) && {
        final_unit_price: Number(item.finalPrice.toFixed(2)),
      }),
      total_price: Number((item.finalPrice * lineUnits).toFixed(2)),
      // QUI-999 — keep the cashier's destination when editing an order, only
      // for choosable lines; otherwise the server keeps the persisted one.
      ...(!isCustomItem &&
        fulfillmentModeForLine(item) === 'choose' && {
          fulfillment_destination: item.fulfillmentChoice ?? 'stock',
        }),
      tax_rate: item.taxRate ?? this.calculateItemTaxRate(item),
      tax_amount_item:
        item.taxAmount > 0 && lineUnits > 0
          ? Number((item.taxAmount / lineUnits).toFixed(2))
          : undefined,
      tax_category_id: item.taxCategoryId || undefined,
      cost: isCustomItem ? undefined : item.product.cost,
      product_variant_id: isCustomItem ? null : item.variant_id || null,
      variant_sku: isCustomItem ? null : item.variant_sku || null,
      variant_attributes: isCustomItem ? null : item.variant_attributes || null,
      weight: item.weight || undefined,
      weight_unit: item.weight_unit || undefined,
      ...(isCustomItem ? {} : resolveSaleUnitSnapshot(item)),
      price_override_reason: item.isPriceOverridden
        ? item.priceOverrideReason
        : undefined,
      // Multi-tarifa (Phase 5) — backend uses this to snapshot tier on the
      // resulting order_items row. Null/undefined means "default cascade".
      applied_price_tier_id: isCustomItem
        ? undefined
        : item.applied_price_tier_id ?? undefined,
      // QUI-431 — serials for serialized products. `serial_ids` are existing
      // pool rows; `serial_numbers` are free-text the backend resolves/creates.
      // Both are ignored by the backend for non-serialized products.
      serial_ids:
        !isCustomItem && item.serial_ids?.length ? item.serial_ids : undefined,
      serial_numbers:
        !isCustomItem && item.serial_numbers?.length
          ? item.serial_numbers
          : undefined,
    };
  }

  private getProductCategoryIds(item: CartItem): number[] {
    const product = item.product as any;
    const rawCategoryIds = Array.isArray(product.category_ids)
      ? product.category_ids
      : product.category_id
        ? [product.category_id]
        : [];

    return rawCategoryIds
      .map((categoryId: string | number) => Number(categoryId))
      .filter((categoryId: number) => Number.isFinite(categoryId));
  }

  private extractCouponId(cartState: CartState): number | undefined {
    return cartState.appliedCoupon?.id;
  }

  private extractCouponCode(cartState: CartState): string | undefined {
    return cartState.appliedCoupon?.code;
  }

  private extractPromotionIds(cartState: CartState): number[] {
    return this.extractPromotionIdsFromDiscounts(cartState.appliedDiscounts);
  }

  private extractPromotionIdsFromDiscounts(
    discounts?: CartDiscount[],
  ): number[] {
    return (discounts || [])
      .filter((discount) => discount.promotion_id && !discount.coupon_id)
      .map((discount) => Number(discount.promotion_id))
      .filter((promotionId) => Number.isFinite(promotionId));
  }
}
