import { Injectable } from '@nestjs/common';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { OrdersService } from '../../../orders/orders.service';
import { CreateOrderDto } from '../../../orders/dto/create-order.dto';
import { AccountsReceivableService } from '../../../accounts-receivable/accounts-receivable.service';
import { RegisterArPaymentInput } from '../../../accounts-receivable/dto/register-ar-payment.dto';
import {
  ProductLike,
  VariantLike,
  resolveVariantEffectivePrice,
} from '../../../taxes/utils/final-price.util';
import {
  WorkflowActionContext,
  WorkflowActionGroup,
  WorkflowActionHandlerMap,
  WorkflowActionInputError,
  WorkflowActionResult,
  actionInputs,
  must,
  returnedId,
  validated,
} from './workflow-action.types';

const PAYMENT_MIN_AMOUNT = 0.01;

/** Shelf-price fields of a product or variant (same ladder as the POS). */
const PRICE_SELECT = {
  is_on_sale: true,
  sale_price: true,
  service_pricing_type: true,
  service_duration_minutes: true,
} as const;

/**
 * Rows read with PRICE_SELECT (the scoped client is untyped). Prices arrive as
 * Prisma decimals; the shelf-price ladder reads them with `Number()`.
 */
type ProductRow = ProductLike & { name: string };
type VariantRow = VariantLike & { name: string | null };

/**
 * QUI-1225 (F1, decision 25 of Rafael): concrete ERP functions as nodes and
 * AI tools: «Vender» and «Cobrar cartera». Each one runs through the same
 * domain service as the screen, as the publisher of the flow.
 */
@Injectable()
export class WorkflowSalesActions implements WorkflowActionGroup {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly orders: OrdersService,
    private readonly receivables: AccountsReceivableService,
  ) {}

  readonly handlers: WorkflowActionHandlerMap = {
    'vendix.order.create': (ctx) => this.createOrder(ctx),
    'vendix.receivable.register_payment': (ctx) => this.registerReceivablePayment(ctx),
  };

  /**
   * One-line sale, as Vex's create_order builds it (subtotal = total of the
   * line; the service applies its own rules: stock reservation, oversell,
   * customer). Without a unit price it uses the shelf price of the product
   * or its variant. `record_id` is the order created.
   */
  private async createOrder(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const input = actionInputs('vendix.order.create', ctx.map);
    const productId = must(input.id('product_id'), 'product_id');
    const quantity = must(input.int('quantity'), 'quantity');
    const variantId = input.id('product_variant_id');
    const declaredPrice = input.money('unit_price');
    const customerId = input.id('customer_id');
    const notes = input.text('notes', 500);

    const created = await ctx.asPublisher(async () => {
      const line = await this.productLine(productId, variantId);
      const unitPrice = declaredPrice ?? line.shelfPrice;
      const total = Math.round(quantity * unitPrice * 100) / 100;
      // A declared price is an edited price, as in the POS: the order keeps the
      // mark and the flow as its reason, and the orders service applies the
      // same rule as `POST /store/orders` (product allows editing its price and
      // the publisher holds `store:pos:price_override`). A price equal to the
      // shelf price is not an edit: the service drops the mark.
      const dto = validated(CreateOrderDto, {
        ...(customerId !== undefined && { customer_id: customerId }),
        ...(notes && { notes }),
        subtotal: total,
        total_amount: total,
        items: [
          {
            product_id: productId,
            ...(variantId !== undefined && { product_variant_id: variantId }),
            product_name: line.name,
            quantity,
            unit_price: unitPrice,
            total_price: total,
            ...(declaredPrice !== undefined && {
              is_price_overridden: true,
              price_override_reason: `Precio indicado por el flujo ${ctx.instance.reference}`,
            }),
          },
        ],
      });
      return this.orders.create(
        dto,
        { id: ctx.actingUserId },
        { enforcePriceOverridePermission: true },
      );
    });
    return { record_id: returnedId(created, 'Order service') };
  }

  /** Name and shelf price of the product (or its variant) in the store. */
  private async productLine(
    productId: number,
    variantId: number | undefined,
  ): Promise<{ name: string; shelfPrice: number }> {
    const product = (await this.prisma.products.findFirst({
      where: { id: productId },
      select: { name: true, base_price: true, product_type: true, ...PRICE_SELECT },
    })) as ProductRow | null;
    if (!product) {
      throw new WorkflowActionInputError(`"product_id" ${productId} is not a product of the store`);
    }
    let variant: VariantRow | null = null;
    if (variantId !== undefined) {
      const found = (await this.prisma.product_variants.findFirst({
        where: { id: variantId, product_id: productId },
        select: { name: true, price_override: true, ...PRICE_SELECT },
      })) as VariantRow | null;
      if (!found) {
        throw new WorkflowActionInputError(
          `"product_variant_id" ${variantId} is not a variant of product ${productId}`,
        );
      }
      variant = found;
    }
    const shelfPrice = resolveVariantEffectivePrice(variant, product);
    const name = variant?.name ? `${product.name} - ${variant.name}` : product.name;
    return { name, shelfPrice: Math.round(shelfPrice * 100) / 100 };
  }

  /**
   * Payment of a receivable. A manual payment is money this person receives,
   * so the service applies the store's cash-session rule (the node fails with
   * its message; it never opens a session). `record_id` is the payment row.
   */
  private async registerReceivablePayment(
    ctx: WorkflowActionContext,
  ): Promise<WorkflowActionResult> {
    const input = actionInputs('vendix.receivable.register_payment', ctx.map);
    const receivableId = must(input.id('receivable_id'), 'receivable_id');
    const amount = must(input.money('amount'), 'amount');
    if (amount < PAYMENT_MIN_AMOUNT) {
      throw new WorkflowActionInputError(
        `"amount" must be at least ${PAYMENT_MIN_AMOUNT} (got "${amount}")`,
      );
    }
    const paymentMethod = input.text('payment_method', 100);
    const reference = input.text('reference', 200);
    const dto: RegisterArPaymentInput = {
      amount,
      ...(paymentMethod && { payment_method: paymentMethod }),
      ...(reference && { reference }),
      notes: `Registrado por el flujo ${ctx.instance.reference}`,
    };
    const result = await ctx.asPublisher(() =>
      this.receivables.registerPayment(receivableId, dto, ctx.actingUserId),
    );
    return { record_id: returnedId(paymentOf(result), 'Receivable payment') };
  }
}

/** `registerPayment` returns `{ payment, ar }`. */
function paymentOf(result: unknown): unknown {
  return (result as { payment?: unknown } | null)?.payment ?? null;
}
