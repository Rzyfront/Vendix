import { Injectable } from '@nestjs/common';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { localDateString, resolveStoreTimezone } from '../../../../../common/utils/store-timezone.util';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { ExpensesService } from '../../../expenses/expenses.service';
import { ExpenseFlowService } from '../../../expenses/expense-flow/expense-flow.service';
import { openingDay } from '../../../expenses/expense-flow/expense-opening.service';
import { CreateExpenseDto } from '../../../expenses/dto/create-expense.dto';
import { PurchaseOrdersService } from '../../../orders/purchase-orders/purchase-orders.service';
import { CreatePurchaseOrderDto } from '../../../orders/purchase-orders/dto/create-purchase-order.dto';
import { RegisterPaymentDto } from '../../../orders/purchase-orders/dto/register-payment.dto';
import { ReceivePurchaseOrderDto } from '../../../orders/purchase-orders/dto/receive-purchase-order.dto';
import { AccountsPayableService } from '../../../accounts-payable/accounts-payable.service';
import { RegisterApPaymentDto } from '../../../accounts-payable/dto/register-ap-payment.dto';
import {
  WorkflowActionContext,
  WorkflowActionGroup,
  WorkflowActionHandlerMap,
  WorkflowActionInputError,
  WorkflowActionResult,
  actionInputs,
  must,
  returnedId,
} from './workflow-action.types';

/** Same bounds the payment DTOs enforce on the HTTP routes (no pipe runs here). */
const PAYMENT_MIN_AMOUNT = 0.01;
const PO_PAYMENT_MAX_AMOUNT = 9999999999.99;

/** QUI-1419: what the service says about an entry that waits for a closed month. */
function accountingWarnings(updated: unknown): Pick<WorkflowActionResult, 'warnings'> {
  const warnings = (updated as { accounting_warnings?: string[] } | null)?.accounting_warnings;
  return warnings?.length ? { warnings } : {};
}

function paymentAmount(amount: number | undefined, max?: number): number {
  const value = must(amount, 'amount');
  if (value < PAYMENT_MIN_AMOUNT || (max !== undefined && value > max)) {
    throw new WorkflowActionInputError(
      `"amount" must be between ${PAYMENT_MIN_AMOUNT} and ${max ?? 'the open balance'} (got "${value}")`,
    );
  }
  return value;
}

/** Vendix actions of the registry (P1.2): gastos, órdenes de compra y cuentas por pagar. */
@Injectable()
export class WorkflowPurchasingActions implements WorkflowActionGroup {
  constructor(
    private readonly expenses: ExpensesService,
    private readonly expenseFlow: ExpenseFlowService,
    private readonly purchaseOrders: PurchaseOrdersService,
    private readonly accountsPayable: AccountsPayableService,
    private readonly prisma: StorePrismaService,
  ) {}

  readonly handlers: WorkflowActionHandlerMap = {
    'vendix.expense.create': (ctx) => this.createExpense(ctx),
    'vendix.expense.approve': (ctx) => this.approveExpense(ctx),
    'vendix.expense.pay': (ctx) => this.payExpense(ctx),
    'vendix.purchase_order.create_draft': (ctx) => this.createPurchaseOrder(ctx),
    'vendix.purchase_order.approve': (ctx) => this.approvePurchaseOrder(ctx),
    'vendix.purchase_order.cancel': (ctx) => this.cancelPurchaseOrder(ctx),
    'vendix.purchase_order.receive': (ctx) => this.receivePurchaseOrder(ctx),
    'vendix.purchase_order.register_payment': (ctx) =>
      this.registerPurchaseOrderPayment(ctx),
    'vendix.payable.register_payment': (ctx) => this.registerPayablePayment(ctx),
  };

  /** Today (YYYY-MM-DD) on the store's calendar, used when the flow gives no date. */
  private async today(ctx: WorkflowActionContext): Promise<string> {
    const tz = await ctx.asPublisher(() =>
      resolveStoreTimezone(this.prisma, ctx.instance.store_id),
    );
    return localDateString(new Date(), tz);
  }

  private async createExpense(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const input = actionInputs('vendix.expense.create', ctx.map);
    const categoryId = input.id('category_id');
    const dto: CreateExpenseDto = {
      amount: must(input.money('amount'), 'amount'),
      description: must(input.text('description', 500), 'description'),
      expense_date: input.date('expense_date') ?? (await this.today(ctx)),
      ...(categoryId !== undefined && { category_id: categoryId }),
    };
    const created = await ctx.asPublisher(() => this.expenses.create(dto));
    return { record_id: returnedId(created, 'Expense service') };
  }

  private async approveExpense(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const id = must(actionInputs('vendix.expense.approve', ctx.map).id('expense_id'), 'expense_id');
    try {
      const updated = await ctx.asPublisher(() => this.expenseFlow.approve(id));
      return { record_id: returnedId(updated, 'Expense approval'), ...accountingWarnings(updated) };
    } catch (error) {
      // u5-41: only a person can say whether the opening balances include it.
      if (
        !(error instanceof VendixHttpException) ||
        error.errorCode !== ErrorCodes.EXPENSE_BEFORE_OPENING_BALANCE.code
      ) {
        throw error;
      }
      // The details travel in the body of the answer, not in the exception.
      const { details } = error.getResponse() as { details: { opening_cutoff: string } };
      const { opening_cutoff } = details;
      throw new WorkflowActionInputError(
        `El gasto #${id} sigue pendiente: es anterior a tus saldos iniciales (corte ${openingDay(opening_cutoff)}) y un flujo no puede confirmar si ya está incluido. Si lo está, anúlalo; si no, apruébalo desde Gastos.`,
      );
    }
  }

  private async payExpense(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const id = must(actionInputs('vendix.expense.pay', ctx.map).id('expense_id'), 'expense_id');
    const updated = await ctx.asPublisher(() => this.expenseFlow.pay(id));
    return { record_id: returnedId(updated, 'Expense payment'), ...accountingWarnings(updated) };
  }

  /** One-line draft; the service decides the status (it is born as draft). */
  private async createPurchaseOrder(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const input = actionInputs('vendix.purchase_order.create_draft', ctx.map);
    const notes = input.text('notes');
    const expectedDate = input.date('expected_date');
    const dto = {
      supplier_id: must(input.id('supplier_id'), 'supplier_id'),
      location_id: must(input.id('location_id'), 'location_id'),
      items: [
        {
          product_id: must(input.id('product_id'), 'product_id'),
          quantity: must(input.int('quantity'), 'quantity'),
          unit_price: must(input.money('unit_price'), 'unit_price'),
        },
      ],
      ...(notes && { notes }),
      ...(expectedDate && { expected_date: expectedDate }),
      internal_notes: `Creada por el flujo ${ctx.instance.reference}`,
    } as unknown as CreatePurchaseOrderDto;
    const created = await ctx.asPublisher(() => this.purchaseOrders.create(dto));
    return { record_id: returnedId(created, 'Purchase order service') };
  }

  private async approvePurchaseOrder(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const id = must(
      actionInputs('vendix.purchase_order.approve', ctx.map).id('purchase_order_id'),
      'purchase_order_id',
    );
    const updated = await ctx.asPublisher(() => this.purchaseOrders.approve(id));
    return { record_id: returnedId(updated, 'Purchase order approval') };
  }

  /** The reason goes to the order's internal notes; default names the request. */
  private async cancelPurchaseOrder(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const input = actionInputs('vendix.purchase_order.cancel', ctx.map);
    const id = must(input.id('purchase_order_id'), 'purchase_order_id');
    const reason =
      input.text('reason', 500) ?? `Anulada por el flujo ${ctx.instance.reference}`;
    const updated = await ctx.asPublisher(() => this.purchaseOrders.cancel(id, reason));
    return { record_id: returnedId(updated, 'Purchase order cancellation') };
  }

  /**
   * QUI-1225 (F1): receives every pending unit (ordered − received, in the
   * line's own unit, as the reception screen does) through the same service.
   * Nothing pending is a business rejection, never a fake success. A pending
   * line of a serialized product is rejected too: the flow has no serials and
   * the service would fill the pool with placeholder serials (QUI-431), so
   * those receptions stay on the reception screen.
   */
  private async receivePurchaseOrder(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const input = actionInputs('vendix.purchase_order.receive', ctx.map);
    const id = must(input.id('purchase_order_id'), 'purchase_order_id');
    const invoiceNumber = input.text('supplier_invoice_number', 100);
    const invoiceDate = input.date('supplier_invoice_date');
    const notes = input.text('notes', 500);
    await ctx.asPublisher(async () => {
      const order = (await this.purchaseOrders.findOne(id)) as {
        purchase_order_items?: {
          id: number;
          quantity_ordered: number;
          quantity_received: number;
          products?: { name?: string | null; requires_serial_numbers?: boolean | null } | null;
        }[];
      };
      const pending = (order.purchase_order_items ?? [])
        .map((line) => ({
          line,
          quantity: Number(line.quantity_ordered) - Number(line.quantity_received ?? 0),
        }))
        .filter(({ quantity }) => quantity > 0);
      const serialized = pending
        .filter(({ line }) => line.products?.requires_serial_numbers === true)
        .map(({ line }) => line.products?.name ?? `#${line.id}`);
      if (serialized.length > 0) {
        throw new WorkflowActionInputError(
          `Purchase order ${id} has serialized products pending (${serialized.join(', ')}): receive them on the reception screen with their serial numbers`,
        );
      }
      const items = pending.map(({ line, quantity }) => ({
        id: line.id,
        quantity_received: quantity,
      }));
      if (items.length === 0) {
        throw new WorkflowActionInputError(
          `Purchase order ${id} has no pending units to receive`,
        );
      }
      const dto: ReceivePurchaseOrderDto = {
        items,
        notes: notes ?? `Recibida por el flujo ${ctx.instance.reference}`,
        ...(invoiceNumber && { supplier_invoice_number: invoiceNumber }),
        ...(invoiceDate && { supplier_invoice_date: invoiceDate }),
      };
      return this.purchaseOrders.receive(id, dto);
    });
    return { record_id: id };
  }

  /** `record_id` is the payment row created. */
  private async registerPurchaseOrderPayment(
    ctx: WorkflowActionContext,
  ): Promise<WorkflowActionResult> {
    const input = actionInputs('vendix.purchase_order.register_payment', ctx.map);
    const orderId = must(input.id('purchase_order_id'), 'purchase_order_id');
    const reference = input.text('reference');
    const dto: RegisterPaymentDto = {
      amount: paymentAmount(input.money('amount'), PO_PAYMENT_MAX_AMOUNT),
      payment_date: await this.today(ctx),
      payment_method: must(input.text('payment_method', 100), 'payment_method'),
      ...(reference && { reference }),
      notes: `Registrado por el flujo ${ctx.instance.reference}`,
    };
    const payment = await ctx.asPublisher(() =>
      this.purchaseOrders.registerPayment(orderId, dto),
    );
    return { record_id: returnedId(payment, 'Purchase order payment') };
  }

  /** `record_id` is the payment row created. */
  private async registerPayablePayment(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const input = actionInputs('vendix.payable.register_payment', ctx.map);
    const payableId = must(input.id('payable_id'), 'payable_id');
    const reference = input.text('reference');
    const dto: RegisterApPaymentDto = {
      amount: paymentAmount(input.money('amount')),
      payment_method: must(input.text('payment_method', 100), 'payment_method'),
      ...(reference && { reference }),
      notes: `Registrado por el flujo ${ctx.instance.reference}`,
    };
    const result = await ctx.asPublisher(() =>
      this.accountsPayable.registerPayment(payableId, dto, ctx.actingUserId),
    );
    return { record_id: returnedId(result.payment, 'Payable payment') };
  }
}
