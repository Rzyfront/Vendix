import { NotFoundException } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { readBackLine, withUnconfirmedNotice } from '../applied-output';
import { RegisteredTool } from '../interfaces/tool.interface';
import { createAccountingTools } from './accounting.tools';
import { createCashRegisterTools } from './cash-register.tools';
import { createCostCenterVexTools } from './cost-center-vex.tools';
import { createDispatchTools } from './dispatch.tools';
import { createExpenseTools } from './expenses.tools';
import { createInvoicingTools } from './invoicing.tools';
import { createFiscalImportVexTools } from './fiscal-import-vex.tools';
import { createFiscalVexTools } from './fiscal-vex.tools';
import { createFiscalTools } from './fiscal.tools';
import { createKitchenTools } from './kitchen.tools';
import { createMarketingTools } from './marketing.tools';
import { createOrdersTools } from './orders.tools';
import { createPaymentTools } from './payments.tools';
import { createPayrollVexTools } from './payroll-vex.tools';
import { createPayrollTools } from './payroll.tools';
import { createPurchasingTools } from './purchasing.tools';
import { createReceivablesPayablesTools } from './receivables-payables.tools';
import { createReceivablesVexTools } from './receivables-vex.tools';
import { createReservationsTools } from './reservations.tools';
import { createOrderWriteTools } from './writes.tools';
import type { ReadBackCase } from '../../../testing/write-readback-cases/case';
import { CATALOG_CASES } from '../../../testing/write-readback-cases/catalog.cases';
import { CRM_CASES } from '../../../testing/write-readback-cases/crm.cases';
import { LOYALTY_CASES } from '../../../testing/write-readback-cases/loyalty.cases';
import { OPS_CASES } from '../../../testing/write-readback-cases/ops.cases';
import { STOCK_CASES } from '../../../testing/write-readback-cases/stock.cases';
import { createReminderTools } from './reminders.tools';
import { createReturnTools } from './returns.tools';
import { createShippingTools } from './shipping.tools';
import { createTablesTools } from './tables.tools';
import { createWithholdingTools } from './withholding.tools';
import { createYearEndCloseVexTools } from './year-end-close-vex.tools';

/**
 * «Listo» de verdad: estas escrituras responden con lo que quedó guardado,
 * leído de nuevo, y no con lo que devolvió (o se pidió a) la escritura.
 *
 * Una escritura nueva que relea se agrega aquí. No cubre todas las
 * herramientas de Vex: solo las que ya releen. Las demás están pendientes.
 */
const CONTEXT = { organization_id: 3, store_id: 7, user_id: 11, roles: [] };

type Case = ReadBackCase;

const PO = { id: 5, order_number: 'OC-5', status: 'draft', total_amount: 1, purchase_order_items: [] };
const ROUTE = { id: 9, route_number: 'PLN-9', status: 'in_transit', stops: [] };
const ORDER = { id: 4, order_number: 'ORD-4', state: 'created', order_items: [] };
const INVOICE = { id: 8, invoice_number: 'FV-8', status: 'draft' };
const LINES = [{ product_name: 'Café', quantity: 1, unit_price: 1 }];

/** Herramientas de pedidos: `read` es la lectura de la pantalla de la orden. */
const orderTools = (over: Record<string, any> = {}) => (read: jest.Mock) =>
  createOrdersTools({
    ordersService: { findOne: read, ...over.orders },
    orderFlowService: over.flow,
    dispatchTickets: { printShipped: jest.fn().mockResolvedValue({}) },
    stockValidatorService: { findInsufficientLines: jest.fn().mockResolvedValue([]) },
  } as any);

/** Herramientas de facturas, con la emisión habilitada. */
const invoiceTools = (over: Record<string, any> = {}) => (read: jest.Mock) =>
  createInvoicingTools({
    invoicingService: { findOne: read, ...over.invoicing },
    invoiceFlowService: {
      getEmitReadiness: jest.fn().mockResolvedValue({ emittable: true }),
      getIssuerEmissionGate: jest
        .fn()
        .mockResolvedValue({ can_emit: true, vat_responsible: true, tax_responsibilities: ['O-48'] }),
      getValidTransitions: jest.fn().mockReturnValue(['accepted', 'cancelled']),
      ...over.flow,
    },
    dianConfigService: { getEmissionStatus: jest.fn().mockResolvedValue({ is_live: true }) },
    resolutionsService: {
      findAll: jest.fn().mockResolvedValue([
        { id: 3, prefix: 'FV', is_active: true, from_number: 1, to_number: 1000, current_number: 1 },
      ]),
    },
  } as any);
const RETURN = {
  id: 5, type: 'purchase_return', status: 'draft', return_order_items: [{ id: 1, product_id: 1, quantity: 1 }],
};
const AR = { id: 4, status: 'overdue', balance: 100, customer_id: 8 };
const ENTITY_LABEL = {
  fiscalScopeService: { findFiscalAccountingEntityId: jest.fn().mockResolvedValue(null) },
};
const FISCAL = {
  contextResolver: {
    resolveForStore: jest.fn().mockResolvedValue({
      organization_id: 3, store_id: 7, fiscal_scope: 'STORE', accounting_entity_id: 55, accounting_entity: { id: 55 },
    }),
  },
  fiscalScopeService: { findFiscalAccountingEntityId: jest.fn().mockResolvedValue(55) },
};
const OBLIGATION = {
  id: 5, type: 'vat', status: 'submitted', period_year: 2026, period_month: 10, periodicity: 'bimonthly',
  period_start: '2026-09-01', period_end: '2026-10-31', final_amount: 100, estimated_amount: 100,
};
const PAYROLL_SETTINGS = { payment_frequency: 'MENSUAL', withholding_enabled: false,
  parafiscales: { sena: true, icbf: true, caja_compensacion: true, eps: true, arl: true, pension: true } };
const PAID = { data: { status: 'succeeded', amount: 100 } };

const CASES: Case[] = [
  {
    name: 'manage_purchase_orders',
    args: { action: 'update', purchase_order_id: 5, items: [{ product_id: 1, quantity: 2 }] },
    build: (read) =>
      createPurchasingTools({
        purchaseOrdersService: {
          findOne: read,
          applyDraftEdit: jest.fn().mockResolvedValue({
            order_number: 'OC-5', header: [], lines: [], skipped: [], warnings: [],
            total_before: 1, total_after: 2, problem: null,
          }),
        },
      } as any),
    before: [PO],
    saved: { ...PO, total_amount: 777 },
    truth: '777',
  },
  {
    name: 'create_promotion',
    args: { name: 'P', type: 'percentage', value: 5, start_date: '2026-10-01' },
    build: (read) =>
      createMarketingTools({
        promotionsService: {
          findOne: read,
          resolveDraftTargets: jest
            .fn()
            .mockResolvedValue({ targets: [], skipped: [], code_problem: null }),
          create: jest.fn().mockResolvedValue({ id: 1, name: 'P', value: 5 }),
        },
      } as any),
    before: [],
    saved: { id: 1, name: 'P', value: 777 },
    truth: '777',
  },
  {
    name: 'refund_payment',
    args: { payment_id: 'TX' },
    build: (read) =>
      createPaymentTools({
        paymentsService: {
          getPaymentStatus: jest.fn().mockResolvedValue(PAID),
          getRefundChannel: jest.fn().mockResolvedValue({ payment_row_id: 9 }),
          getRefundOrderEffects: jest.fn().mockResolvedValue(null),
          getSavedRefund: read,
          refundPayment: jest.fn().mockResolvedValue({ data: { status: 'succeeded' } }),
        },
      } as any),
    before: [],
    saved: { state: 'completed', amount: 777 },
    truth: '777',
  },
  {
    name: 'create_pos_payment',
    args: { mode: 'existing_order', order_id: 4, amount: 1, store_payment_method_id: 5 },
    build: (read) =>
      createPaymentTools({
        paymentsService: {
          processPayment: jest.fn().mockResolvedValue({
            data: { success: true, status: 'succeeded', transactionId: 'TX' },
          }),
          getSavedPayment: read,
        },
        storePaymentMethodsService: { findOne: jest.fn().mockResolvedValue({ name: 'Efectivo' }) },
      } as any),
    before: [],
    saved: { state: 'succeeded', amount: 777, order_id: 4, order_number: 'ORD-4' },
    truth: '777',
  },
  {
    name: 'approve_receive_purchase_order',
    args: { action: 'approve', purchase_order_id: 5 },
    build: (read) =>
      createPurchasingTools({
        purchaseOrdersService: { findOne: read, approve: jest.fn().mockResolvedValue({}) },
      } as any),
    before: [PO],
    saved: { ...PO, status: 'estado-leido' },
    truth: 'estado-leido',
  },
  {
    name: 'approve_receive_purchase_order',
    args: {
      action: 'receive',
      purchase_order_id: 5,
      items: [{ id: 1, quantity_received: 2 }],
    },
    build: (read) =>
      createPurchasingTools({
        purchaseOrdersService: { findOne: read, receive: jest.fn().mockResolvedValue({}) },
      } as any),
    before: [{ ...PO, status: 'approved' }],
    saved: {
      ...PO,
      status: 'partial',
      purchase_order_items: [{ id: 1, quantity_ordered: 900, quantity_received: 777 }],
    },
    truth: '777',
  },
  {
    name: 'record_po_payment',
    args: {
      purchase_order_id: 5,
      amount: 1,
      payment_date: '2026-12-23',
      payment_method: 'efectivo',
    },
    build: (read) =>
      createPurchasingTools({
        purchaseOrdersService: {
          findOne: read,
          getPayments: jest
            .fn()
            .mockResolvedValueOnce([])
            .mockResolvedValue([{ id: 77, amount: 1 }]),
          registerPayment: jest.fn().mockResolvedValue({ id: 77 }),
        },
      } as any),
    before: [PO],
    saved: { ...PO, total_amount: 778, payment_status: 'partial' },
    truth: '777',
  },
  {
    name: 'open_cash_session',
    args: { cash_register_id: 2, opening_amount: 1 },
    build: (read) =>
      createCashRegisterTools({
        sessionsService: { findOne: read, openSession: jest.fn().mockResolvedValue({ id: 6 }) },
      } as any),
    before: [],
    saved: { id: 6, status: 'open', opening_amount: 777 },
    truth: '777',
  },
  {
    name: 'close_cash_session',
    args: { session_id: 5, actual_closing_amount: 1 },
    build: (read) =>
      createCashRegisterTools({
        sessionsService: {
          findOne: read,
          isBlindClose: jest.fn().mockResolvedValue(false),
          getCashSummary: jest.fn().mockRejectedValue(new Error('sin resumen')),
          closeSession: jest.fn().mockResolvedValue({ id: 5 }),
        },
      } as any),
    before: [{ id: 5, status: 'open' }],
    saved: { id: 5, status: 'closed', actual_closing_amount: 777 },
    truth: '777',
  },
  {
    name: 'create_coupon',
    args: {
      code: 'ABC',
      name: 'Cupón',
      discount_type: 'PERCENTAGE',
      discount_value: 1,
      valid_from: '2026-12-01',
      valid_until: '2026-12-31',
    },
    build: (read) =>
      createMarketingTools({
        couponsService: { findOne: read, create: jest.fn().mockResolvedValue({ id: 4 }) },
      } as any),
    before: [],
    saved: { id: 4, code: 'ABC', discount_value: 777 },
    truth: '777',
  },
  {
    name: 'transition_route_stop',
    args: { action: 'close', route_id: 9, declared_cash: 0 },
    build: (read) =>
      createDispatchTools({
        dispatchRoutesService: { findOne: read },
        routeFlowService: {
          close: jest.fn().mockResolvedValue({}),
          getCloseOptions: jest.fn().mockResolvedValue({ cash_required: false, sessions: [] }),
        },
      } as any),
    before: [ROUTE],
    saved: { ...ROUTE, total_collected: 777 },
    truth: '777',
  },
  {
    name: 'transition_kitchen_ticket',
    args: { ticket_id: 7, action: 'ready', ticket_status_seen: 'in_preparation' },
    build: (read) =>
      createKitchenTools({
        kitchenFireService: { findTicketById: read, markReady: jest.fn().mockResolvedValue({}) },
      } as any),
    before: [{ status: 'in_preparation' }],
    saved: { status: 'estado-leido' },
    truth: 'estado-leido',
  },
  {
    name: 'approve_expense',
    args: { expense_id: 9 },
    build: (read) =>
      createExpenseTools({
        expensesService: { findOne: read },
        expenseFlowService: { approve: jest.fn().mockResolvedValue({ id: 9 }) },
      } as any),
    before: [{ id: 9, state: 'pending', amount: 1 }],
    saved: { id: 9, state: 'approved', amount: 777 },
    truth: '777',
  },
  {
    name: 'create_expense',
    args: { amount: 1, expense_date: '2026-12-23' },
    build: (read) =>
      createExpenseTools({
        expensesService: { findOne: read, create: jest.fn().mockResolvedValue({ id: 9 }) },
      } as any),
    before: [],
    saved: { id: 9, state: 'pending', amount: 777 },
    truth: '777',
  },
  {
    name: 'record_cash_movement',
    args: { session_id: 5, type: 'cash_in', amount: 1 },
    build: (read) =>
      createCashRegisterTools({
        sessionsService: {
          findOne: jest.fn().mockResolvedValue({ id: 5, status: 'open' }),
          isBlindClose: jest.fn().mockResolvedValue(false),
        },
        movementsService: {
          findBySession: read,
          createManualMovement: jest.fn().mockResolvedValue({ id: 44 }),
        },
      } as any),
    before: [],
    saved: [{ id: 43, amount: 1 }, { id: 44, type: 'cash_in', amount: 777 }],
    truth: '777',
  },
  {
    name: 'transition_booking',
    args: { booking_id: 3, action: 'confirm' },
    build: (read) =>
      createReservationsTools({
        reservationsService: {
          findOne: read,
          confirm: jest.fn().mockResolvedValue({ id: 3, status: 'confirmed' }),
        },
      } as any),
    before: [{ id: 3, status: 'pending' }],
    saved: { id: 3, status: 'estado-leido' },
    truth: 'estado-leido',
  },
  {
    name: 'update_cost_center',
    args: { cost_center: 'BOD', new_name: 'Bodega 2' },
    build: (read) =>
      createCostCenterVexTools({
        costCenters: { findAll: read, update: jest.fn().mockResolvedValue({ id: 6, code: 'BOD' }) },
      } as any),
    before: [[{ id: 6, code: 'BOD', name: 'Bodega', kind: 'operational', is_active: true }]],
    saved: [{ id: 6, code: 'BOD', name: 'nombre-leido', is_active: true }],
    truth: 'nombre-leido',
  },
  {
    name: 'create_pos_payment',
    args: {
      mode: 'new_order',
      amount: 1,
      store_payment_method_id: 5,
      customer_email: 'a@b.co',
      customer_name: 'Ana',
      items: [{ product_id: 1, product_name: 'Café', quantity: 1, unit_price: 1, total_price: 1 }],
    },
    build: (read) =>
      createPaymentTools({
        paymentsService: {
          processPaymentWithOrder: jest.fn().mockResolvedValue({
            data: { success: true, status: 'succeeded', transactionId: 'TX' },
          }),
          getSavedPayment: read,
        },
        storePaymentMethodsService: { findOne: jest.fn().mockResolvedValue({ name: 'Efectivo' }) },
      } as any),
    before: [],
    saved: { state: 'succeeded', amount: 777, order_id: 4, order_number: 'ORD-4' },
    truth: '777',
  },
  {
    name: 'create_order',
    args: { items: LINES },
    build: orderTools({
      orders: { create: jest.fn().mockResolvedValue({ ...ORDER, grand_total: 1 }) },
    }),
    before: [],
    saved: { ...ORDER, grand_total: 777 },
    truth: '777',
  },
  {
    name: 'manage_order_items',
    args: { order_id: 4, items: LINES },
    build: orderTools({
      orders: { updateOrderItems: jest.fn().mockResolvedValue({ ...ORDER, grand_total: 1 }) },
    }),
    before: [],
    saved: { ...ORDER, grand_total: 777 },
    truth: '777',
  },
  {
    name: 'pay_order',
    args: { order_id: 4, store_payment_method_id: 5 },
    build: orderTools({ flow: { payOrder: jest.fn().mockResolvedValue({}) } }),
    before: [ORDER],
    saved: { ...ORDER, state: 'processing', total_paid: 777 },
    truth: '777',
  },
  {
    name: 'ship_order',
    args: { order_id: 4 },
    build: orderTools({ flow: { shipOrder: jest.fn().mockResolvedValue({}) } }),
    before: [{ ...ORDER, state: 'processing' }],
    saved: { ...ORDER, state: 'estado-leido' },
    truth: 'estado-leido',
  },
  {
    name: 'cancel_order',
    args: { order_id: 4, reason: 'Desistió' },
    build: orderTools({ flow: { cancelOrder: jest.fn().mockResolvedValue({}) } }),
    before: [ORDER],
    saved: { ...ORDER, state: 'estado-leido' },
    truth: 'estado-leido',
  },
  {
    name: 'refund_order',
    args: {
      order_id: 4,
      items: [{ order_item_id: 1, quantity: 1, inventory_action: 'no_return' }],
      return_decision: 'refund',
      refund_method: 'cash',
      reason: 'Dañado',
      techo_preview: 1,
    },
    build: (read) =>
      createOrdersTools({
        ordersService: { findOne: jest.fn().mockResolvedValue({ ...ORDER, state: 'finished' }) },
        refundFlowService: {
          previewRefund: jest.fn().mockResolvedValue({ max_refundable: 1, total_refund: 1, items: [] }),
          createRefund: jest.fn().mockResolvedValue({ id: 6, state: 'completed', amount: 1 }),
          getOrderRefunds: read,
        },
      } as any),
    before: [],
    saved: [{ id: 6, state: 'completed', amount: 777, refund_method: 'cash' }],
    truth: '777',
  },
  {
    name: 'deliver_order_items',
    args: { order_id: 4, action: 'deliver' },
    build: orderTools({ flow: { deliverOrder: jest.fn().mockResolvedValue({}) } }),
    before: [{ ...ORDER, state: 'shipped' }],
    saved: { ...ORDER, state: 'estado-leido' },
    truth: 'estado-leido',
  },
  {
    name: 'deliver_order_items',
    args: { order_id: 4, action: 'deliver_item', order_item_id: 1 },
    build: orderTools({ flow: { deliverOrderItem: jest.fn().mockResolvedValue({}) } }),
    before: [{ ...ORDER, order_items: [{ id: 1, delivered_at: null }] }],
    saved: { ...ORDER, order_items: [{ id: 1, delivered_at: '2026-12-24' }] },
    truth: '"entregado":true',
  },
  {
    name: 'deliver_order_items',
    args: { order_id: 4, action: 'confirm_delivery' },
    build: orderTools({ flow: { confirmDelivery: jest.fn().mockResolvedValue({}) } }),
    before: [{ ...ORDER, state: 'delivered' }],
    saved: { ...ORDER, state: 'estado-leido' },
    truth: 'estado-leido',
  },
  {
    name: 'bulk_transition_orders',
    args: { order_ids: [4], target_state: 'finished' },
    build: (read) =>
      createOrdersTools({
        ordersBulkService: {
          previewTransition: read,
          bulkTransition: jest
            .fn()
            .mockResolvedValue({ total: 1, successful: 1, failed: 0, results: [{ id: 4, status: 'ok' }] }),
        },
      } as any),
    before: [{ items: [{ id: 4, current_state: 'delivered', status: 'ok' }] }],
    saved: { items: [{ id: 4, current_state: 'estado-leido' }] },
    truth: 'estado-leido',
  },
  {
    name: 'update_order_status',
    args: { order_id: 4, new_state: 'processing' },
    build: (read) =>
      createOrderWriteTools({
        orderFlowService: {
          findOrderForStatusTransitionForAgent: read,
          forceOrderState: jest.fn().mockResolvedValue({}),
        },
      } as any),
    before: [ORDER],
    saved: { ...ORDER, state: 'estado-leido' },
    truth: 'estado-leido',
  },
  {
    name: 'validate_invoice',
    args: { invoice_id: 8 },
    build: invoiceTools({ flow: { validate: jest.fn().mockResolvedValue({ id: 8, status: 'validated' }) } }),
    before: [INVOICE],
    saved: { ...INVOICE, status: 'validated', total_amount: 777 },
    truth: '777',
  },
  {
    name: 'send_invoice_dian',
    args: { invoice_id: 8 },
    build: invoiceTools({ flow: { send: jest.fn().mockResolvedValue({ id: 8, status: 'sent' }) } }),
    before: [{ ...INVOICE, status: 'validated' }],
    saved: { ...INVOICE, status: 'accepted', cufe: 'cufe-leido' },
    truth: 'cufe-leido',
  },
  {
    name: 'accept_invoice',
    args: { invoice_id: 8, action: 'cancel' },
    build: invoiceTools({ flow: { cancel: jest.fn().mockResolvedValue({ id: 8, status: 'cancelled' }) } }),
    before: [INVOICE],
    saved: { ...INVOICE, status: 'cancelled', invoice_number: 'numero-leido' },
    truth: 'numero-leido',
  },
  {
    name: 'create_invoice_from_order',
    args: { order_id: 4 },
    build: invoiceTools({
      invoicing: { createFromOrder: jest.fn().mockResolvedValue({ ...INVOICE, total_amount: 1 }) },
    }),
    before: [],
    saved: { ...INVOICE, total_amount: 777 },
    truth: '777',
  },
  {
    name: 'create_support_document',
    args: {
      supplier_id: 3,
      issue_date: new Date().toISOString().slice(0, 10),
      items: [{ description: 'Aseo', quantity: 1, unit_price: 1 }],
    },
    build: (read) =>
      createInvoicingTools({
        invoicingService: {
          findOne: read,
          createIdempotently: jest.fn().mockResolvedValue({ invoice: { ...INVOICE, total_amount: 1 } }),
        },
        supportDocuments: {
          supplierReadiness: jest.fn().mockResolvedValue({
            ready: true,
            missing: [],
            supplier: { name: 'Juana', tax_id: null, verification_digit: null },
          }),
        },
      } as any),
    before: [],
    saved: { ...INVOICE, total_amount: 777 },
    truth: '777',
  },
  ...CATALOG_CASES,
  ...STOCK_CASES,
  ...CRM_CASES,
  ...LOYALTY_CASES,
  ...OPS_CASES,
  // ─── Devoluciones, cartera, cocina, contabilidad, fiscal y nómina (QUI-1371) ───
  ...(
    [
      ['create', { type: 'purchase_return', lines: [{ product_id: 1, quantity: 1 }] }, []],
      ['update', { return_id: 5, reason_id: 2 }, [RETURN]],
      ['process', { return_id: 5, process_items: [{ id: 1, action: 'restock' }] }, [RETURN]],
      ['cancel', { return_id: 5 }, [RETURN]],
    ] as const
  ).map(
    ([action, args, before]): Case => ({
      name: 'manage_return_orders',
      args: { action, ...args },
      build: (read) =>
        createReturnTools({
          returnOrdersService: { findOne: read, [action]: jest.fn().mockResolvedValue({ id: 5 }) },
        } as any),
      before: [...before],
      saved: { ...RETURN, status: 'estado-leido' },
      truth: 'estado-leido',
    }),
  ),
  {
    name: 'collect_receivable',
    args: { receivable_id: 4, amount: 1, payment_method: 'cash' },
    build: (read) =>
      createReceivablesPayablesTools({
        accountsReceivableService: {
          findOne: read,
          registerPayment: jest.fn().mockResolvedValue({ payment: { id: 77 } }),
        },
      } as any),
    before: [{ id: 4, status: 'open', balance: 10 }],
    saved: { id: 4, status: 'partial', balance: 777, ar_payments: [{ id: 77, amount: 1 }] },
    truth: '777',
  },
  {
    name: 'pay_payable',
    args: { payable_id: 4, amount: 1, payment_method: 'cash' },
    build: (read) =>
      createReceivablesPayablesTools({
        accountsPayableService: {
          findOne: read,
          registerPayment: jest.fn().mockResolvedValue({ payment: { id: 77 } }),
        },
      } as any),
    before: [{ id: 4, status: 'open', balance: 10 }],
    saved: { id: 4, status: 'partial', balance: 777, ap_payments: [{ id: 77, amount: 1 }] },
    truth: '777',
  },
  {
    name: 'update_customer_collection_profile',
    args: { customer_id: 8, email: 'nuevo@ana.co' },
    build: (read) =>
      createReceivablesVexTools({
        customersService: { findOne: read, update: jest.fn().mockResolvedValue({}) },
      } as any),
    before: [{ id: 8, first_name: 'Ana', email: 'viejo@ana.co' }],
    saved: { id: 8, email: 'leido@ana.co' },
    truth: 'leido@ana.co',
  },
  {
    name: 'create_payment_agreement',
    args: { receivable_id: 4, num_installments: 2, start_date: '2027-01-15' },
    build: (read) =>
      createReceivablesVexTools({
        accountsReceivableService: { findOne: jest.fn().mockResolvedValue(AR) },
        agreementService: { create: jest.fn().mockResolvedValue({ id: 6 }), findByAr: read },
      } as any),
    before: [],
    saved: [{ id: 5, total_amount: 1 }, { id: 6, state: 'active', total_amount: 777 }],
    truth: '777',
  },
  {
    name: 'write_off_receivable',
    args: { receivable_id: 4, reason: 'cliente ilocalizable' },
    build: (read) =>
      createReceivablesVexTools({
        accountsReceivableService: { findOne: read, writeOff: jest.fn().mockResolvedValue({}) },
        agingService: { getAgingDetail: jest.fn().mockResolvedValue([]) },
      } as any),
    before: [AR],
    saved: { ...AR, status: 'estado-leido' },
    truth: 'estado-leido',
  },
  {
    name: 'resend_kitchen_items',
    args: { order_id: 4, order_item_ids: [1], reason: 'lost_command' },
    build: (read) =>
      createKitchenTools({
        kitchenFireService: {
          findTickets: jest
            .fn()
            .mockResolvedValue({ data: [{ id: 6, status: 'pending', items: [{ order_item_id: 1 }] }] }),
          resendOrderItems: jest.fn().mockResolvedValue({
            ticketId: 7, ticketIds: [7], firedItemIds: [1], cancelledTicketIds: [6],
          }),
          findTicketById: read,
        },
      } as any),
    before: [],
    saved: { id: 7, status: 'estado-leido', items: [] },
    truth: 'estado-leido',
  },
  {
    name: 'post_journal_entry',
    args: { entry_id: 5 },
    build: (read) =>
      createAccountingTools({
        ...ENTITY_LABEL,
        journalEntriesService: { findOne: read },
        entryFlowService: { post: jest.fn().mockResolvedValue({ id: 5 }) },
      } as any),
    before: [{ id: 5, status: 'draft' }],
    saved: { id: 5, status: 'posted', total_debit: 777 },
    truth: '777',
  },
  {
    name: 'void_journal_entry',
    args: { entry_id: 5, reason: 'asiento duplicado' },
    build: (read) =>
      createAccountingTools({
        ...ENTITY_LABEL,
        journalEntriesService: { findOne: read, findAll: jest.fn().mockResolvedValue({ data: [] }) },
        entryFlowService: { void: jest.fn().mockResolvedValue({ id: 5 }) },
      } as any),
    before: [{ id: 5, status: 'posted', fiscal_period: { status: 'open' } }],
    saved: { id: 5, status: 'voided', total_debit: 777 },
    truth: '777',
  },
  {
    name: 'create_fiscal_period',
    args: { name: 'Enero', start_date: '2027-01-01', end_date: '2027-01-31' },
    build: (read) =>
      createAccountingTools({
        ...ENTITY_LABEL,
        fiscalPeriodsService: { findOne: read, create: jest.fn().mockResolvedValue({ id: 5 }) },
      } as any),
    before: [],
    saved: { id: 5, name: 'nombre-leido', status: 'open' },
    truth: 'nombre-leido',
  },
  {
    name: 'close_fiscal_period',
    args: { fiscal_period_id: 5 },
    build: (read) =>
      createAccountingTools({
        ...ENTITY_LABEL,
        fiscalPeriodsService: { findOne: read, close: jest.fn().mockResolvedValue({ id: 5 }) },
      } as any),
    before: [{ id: 5, status: 'open' }],
    saved: { id: 5, status: 'estado-leido' },
    truth: 'estado-leido',
  },
  {
    name: 'create_puc_account',
    args: { code: '110510', name: 'Caja menor', account_type: 'asset', nature: 'debit' },
    build: (read) =>
      createAccountingTools({
        ...ENTITY_LABEL,
        chartOfAccountsService: { findOne: read, create: jest.fn().mockResolvedValue({ id: 5 }) },
      } as any),
    before: [],
    saved: { id: 5, code: '110510', name: 'nombre-leido' },
    truth: 'nombre-leido',
  },
  {
    name: 'update_puc_account',
    args: { account_id: 5, name: 'Caja menor' },
    build: (read) =>
      createAccountingTools({
        ...ENTITY_LABEL,
        chartOfAccountsService: { findOne: read, update: jest.fn().mockResolvedValue({ id: 5 }) },
      } as any),
    before: [{ id: 5, name: 'Caja' }],
    saved: { id: 5, name: 'nombre-leido' },
    truth: 'nombre-leido',
  },
  {
    name: 'update_account_mapping',
    args: { mapping_key: 'sales.revenue', account_code: '413505' },
    build: (read) =>
      createAccountingTools({
        ...ENTITY_LABEL,
        chartOfAccountsService: {
          findByCode: jest.fn().mockResolvedValue({ id: 5, code: '413505' }),
        },
        accountMappingService: {
          resolve: jest.fn().mockResolvedValue({ configured_code: '4135', source: 'default' }),
          bulkUpsertMappings: jest.fn().mockResolvedValue(undefined),
          getMappings: read,
        },
      } as any),
    before: [],
    saved: [{ mapping_key: 'sales.revenue', account_code: 'cuenta-leida', source: 'store' }],
    truth: 'cuenta-leida',
  },
  {
    name: 'reset_account_mappings',
    args: {},
    build: (read) =>
      createAccountingTools({
        ...ENTITY_LABEL,
        accountMappingService: {
          getMappings: read,
          resetToDefaults: jest.fn().mockResolvedValue(undefined),
        },
      } as any),
    before: [[{ mapping_key: 'sales.revenue', source: 'store' }]],
    saved: [{ mapping_key: 'clave-que-sigue', source: 'store' }],
    truth: 'clave-que-sigue',
  },
  {
    name: 'retry_entry_failure',
    args: { failure_id: 5 },
    build: (read) =>
      createAccountingTools({
        ...ENTITY_LABEL,
        entryFailureService: {
          findOneForCurrentTenant: read,
          storeNamesForCurrentTenant: jest.fn().mockResolvedValue(new Map()),
          enqueueRetry: jest.fn().mockResolvedValue(undefined),
        },
      } as any),
    before: [{ id: 5, resolved_at: null }],
    saved: { id: 5, resolved_at: new Date() },
    truth: 'Registrado',
  },
  {
    name: 'generate_fiscal_obligations',
    args: { period_year: 2026, period_month: 11 },
    build: (read) =>
      createFiscalTools({
        ...FISCAL,
        obligationsService: {
          findOne: read,
          generateForContext: jest.fn().mockResolvedValue([{ id: 5 }]),
        },
      } as any),
    before: [],
    saved: { id: 5, status: 'estado-leido' },
    truth: 'estado-leido',
  },
  ...(
    [
      ['create_declaration_draft', 'createDraft', { declaration_type: 'vat', period_year: 2026 }, []],
      ['recalculate_declaration', 'recalculateDraft', { draft_id: 5 }, [{ id: 5, status: 'draft' }]],
      ['approve_declaration', 'approveDraft', { draft_id: 5 }, [{ id: 5, status: 'ready' }]],
      ['mark_declaration_submitted', 'markSubmitted', { draft_id: 5, submitted_at: '2026-11-20' }, [{ id: 5, status: 'approved' }]],
    ] as const
  ).map(
    ([name, write, args, before]): Case => ({
      name,
      args,
      build: (read) =>
        createFiscalTools({
          ...FISCAL,
          declarationsService: { findOne: read, [write]: jest.fn().mockResolvedValue({ id: 5 }) },
        } as any),
      before: [...before],
      saved: { id: 5, status: 'approved', total_payable: 777 },
      truth: '777',
    }),
  ),
  ...(
    [
      ['run_close_checks', 'runChecks', 'open'],
      ['close_fiscal_session', 'close', 'ready'],
    ] as const
  ).map(
    ([name, write, status]): Case => ({
      name,
      args: { session_id: 5 },
      build: (read) =>
        createFiscalTools({
          ...FISCAL,
          closeService: { findOne: read, [write]: jest.fn().mockResolvedValue({ id: 5 }) },
        } as any),
      before: [{ id: 5, status }],
      saved: { id: 5, status: 'estado-leido' },
      truth: 'estado-leido',
    }),
  ),
  {
    name: 'configure_withholding_and_ica',
    args: { concept_code: 'RF1', name: 'Compras' },
    build: (read) =>
      createFiscalVexTools({
        withholdingTaxService: {
          findAllConcepts: read,
          updateConcept: jest.fn().mockResolvedValue({ id: 5, code: 'RF1' }),
        },
      } as any),
    before: [[{ id: 5, code: 'RF1', name: 'Viejo', rate: 0.02 }]],
    saved: [{ id: 5, code: 'RF1', name: 'nombre-leido', rate: 0.02 }],
    truth: 'nombre-leido',
  },
  ...(
    [
      { kind: 'evidence', evidence_type: 'declaration_pdf' },
      { kind: 'payment', amount: 100, paid_at: '2026-11-20' },
    ] as const
  ).map(
    (args): Case => ({
      name: 'record_fiscal_payment_or_evidence',
      args: { obligation_id: 5, action: args.kind, ...args },
      build: (read) =>
        createFiscalVexTools({
          ...FISCAL,
          obligationsService: { findOne: read, updateStatus: jest.fn().mockResolvedValue({}) },
          evidenceService: { attachToObligation: jest.fn().mockResolvedValue({ id: 6 }) },
        } as any),
      before: [OBLIGATION],
      saved: { ...OBLIGATION, evidence_id: 6, evidence: { metadata: { amount: 777 } } },
      truth: '777',
    }),
  ),
  {
    name: 'apply_fiscal_import',
    args: { import_reference: 'bi_1' },
    build: (read) =>
      createFiscalImportVexTools({
        journalEntries: { findAll: read },
        bulkImport: {
          getSessionRecord: jest.fn().mockResolvedValue({
            session_id: 'bi_1', entity: 'journal_entries', file_name: 'a.xlsx', status: 'ready',
            rows: [{ row_number: 2, data: { reference: 'A' } }], applied_row_numbers: [],
            pending_decisions: [], issues: [], summary: { invalid_rows: 0, valid_rows: 1 },
            handler_meta: {
              kind: 'journal_entries',
              entries: [{ reference: 'A', balanced: true, valid: true }],
              totals: { entries: 1, lines: 2, total_debit: 1, total_credit: 1, balanced: true },
            },
          }),
          apply: jest
            .fn()
            .mockResolvedValue({ failed: 0, status: 'completed', results: [{ row: 2, label: 'AE-1' }] }),
        },
      } as any),
    before: [],
    saved: { data: [{ entry_number: 'AE-1', status: 'draft', total_debit: 777, total_credit: 777 }] },
    truth: '777',
  },
  ...(
    [
      ['calculate_payroll', 'calculate', 'draft'],
      ['approve_payroll', 'approve', 'calculated'],
      ['pay_payroll', 'pay', 'approved'],
    ] as const
  ).map(
    ([name, write, status]): Case => ({
      name,
      args: { payroll_run_id: 5 },
      build: (read) =>
        createPayrollTools({
          payrollRunsService: { findOne: read },
          payrollFlowService: {
            getLegalValuesNotice: jest.fn().mockResolvedValue({ notice: null }),
            [write]: jest.fn().mockResolvedValue({ id: 5 }),
          },
        } as any),
      before: [{ id: 5, status, payroll_items: [] }],
      saved: { id: 5, status: 'calculated', total_net_pay: 777 },
      truth: '777',
    }),
  ),
  {
    name: 'send_payroll_dian',
    args: { payroll_run_id: 5 },
    build: (read) =>
      createPayrollTools({
        payrollRunsService: { findOne: read },
        payrollFlowService: {
          sendToDian: jest.fn().mockResolvedValue({ payroll_run: { id: 5 }, dian_summary: {} }),
        },
      } as any),
    before: [{ id: 5, status: 'approved', payroll_items: [{}] }],
    saved: { id: 5, status: 'sent', cune: 'cune-leido' },
    truth: 'cune-leido',
  },
  {
    name: 'create_payroll_novelty',
    args: { employee_id: 3, novelty_type: 'bonus', date_start: '2026-12-01', amount: 1 },
    build: (read) =>
      createPayrollTools({
        employeesService: { findOne: jest.fn().mockResolvedValue({ status: 'active' }) },
        noveltiesService: { findOne: read, create: jest.fn().mockResolvedValue({ id: 5 }) },
      } as any),
    before: [],
    saved: { id: 5, amount: 777 },
    truth: '777',
  },
  {
    name: 'approve_advance',
    args: { advance_id: 5, action: 'approve', payment_source: 'cash' },
    build: (read) =>
      createPayrollTools({
        advancesService: { findOne: read, approve: jest.fn().mockResolvedValue({ id: 5 }) },
      } as any),
    before: [{ id: 5, status: 'pending' }],
    saved: { id: 5, status: 'approved', amount_approved: 777 },
    truth: '777',
  },
  ...(
    [
      [
        'calculate_settlement',
        'createAndCalculate',
        { employee_id: 3, termination_date: '2026-12-20', termination_reason: 'voluntary_resignation' },
        [],
      ],
      ['approve_settlement', 'approve', { settlement_id: 5 }, [{ id: 5, status: 'calculated' }]],
      ['pay_settlement', 'pay', { settlement_id: 5 }, [{ id: 5, status: 'approved' }]],
    ] as const
  ).map(
    ([name, write, args, before]): Case => ({
      name,
      args,
      build: (read) =>
        createPayrollTools({
          employeesService: { findOne: jest.fn().mockResolvedValue({ status: 'active' }) },
          settlementsService: { findOne: read },
          settlementFlowService: { [write]: jest.fn().mockResolvedValue({ id: 5 }) },
        } as any),
      before: [...before],
      saved: { id: 5, status: 'paid', net_settlement: 777 },
      truth: '777',
    }),
  ),
  {
    name: 'create_employee',
    args: {
      first_name: 'Ana', last_name: 'Ruiz', document_type: 'CC', document_number: '123',
      hire_date: '2026-12-01', contract_type: 'indefinite', base_salary: 1,
    },
    build: (read) =>
      createPayrollVexTools({
        employeesService: {
          findOne: read,
          findByDocument: jest.fn().mockResolvedValue(null),
          create: jest.fn().mockResolvedValue({ id: 5 }),
        },
      } as any),
    before: [],
    saved: { id: 5, first_name: 'nombre-leido', base_salary: 1 },
    truth: 'nombre-leido',
  },
  {
    name: 'create_payroll_run',
    args: { frequency: 'monthly', period_start: '2026-12-01', period_end: '2026-12-31' },
    build: (read) =>
      createPayrollVexTools({
        payrollRunsService: { findOne: read, create: jest.fn().mockResolvedValue({ id: 5 }) },
      } as any),
    before: [],
    saved: { id: 5, payroll_number: 'NOM-777', status: 'draft' },
    truth: 'NOM-777',
  },
  {
    name: 'update_payroll_settings',
    args: { withholding_enabled: true },
    build: (read) =>
      createPayrollVexTools({
        fiscalScopeService: { getFiscalScope: jest.fn().mockResolvedValue('STORE') },
        payrollSettingsService: { getSettings: read, updateSettings: jest.fn().mockResolvedValue({}) },
      } as any),
    before: [PAYROLL_SETTINGS],
    saved: { ...PAYROLL_SETTINGS, pila_operator: 'operador-leido' },
    truth: 'operador-leido',
  },
  {
    name: 'generate_exogenous_report',
    args: { fiscal_year: 2025, format_code: '1001' },
    build: (read) =>
      createWithholdingTools({
        exogenousService: { findOne: read, generateReport: jest.fn().mockResolvedValue({ id: 5 }) },
      } as any),
    before: [],
    saved: { id: 5, status: 'generated', total_amount: 777 },
    truth: '777',
  },
  {
    name: 'submit_exogenous_report',
    args: { report_id: 5 },
    build: (read) =>
      createWithholdingTools({
        exogenousService: { findOne: read, markAsSubmitted: jest.fn().mockResolvedValue({ id: 5 }) },
      } as any),
    before: [{ id: 5, status: 'generated' }],
    saved: { id: 5, status: 'submitted', total_amount: 777 },
    truth: '777',
  },
  {
    name: 'create_tax_category',
    args: { name: 'IVA', type: 'percentage', tax_type: 'iva', rate: 19 },
    build: (read) =>
      createWithholdingTools({
        taxesService: { findOne: read, create: jest.fn().mockResolvedValue({ id: 5 }) },
      } as any),
    before: [],
    saved: { id: 5, name: 'nombre-leido', tax_rates: [] },
    truth: 'nombre-leido',
  },
  {
    name: 'update_tax_category',
    args: { category_id: 5, name: 'IVA' },
    build: (read) =>
      createWithholdingTools({
        taxesService: { findOne: read, update: jest.fn().mockResolvedValue({ id: 5 }) },
      } as any),
    before: [{ id: 5 }],
    saved: { id: 5, name: 'nombre-leido' },
    truth: 'nombre-leido',
  },
  {
    name: 'execute_year_end_close',
    args: { period_year: 2025 },
    build: (read) =>
      createYearEndCloseVexTools({
        ...FISCAL,
        closeService: {
          simulateAnnualClose: jest
            .fn()
            .mockResolvedValue({ period_year: 2025, year_ended: true, can_close: true, checks: [] }),
          createCloseSession: jest.fn().mockResolvedValue({ id: 5, status: 'ready' }),
          close: jest.fn().mockResolvedValue({ status: 'closed' }),
          findOne: read,
        },
      } as any),
    before: [],
    saved: { id: 5, status: 'closed', closed_at: '2019-07-07T00:00:00Z' },
    truth: '2019',
  },
  {
    name: 'create_journal_entry',
    args: {
      fiscal_period_id: 2,
      entry_date: '2027-01-15',
      description: 'Ajuste de caja',
      lines: [
        { account_code: '110505', debit: 10 },
        { account_code: '413505', credit: 10 },
      ],
    },
    build: (read) =>
      createAccountingTools({
        ...ENTITY_LABEL,
        fiscalPeriodsService: {
          findOne: jest.fn().mockResolvedValue({ id: 2, name: 'Enero', status: 'open' }),
        },
        chartOfAccountsService: {
          findByCode: jest.fn(async (code: string) => ({
            id: Number(code), code, name: code, accepts_entries: true,
          })),
        },
        journalEntriesService: { findOne: read, create: jest.fn().mockResolvedValue({ id: 5 }) },
      } as any),
    before: [],
    saved: { id: 5, status: 'draft', total_debit: 777 },
    truth: '777',
  },
  {
    name: 'update_employee_fiscal_profile',
    args: { employee_document: '123', dependents_count: 2 },
    build: (read) =>
      createPayrollVexTools({
        employeesService: {
          findAll: jest
            .fn()
            .mockResolvedValue({ data: [{ id: 3, first_name: 'Ana', document_number: '123' }] }),
        },
        employeeFiscalProfileService: {
          findCurrent: read,
          upsert: jest.fn().mockResolvedValue({}),
        },
      } as any),
    before: [{ dependents_count: 1, retention_procedure: 'proc1' }],
    saved: { dependents_count: 777, retention_procedure: 'proc1' },
    truth: '777',
  },
  {
    name: 'reopen_fiscal_period',
    args: { period_year: 2025, period_month: 11, reason: 'Falta registrar una factura de noviembre' },
    build: (read) => {
      jest.spyOn(RequestContextService, 'isOwnerOrAdmin').mockReturnValue(true);
      return createYearEndCloseVexTools({
        ...FISCAL,
        closeService: {
          list: jest
            .fn()
            .mockResolvedValue([{ id: 5, close_type: 'monthly', status: 'closed', period_month: 11 }]),
          reopen: jest.fn().mockResolvedValue({ id: 5, status: 'reopened' }),
          findOne: read,
        },
      } as any);
    },
    before: [],
    saved: { id: 5, status: 'reopened', reopen_reason: 'motivo-leido' },
    truth: 'motivo-leido',
  },
];

describe('las escrituras responden lo que quedó guardado', () => {
  afterEach(() => jest.restoreAllMocks());

  const run = async ({ name, args, build, before }: Case, last: (m: jest.Mock) => void) => {
    const read = jest.fn();
    for (const value of before) read.mockResolvedValueOnce(value);
    last(read);
    const tool = build(read).find((t) => t.name === name)!;
    return JSON.parse(await tool.handler!(args, CONTEXT as any));
  };

  it.each(CASES.map((c) => [`${c.name} ${c.label ?? c.args.action ?? ''}`.trim(), c] as const))('%s', async (_name, c) => {
    const answer = await run(c, (read) => read.mockResolvedValue(c.saved));
    expect(answer.verificado).toBe(true);
    expect(JSON.stringify(answer.quedo)).toContain(c.truth);
  });

  it.each(CASES.map((c) => [`${c.name} ${c.label ?? c.args.action ?? ''}`.trim(), c] as const))(
    '%s: si no puede releer lo dice, y no responde un error que invite a repetir',
    async (_name, c) => {
      const answer = await run(c, (read) => read.mockRejectedValue(new Error('timeout')));
      expect(answer.error).toBeUndefined();
      expect(answer.verificado).toBe(false);
      expect(answer.nota).toMatch(/No lo repitas/);
    },
  );

  const call = async (tools: RegisteredTool[], name: string, args: Record<string, unknown>) =>
    JSON.parse(await tools.find((t) => t.name === name)!.handler!(args, CONTEXT as any));

  it.each([
    ['leído de nuevo', { ...AR, status: 'written_off', balance: 60 }],
    ['de la fila que devolvió el castigo, si no pudo releer', null],
  ])('write_off_receivable: un abono de último momento no deja dos valores: usa el saldo %s', async (_name, saved) => {
    const findOne = jest.fn().mockResolvedValueOnce(AR).mockResolvedValue(saved);
    const answer = await call(
      createReceivablesVexTools({
        accountsReceivableService: {
          findOne,
          writeOff: jest.fn().mockResolvedValue({ ...AR, status: 'written_off', balance: 60 }),
        },
        agingService: { getAgingDetail: jest.fn().mockResolvedValue([]) },
      } as any),
      'write_off_receivable',
      { receivable_id: 4, reason: 'cliente ilocalizable' },
    );
    expect(answer).toMatchObject({
      written_off_amount: 60,
      balance_before: 60,
      verificado: saved !== null,
    });
  });

  it('mark_declaration_submitted: responde el radicado guardado', async () => {
    const findOne = jest
      .fn()
      .mockResolvedValueOnce({ id: 5, status: 'approved' })
      .mockResolvedValue({ id: 5, status: 'submitted', notes: 'Radicado: 123' });
    const answer = await call(
      createFiscalTools({
        ...FISCAL,
        declarationsService: { findOne, markSubmitted: jest.fn().mockResolvedValue({ id: 5 }) },
      } as any),
      'mark_declaration_submitted',
      { draft_id: 5, submitted_at: '2026-11-20', external_reference: '123' },
    );
    expect(answer.quedo.notas).toBe('Radicado: 123');
  });

  it.each([
    ['responde con la comanda guardada', true],
    ['si no puede releerla lo dice', false],
  ])('fire_kitchen_order: %s', async (_name, readable) => {
    const tools = createKitchenTools({
      stockValidator: {
        resolveInventoryPolicy: jest.fn().mockResolvedValue({ allow_ingredient_overuse: true }),
      },
      kitchenFireService: {
        previewFire: jest.fn().mockResolvedValue({
          items: [{ order_item_id: 1, product_name: 'Sopa', quantity: 1, has_active_recipe: true, components: [] }],
        }),
        fireOrderItems: jest.fn().mockResolvedValue({ kitchen_ticket_id: 7, kitchen_ticket_ids: [7] }),
        findTicketById: readable
          ? jest.fn().mockResolvedValue({ id: 7, status: 'estado-leido', items: [] })
          : jest.fn().mockRejectedValue(new Error('timeout')),
      },
    } as any);
    const args = { order_id: 4, order_item_ids: [1] };
    const { preview_hash } = await call(tools, 'preview_kitchen_fire', args);
    const answer = await call(tools, 'fire_kitchen_order', { ...args, preview_hash });
    expect(answer.error).toBeUndefined();
    expect(answer.verificado).toBe(readable);
    expect(JSON.stringify(answer)).toContain(readable ? 'estado-leido' : 'No lo repitas');
  });

  describe('borrar una devolución', () => {
    const remove = (after: (m: jest.Mock) => void) => {
      const findOne = jest.fn().mockResolvedValueOnce(RETURN);
      after(findOne);
      return call(
        createReturnTools({
          returnOrdersService: { findOne, remove: jest.fn().mockResolvedValue({}) },
        } as any),
        'manage_return_orders',
        { action: 'delete', return_id: 5 },
      );
    };

    it('comprueba que ya no existe', async () => {
      const answer = await remove((m) => m.mockRejectedValue(new NotFoundException()));
      expect(answer).toMatchObject({ verificado: true, quedo: { eliminada: true } });
    });

    it('si sigue existiendo no dice que se eliminó', async () => {
      const answer = await remove((m) => m.mockResolvedValue(RETURN));
      expect(answer.quedo).toEqual({ eliminada: false });
      expect(answer.resumen).toMatch(/no quedó eliminada/);
    });

    it('si la lectura falla no lo da por comprobado', async () => {
      const answer = await remove((m) => m.mockRejectedValue(new Error('timeout')));
      expect(answer.verificado).toBe(false);
      expect(answer.nota).toMatch(/No lo repitas/);
      expect(answer.resumen).toMatch(/^Se envió la eliminación/);
    });
  });

  const reminderTools = (read: jest.Mock) =>
    createReminderTools({
      remindersService: {
        findOne: read,
        remove: jest.fn().mockResolvedValue({ id: 4, title: 'Llamar' }),
      },
    } as any);

  it.each([
    ['ya no aparece: comprobado', new NotFoundException(), true],
    ['no pudo leer: sin confirmar', new Error('timeout'), false],
  ])('delete_reminder: %s', async (_name, error, verificado) => {
    const read = jest.fn().mockRejectedValue(error);
    const answer = await call(reminderTools(read), 'delete_reminder', { reminder_id: 4 });
    expect(answer.error).toBeUndefined();
    expect(answer.verificado).toBe(verificado);
    expect(JSON.stringify(answer)).toContain(verificado ? '"existe":false' : 'No lo repitas');
  });

  describe('un borrado que al releer sigue ahí no se da por hecho', () => {
    const DELETIONS: Array<[string, Record<string, unknown>, (read: jest.Mock) => RegisteredTool[], unknown[], unknown]> = [
      [
        'delete_crm_tag',
        { tag_id: 2 },
        CRM_CASES.find((c) => c.name === 'delete_crm_tag')!.build,
        [[{ id: 2, name: 'VIP' }]],
        [{ id: 2, name: 'VIP' }],
      ],
      [
        'manage_tables',
        { action: 'remove', table_id: 3 },
        (read) =>
          createTablesTools({
            tablesService: {
              findOne: jest.fn().mockResolvedValue({ id: 3, name: 'Mesa 3', status: 'available' }),
              remove: jest.fn().mockResolvedValue({}),
              findAll: read,
            },
          } as any),
        [],
        { data: [{ id: 3 }] },
      ],
      [
        'manage_shipping_method',
        { action: 'remove', method_id: 6 },
        (read) =>
          createShippingTools({
            methodsService: { findOne: read, removeFromStore: jest.fn().mockResolvedValue({}) },
          } as any),
        [{ id: 6, name: 'Moto' }],
        { id: 6, name: 'Moto' },
      ],
      ['delete_reminder', { reminder_id: 4 }, reminderTools, [], { id: 4, title: 'Llamar' }],
    ];

    it.each(DELETIONS)('%s', async (name, args, build, before, saved) => {
      const answer = await run(
        { name, args, build, before, saved, truth: '' },
        (read) => read.mockResolvedValue(saved),
      );
      expect(answer.error).toBeUndefined();
      expect(answer.verificado).toBe(false);
      expect(answer.quedo).toBeUndefined();
      expect(answer.nota).toContain('todavía aparece');
      const output = JSON.stringify(answer);
      expect(withUnconfirmedNotice(output, 'Eliminada.', 300)).toMatch(/^Sin confirmar/);
      expect(readBackLine(output)).toMatch(/^sin confirmar\. .*no quedó eliminado/);
    });
  });

  it('los estados releídos se dicen en español', async () => {
    const estado = async (name: string, status: string) => {
      const c = CASES.find((entry) => entry.name === name)!;
      const saved = { ...(c.saved as object), status };
      const { quedo } = await run(c, (read) => read.mockResolvedValue(saved));
      return quedo.estado ?? quedo.status;
    };
    expect(await estado('submit_exogenous_report', 'submitted')).toBe('Enviado');
    expect(await estado('approve_payroll', 'approved')).toBe('Aprobada');
    expect(await estado('pay_settlement', 'paid')).toBe('Pagada');
    expect(await estado('approve_advance', 'repaying')).toBe('En descuento');
    expect(await estado('create_payroll_novelty', 'applied')).toBe('Aplicada');
    expect(await estado('approve_declaration', 'submitted')).toBe('Presentada');
    // Un estado sin texto propio se muestra tal cual, no se pierde.
    expect(await estado('approve_payroll', 'nuevo')).toBe('nuevo');
  });

  describe('generate_fiscal_obligations', () => {
    const generate = (created: unknown[]) =>
      call(
        createFiscalTools({
          ...FISCAL,
          obligationsService: {
            generateForContext: jest.fn().mockResolvedValue(created),
            findOne: jest.fn().mockResolvedValue(OBLIGATION),
          },
        } as any),
        'generate_fiscal_obligations',
        { period_year: 2026 },
      );

    it('sin obligaciones no dice que comprobó algo', async () => {
      const answer = await generate([]);
      expect(answer.summary).toBe('No se generó ninguna obligación para ese periodo.');
      expect(answer).not.toHaveProperty('verificado');
      expect(answer).not.toHaveProperty('quedo');
    });

    it('con obligaciones responde lo guardado, en español', async () => {
      const answer = await generate([OBLIGATION]);
      expect(answer.verificado).toBe(true);
      expect(answer.quedo.obligaciones[0].estado).toBe('Presentada');
    });
  });

  it('un abono que no aparece en la cuenta no se da por comprobado', async () => {
    const account = { id: 4, status: 'open', balance: 10, ar_payments: [{ id: 1, amount: 1 }] };
    const answer = await call(
      createReceivablesPayablesTools({
        accountsReceivableService: {
          findOne: jest.fn().mockResolvedValue(account),
          registerPayment: jest.fn().mockResolvedValue({ payment: { id: 77 } }),
        },
      } as any),
      'collect_receivable',
      { receivable_id: 4, amount: 1, payment_method: 'cash' },
    );
    expect(answer.verificado).toBe(false);
  });

  it('si falla el rótulo de la entidad después de guardar, no dice que el periodo no se creó', async () => {
    const answer = await call(
      createAccountingTools({
        fiscalScopeService: {
          findFiscalAccountingEntityId: jest.fn().mockRejectedValue(new Error('timeout')),
        },
        fiscalPeriodsService: {
          create: jest.fn().mockResolvedValue({ id: 5 }),
          findOne: jest.fn().mockResolvedValue({ id: 5, name: 'Enero', status: 'open' }),
        },
      } as any),
      'create_fiscal_period',
      { name: 'Enero', start_date: '2027-01-01', end_date: '2027-01-31' },
    );
    expect(answer.error).toBeUndefined();
    expect(answer).toMatchObject({ verificado: true, quedo: { name: 'Enero', status: 'open' } });
  });
});
