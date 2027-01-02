import { Injectable, Logger, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  conversationOfInstance,
  startedFromWhatsappChat,
} from '../../inbound/workflow-whatsapp-conversation';
import { CrmConversationsService } from '../../../customers/crm/conversations/crm-conversations.service';
import { PRICE_SELECT } from './chat-catalog';
import {
  ChatLine,
  ChatSaleContact,
  ChatSaleLine,
  SaidInSale,
  chatLinesOf,
  chatSaleContact,
  chatSaleLines,
  chatSaleNotes,
  contactText,
  recentSameSale,
  refusePricedOptions,
} from './chat-sale.util';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import {
  resolveStoreTimezone,
  zonedWallClockToUtc,
} from '../../../../../common/utils/store-timezone.util';
import { requestKitchenAutoFire } from '../../../kitchen-fire/kitchen-auto-fire.util';
import { OrdersService } from '../../../orders/orders.service';
import { CreateOrderDto } from '../../../orders/dto/create-order.dto';
import { ApplyOrderCouponDto } from '../../../orders/dto/apply-order-coupon.dto';
import { QuotationsService } from '../../../quotations/quotations.service';
import { CreateQuotationDto } from '../../../quotations/dto/create-quotation.dto';
import { ProductOptionsService } from '../../../product-options/product-options.service';
import { PaymentLinksService } from '../../../payment-links/payment-links.service';
import { CreatePaymentLinkDto } from '../../../payment-links/dto/create-payment-link.dto';
import { isStoreCustomer } from '../../../customers/crm/shared/crm-access';
import { orderBalanceDue } from '../../../orders/shared/pending-balance.util';
import { COMPLETED_REFUNDS_NET_SELECT } from '../../../orders/shared/refund-cancelled-lines.util';
import { AccountsReceivableService } from '../../../accounts-receivable/accounts-receivable.service';
import { RegisterArPaymentInput } from '../../../accounts-receivable/dto/register-ar-payment.dto';
import { withKnownMethod } from '../../../vendix-whatsapp-assistant/approval-details';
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

/** Shown in the request history when an old flow collects without a method. */
const NO_METHOD_WARNING =
  'El abono quedó registrado, pero este flujo no dice el medio de pago: en contabilidad queda en Caja, con un aviso para revisarlo. Elige el medio en la acción «Cobrar cartera» y publica el flujo.';

/** The method as the screen names it («efectivo» → `cash`); `null`: missing or not clear. */
export function receivablePaymentMethod(said: unknown): string | null {
  const known = withKnownMethod('collect_receivable', { payment_method: said });
  return typeof known?.payment_method === 'string' ? known.payment_method : null;
}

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
/** Fields of a sale the canonical unpaid-balance rule reads. */
type UnpaidBalanceOrder = Parameters<typeof orderBalanceDue>[0];

@Injectable()
export class WorkflowSalesActions implements WorkflowActionGroup {
  private readonly logger = new Logger(WorkflowSalesActions.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly orders: OrdersService,
    private readonly receivables: AccountsReceivableService,
    private readonly quotations: QuotationsService,
    private readonly paymentLinks: PaymentLinksService,
    @Optional() private readonly eventEmitter?: EventEmitter2,
    // QUI-1547: note of what was created in the chat (lights up «Orden creada»).
    @Optional() private readonly conversations?: CrmConversationsService,
    // QUI-1547: what a product makes choose or charges apart.
    @Optional() private readonly productOptions?: ProductOptionsService,
  ) {}

  /**
   * The customer of a sale or quotation built by a flow (or by the AI, which
   * gets ids from a conversation) must be a customer of THIS store: `users`
   * is global and the orders/quotations services only check that the user
   * exists. Same rule as the CRM (`isStoreCustomer`, store-scoped
   * `store_users`) and the customer search of the flows. Runs inside
   * `asPublisher`, so the scoped client is in the instance's store.
   */
  private async assertStoreCustomer(customerId: number | undefined, of: string): Promise<void> {
    if (customerId === undefined) return;
    if (!(await isStoreCustomer(this.prisma, customerId))) {
      throw new WorkflowActionInputError(`El cliente ${of} no existe en esta tienda.`);
    }
  }

  /** QUI-1533: what a flow sells inside a WhatsApp chat says it came from WhatsApp. */
  private fromWhatsappChat(ctx: WorkflowActionContext): Promise<boolean> {
    return startedFromWhatsappChat(
      this.prisma.withoutScope() as never,
      ctx.instance.store_id,
      ctx.instance,
    );
  }

  readonly handlers: WorkflowActionHandlerMap = {
    'vendix.order.create': (ctx) => this.createOrder(ctx),
    'vendix.receivable.register_payment': (ctx) => this.registerReceivablePayment(ctx),
    'vendix.quotation.create': (ctx) => this.createQuotation(ctx),
    'vendix.quotation.convert_to_order': (ctx) => this.convertQuotation(ctx),
    'vendix.order.apply_coupon': (ctx) => this.applyCoupon(ctx),
    'vendix.payment_link.create': (ctx) => this.createPaymentLink(ctx),
  };

  /** Keys that only exist on a WhatsApp chat sale (`vendix.order.create` / `vendix.quotation.create`). */
  private static readonly CHAT_SALE_KEYS = [
    'delivery_type',
    'delivery_address',
    'payment_method',
    'contact_name',
    'contact_phone',
  ] as const;

  private singleChatLineFrom(
    capability: 'vendix.order.create' | 'vendix.quotation.create',
    map: Record<string, unknown>,
  ): { lines: ChatLine[]; declaredPrice?: number } | null {
    const lines = chatLinesOf(map);
    const input = actionInputs(capability, map);
    const declaredPrice = input.money('unit_price');
    if (lines) return { lines, ...(lines.length === 1 && declaredPrice !== undefined && { declaredPrice }) };
    if (!WorkflowSalesActions.CHAT_SALE_KEYS.some((key) => map[key] !== undefined)) return null;
    const productId = must(input.id('product_id'), 'product_id');
    const quantity = must(input.int('quantity'), 'quantity');
    const variantId = input.id('product_variant_id');
    return {
      lines: [{ product_id: productId, quantity, ...(variantId !== undefined && { product_variant_id: variantId }) }],
      ...(declaredPrice !== undefined && { declaredPrice }),
    };
  }

  /**
   * One-line sale, as Vex's create_order builds it (subtotal = total of the
   * line; the service applies its own rules: stock reservation, oversell,
   * customer). Without a unit price it uses the shelf price of the product
   * or its variant. `record_id` is the order created.
   */
  private async createOrder(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const chatSale = this.singleChatLineFrom('vendix.order.create', ctx.map);
    if (chatSale) return this.createChatOrder(ctx, chatSale.lines, chatSale.declaredPrice);
    const input = actionInputs('vendix.order.create', ctx.map);
    const productId = must(input.id('product_id'), 'product_id');
    const quantity = must(input.int('quantity'), 'quantity');
    const variantId = input.id('product_variant_id');
    const declaredPrice = input.money('unit_price');
    const customerId = input.id('customer_id');
    const notes = input.text('notes', 500);

    const fromWhatsapp = await this.fromWhatsappChat(ctx);
    const created = await ctx.asPublisher(async () => {
      await this.assertStoreCustomer(customerId, 'de la venta');
      const line = await this.productLine(productId, variantId);
      const unitPrice = declaredPrice ?? line.shelfPrice;
      const total = Math.round(quantity * unitPrice * 100) / 100;
      // A declared price is an edited price, as in the POS: the order keeps the
      // mark and the flow as its reason, and the orders service applies the
      // same rule as `POST /store/orders` (product allows editing its price and
      // the publisher holds `store:pos:price_override`). A price equal to the
      // shelf price is not an edit: the service drops the mark.
      const dto = validated(CreateOrderDto, {
        ...(fromWhatsapp && { channel: 'whatsapp' }),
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
        { enforcePriceOverridePermission: true, created_by_flow: true },
      );
    });
    return { record_id: returnedId(created, 'Order service') };
  }

  /**
   * One-line quotation built like the sale: shelf price of the product (or
   * variant) unless a price is declared. The service computes totals and
   * taxes and the quotation is born as a draft. `record_id` is the quotation.
   */
  private async createQuotation(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const chatSale = this.singleChatLineFrom('vendix.quotation.create', ctx.map);
    if (chatSale) return this.createChatQuotation(ctx, chatSale.lines, chatSale.declaredPrice);
    const input = actionInputs('vendix.quotation.create', ctx.map);
    const productId = must(input.id('product_id'), 'product_id');
    const quantity = must(input.int('quantity'), 'quantity');
    const variantId = input.id('product_variant_id');
    const declaredPrice = input.money('unit_price');
    const customerId = input.id('customer_id');
    const validUntil = input.date('valid_until');
    const notes = input.text('notes', 500);

    const fromWhatsapp = await this.fromWhatsappChat(ctx);
    const created = await ctx.asPublisher(async () => {
      await this.assertStoreCustomer(customerId, 'de la cotización');
      const line = await this.productLine(productId, variantId);
      const unitPrice = declaredPrice ?? line.shelfPrice;
      const total = Math.round(quantity * unitPrice * 100) / 100;
      const dto = validated(CreateQuotationDto, {
        ...(fromWhatsapp && { channel: 'whatsapp' }),
        destination: 'sale',
        ...(customerId !== undefined && { customer_id: customerId }),
        ...(validUntil && { valid_until: validUntil }),
        ...(notes && { notes }),
        items: [
          {
            product_id: productId,
            ...(variantId !== undefined && { product_variant_id: variantId }),
            product_name: line.name,
            quantity,
            unit_price: unitPrice,
            total_price: total,
          },
        ],
      });
      return this.quotations.create(dto);
    });
    return { record_id: returnedId(created, 'Quotation service') };
  }

  /**
   * QUI-1547 · The order of a WhatsApp chat: every product the customer asked
   * for, at the catalog price, with the contact, delivery and payment they
   * agreed in its notes. Without a linked customer it carries their name. The
   * same order a moment later returns the one already created; a different one
   * goes to a person, who knows if it corrects the first.
   */
  private async createChatOrder(
    ctx: WorkflowActionContext,
    lines: ChatLine[],
    declaredPrice?: number,
  ): Promise<WorkflowActionResult> {
    const input = actionInputs('vendix.order.create', ctx.map);
    const customerId = input.id('customer_id');
    const address = input.text('delivery_address', 300);
    const delivery =
      input.enum<'pickup' | 'home_delivery'>('delivery_type') ?? (address ? 'home_delivery' : undefined);
    if (delivery === 'home_delivery' && !address) {
      throw new WorkflowActionInputError('Falta la dirección de entrega del domicilio. Pídela al cliente.');
    }
    const payment = input.text('payment_method', 100);
    const said = input.text('notes', 500);

    return ctx.asPublisher(async () => {
      await this.assertStoreCustomer(customerId, 'de la venta');
      const { conversationId, contact } = await this.chatContact(ctx, input);
      const sale = await this.chatSale(ctx, lines, 'order', said);
      if (declaredPrice !== undefined && sale.length === 1) {
        const line = sale[0];
        line.item.unit_price = declaredPrice;
        line.item.total_price = Math.round(line.item.quantity * declaredPrice * 100) / 100;
        line.receipt.total = line.item.total_price;
      }
      const shown = { delivery_type: delivery ?? null, delivery_address: address ?? null, payment_method: payment ?? null };
      const deliveryText =
        delivery === 'home_delivery' ? 'Domicilio' : delivery === 'pickup' ? 'Recoge en la tienda' : null;
      const agreed = { Entrega: deliveryText, Dirección: address, 'Medio de pago': payment, Nota: said };
      const repeated = await this.repeatedSale(ctx, 'order', conversationId, sale, {
        contact: saidContact(input),
        notes: agreed,
      });
      if (repeated) return repeated;
      const total = saleTotal(sale);
      const dto = validated(CreateOrderDto, {
        channel: 'whatsapp',
        ...(customerId !== undefined
          ? { customer_id: customerId }
          : contact.name || contact.phone
            ? { customer_alias: (contact.name ?? contact.phone)!.slice(0, 100) }
            : {}),
        ...(delivery && { delivery_type: delivery }),
        ...chatSaleNotes([
          ['Entrega', deliveryText],
          ['Dirección', address],
          ['Contacto', contactText(contact)],
          ['Medio de pago', payment],
          ['Nota', said],
        ]),
        subtotal: total,
        total_amount: total,
        items: sale.map(({ item, product_type }) => ({
          ...item,
          ...(declaredPrice !== undefined && sale.length === 1 && {
            is_price_overridden: true,
            price_override_reason: `Precio indicado por el flujo ${ctx.instance.reference}`,
          }),
          // A dish to deliver waits for its dispatch: the order service asks the line.
          ...(product_type === 'prepared' && { product_type }),
        })),
      });
      const created = await this.orders.create(
        dto,
        { id: ctx.actingUserId },
        {
          enforcePriceOverridePermission: true,
          created_by_flow: true,
          // The chat charges nothing: whoever delivers it has to collect it, and needs the address.
          ...(delivery === 'home_delivery' && { unpaid_delivery: true, delivery_address: address }),
        },
      );
      const recordId = returnedId(created, 'Order service');
      const order = created as { order_number?: string; grand_total?: unknown };
      const noted = await this.noteInChat(
        conversationId,
        `La IA creó la orden ${order.order_number ?? `#${recordId}`} con lo acordado en este chat.`,
        { business_ref_type: 'order', business_ref_id: recordId },
      );
      return {
        record_id: recordId,
        receipt: {
          ...chatReceipt('order', order.order_number, order.grand_total, sale),
          ...shown,
          shipping_included: false,
        },
        noted,
      };
    });
  }

  /** QUI-1547 · The quotation of a WhatsApp chat, with every product asked for. */
  private async createChatQuotation(
    ctx: WorkflowActionContext,
    lines: ChatLine[],
    declaredPrice?: number,
  ): Promise<WorkflowActionResult> {
    const input = actionInputs('vendix.quotation.create', ctx.map);
    const customerId = input.id('customer_id');
    const validUntil = input.date('valid_until');
    const said = input.text('notes', 500);

    return ctx.asPublisher(async () => {
      await this.assertStoreCustomer(customerId, 'de la cotización');
      const { conversationId, contact } = await this.chatContact(ctx, input);
      const sale = await this.chatSale(ctx, lines, 'quotation', said);
      if (declaredPrice !== undefined && sale.length === 1) {
        const line = sale[0];
        line.item.unit_price = declaredPrice;
        line.item.total_price = Math.round(line.item.quantity * declaredPrice * 100) / 100;
        line.receipt.total = line.item.total_price;
      }
      const repeated = await this.repeatedSale(ctx, 'quotation', conversationId, sale, {
        // The quotation of a linked customer does not keep the contact.
        contact: customerId === undefined ? saidContact(input) : {},
        notes: { Nota: said },
      });
      if (repeated) return repeated;
      const dto = validated(CreateQuotationDto, {
        channel: 'whatsapp',
        destination: 'sale',
        ...(customerId !== undefined && { customer_id: customerId }),
        ...(validUntil && { valid_until: validUntil }),
        ...chatSaleNotes([
          ['Contacto', customerId === undefined ? contactText(contact) : null],
          ['Nota', said],
        ]),
        items: sale.map(({ item }) => item),
      });
      const created = await this.quotations.create(dto);
      const recordId = returnedId(created, 'Quotation service');
      const quotation = created as { quotation_number?: string; grand_total?: unknown };
      const noted = await this.noteInChat(
        conversationId,
        `La IA creó la cotización ${quotation.quotation_number ?? `#${recordId}`} con lo acordado en este chat.`,
        { business_ref_type: 'quotation', business_ref_id: recordId },
      );
      return {
        record_id: recordId,
        receipt: chatReceipt('quotation', quotation.quotation_number, quotation.grand_total, sale),
        noted,
      };
    });
  }

  /** The lines at the catalog price, only when that price is the whole price. */
  private async chatSale(
    ctx: WorkflowActionContext,
    lines: ChatLine[],
    what: 'order' | 'quotation',
    note: string | undefined,
  ): Promise<ChatSaleLine[]> {
    const sale = await chatSaleLines(this.prisma, lines, what);
    if (this.productOptions) await refusePricedOptions(this.productOptions, ctx.instance.store_id, sale, note);
    return sale;
  }

  /** The same sale created in this chat a moment ago, as its result. */
  private async repeatedSale(
    ctx: WorkflowActionContext,
    kind: 'order' | 'quotation',
    conversationId: number | null,
    sale: ChatSaleLine[],
    said: SaidInSale,
  ): Promise<WorkflowActionResult | null> {
    const found = await recentSameSale(this.prisma, kind, ctx.instance.store_id, conversationId, sale, said);
    if (!found) return null;
    return {
      record_id: found.id,
      receipt: {
        ...chatReceipt(kind, found.number, found.grand_total, sale),
        already_created: true,
        message: 'Ya existía: no se creó otro. Si el cliente quiere uno más igual, pasa el chat a una persona.',
      },
      noted: true,
    };
  }

  private async chatContact(
    ctx: WorkflowActionContext,
    input: ReturnType<typeof actionInputs>,
  ): Promise<{ conversationId: number | null; contact: ChatSaleContact }> {
    const conversationId = await conversationOfInstance(
      this.prisma.withoutScope() as never,
      ctx.instance.store_id,
      ctx.instance.id,
    );
    const contact = await chatSaleContact(this.prisma, ctx.instance.store_id, conversationId, saidContact(input));
    return { conversationId, contact };
  }

  /** Best effort: the record already exists, a note never undoes it. */
  private async noteInChat(
    conversationId: number | null,
    body: string,
    ref: { business_ref_type: 'order' | 'quotation'; business_ref_id: number },
  ): Promise<boolean> {
    if (!conversationId || !this.conversations) return false;
    try {
      return (await this.conversations.addSystemNote(conversationId, body, ref)) !== null;
    } catch (e) {
      this.logger.warn(`Note of ${ref.business_ref_type} ${ref.business_ref_id} failed: ${(e as Error)?.message}`);
      return false;
    }
  }

  /**
   * Converts an accepted quotation into a sale; the service refuses the rest
   * (not accepted, no customer). `record_id` is the order created.
   */
  private async convertQuotation(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const input = actionInputs('vendix.quotation.convert_to_order', ctx.map);
    const quotationId = must(input.id('quotation_id'), 'quotation_id');
    const fromWhatsapp = await this.fromWhatsappChat(ctx);
    const converted = await ctx.asPublisher(() =>
      fromWhatsapp
        ? this.quotations.convertToOrder(quotationId, { channel: 'whatsapp' })
        : this.quotations.convertToOrder(quotationId),
    );
    const orderId = (converted as { converted_order_id?: unknown } | null)?.converted_order_id;
    const record_id = returnedId({ id: orderId }, 'Quotation conversion');
    // QUI-1484: like the sale a flow creates, it goes to the kitchen by itself.
    requestKitchenAutoFire(this.eventEmitter, {
      store_id: ctx.instance.store_id,
      order_id: Number(record_id),
      source: 'vex',
    });
    return { record_id };
  }

  /** The coupons service decides (unpaid order, valid code); an empty code is an input error. */
  private async applyCoupon(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const input = actionInputs('vendix.order.apply_coupon', ctx.map);
    const orderId = must(input.id('order_id'), 'order_id');
    const couponCode = must(input.text('coupon_code', 50), 'coupon_code');
    const dto = validated(ApplyOrderCouponDto, { coupon_code: couponCode });
    await ctx.asPublisher(() => this.orders.applyOrderCoupon(orderId, dto));
    return { record_id: orderId };
  }

  /** Last second of `day` (YYYY-MM-DD) in the store's time zone, as ISO UTC. */
  private async endOfStoreDay(ctx: WorkflowActionContext, day: string): Promise<string> {
    const tz = await ctx.asPublisher(() =>
      resolveStoreTimezone(this.prisma, ctx.instance.store_id),
    );
    const [y, m, d] = day.split('-').map(Number);
    return zonedWallClockToUtc(y, m, d, 23, 59, 59, 0, tz).toISOString();
  }

  /**
   * Wompi payment link of the store, single use, without shipping. Without an
   * amount the customer types it. When Wompi is not configured the service
   * throws and its message is kept. `record_id` is the link. The
   * service rejects a sale of another store (review r1 H3).
   */
  private async createPaymentLink(ctx: WorkflowActionContext): Promise<WorkflowActionResult> {
    const input = actionInputs('vendix.payment_link.create', ctx.map);
    const name = must(input.text('name', 255), 'name');
    const amount = input.money('amount');
    const description = input.text('description');
    const orderId = input.id('order_id');
    const expiresAt = input.date('expires_at');
    const expires = expiresAt ? await this.endOfStoreDay(ctx, expiresAt) : undefined;
    const response = await ctx.asPublisher(async () => {
      const charged = orderId === undefined ? amount : await this.orderCharge(orderId, amount);
      const dto = validated(CreatePaymentLinkDto, {
        name,
        description: description ?? name,
        single_use: true,
        collect_shipping: false,
        amount_in_cents: charged === undefined ? null : Math.round(charged * 100),
        ...(orderId !== undefined && { order_id: orderId }),
        ...(expires && { expires_at: expires }),
      });
      return this.paymentLinks.create(dto);
    });
    const link = ((response as { data?: unknown } | null)?.data ?? null) as {
      id?: unknown;
      checkout_url?: unknown;
    } | null;
    const id = returnedId(link, 'Payment link service');
    const url = typeof link?.checkout_url === 'string' ? link.checkout_url : null;
    const values: Record<string, unknown> = { id, url };
    const fields: Record<string, unknown> = {};
    for (const [field, path] of Object.entries(ctx.output ?? {})) {
      if (values[path] !== undefined && values[path] !== null) fields[field] = values[path];
    }
    return { record_id: id, fields, data: { id, url } };
  }

  /**
   * Amount of a link tied to a sale: what is still unpaid when the flow gives
   * none, and never more than it, so a flow or the AI cannot tie a link of
   * any value to the sale. `remaining_balance` alone is not the balance: POS
   * and «Vender» sales are born with the schema default 0 while unpaid
   * (review r3 H1), so the canonical rule `orderBalanceDue` decides, the same
   * balance the order screen shows: no settled payment → grand total; credit
   * sale → its `remaining_balance` (the receivable); cancelled or fully
   * refunded → 0, even though the column is kept for «Reactivar». The interest a
   * refunded credit sale may still owe (QUI-1398) is only paid in Cartera, so it
   * gets no link. The service
   * still checks the sale is of the store; here `orders` is scoped too, so a
   * foreign sale is simply not found.
   */
  private async orderCharge(orderId: number, amount: number | undefined): Promise<number> {
    const order = (await this.prisma.orders.findFirst({
      where: { id: orderId },
      select: {
        state: true,
        grand_total: true,
        tip_amount: true,
        remaining_balance: true,
        payment_form: true,
        payments: { select: { id: true, state: true, amount: true, withheld_amount: true } },
        refunds: COMPLETED_REFUNDS_NET_SELECT,
      },
    })) as UnpaidBalanceOrder | null;
    if (!order) {
      throw new WorkflowActionInputError('La venta del link de pago no existe en esta tienda.');
    }
    const balance = orderBalanceDue(order);
    if (order.state === 'refunded' && balance > 0) {
      throw new WorkflowActionInputError(
        `La venta ${orderId} está reembolsada: los intereses que el cliente debe se pagan en Cartera.`,
      );
    }
    if (!(balance > 0)) {
      throw new WorkflowActionInputError(`La venta ${orderId} no tiene saldo pendiente por cobrar.`);
    }
    if (amount === undefined) return balance;
    if (amount > balance) {
      throw new WorkflowActionInputError(
        `El valor del link (${amount}) supera el saldo pendiente de la venta ${orderId} (${balance}).`,
      );
    }
    return amount;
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
   *
   * The catalog requires the method, so the editor asks for it before a flow
   * is published. A version published before that, whose map has no method
   * (or a fixed text left blank: `resolveMap` drops it), still runs: nobody chose one, so none is made up; the payment is saved
   * without it and both the request history and the accounting tray say so.
   * A map that does name the method but resolves to nothing (an empty field)
   * or to something unclear («caja») stops before saving.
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
    const said = String(ctx.map['payment_method'] ?? '').trim().slice(0, 100);
    const paymentMethod = receivablePaymentMethod(said);
    if (!paymentMethod && 'payment_method' in ctx.map) {
      throw new WorkflowActionInputError(
        `El abono no se registró: el medio de pago ${said ? `«${said}» no es claro` : 'llegó vacío'}. Debe decir efectivo, transferencia o cheque.`,
      );
    }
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
    return {
      record_id: returnedId(paymentOf(result), 'Receivable payment'),
      ...(!paymentMethod && { warnings: [NO_METHOD_WARNING] }),
      ...saleTicketOf(result),
    };
  }
}

/** Only a sale receivable points to an order; its ticket prints once settled, without waiting for an invoice. */
function saleTicketOf(result: unknown): Pick<WorkflowActionResult, 'ticket_cobro'> {
  const ar = (result as { ar?: { source_type?: string; source_id?: number | null } } | null)?.ar;
  const fromSale = ar?.source_type === 'credit_sale' || ar?.source_type === 'order';
  return fromSale && ar?.source_id ? { ticket_cobro: { order_id: Number(ar.source_id), invoice: false } } : {};
}

/** `registerPayment` returns `{ payment, ar }`. */
function paymentOf(result: unknown): unknown {
  return (result as { payment?: unknown } | null)?.payment ?? null;
}

const saidContact = (input: ReturnType<typeof actionInputs>): { name?: string; phone?: string } => ({
  name: input.text('contact_name', 100),
  phone: input.text('contact_phone', 30),
});

const saleTotal = (sale: readonly ChatSaleLine[]): number =>
  Math.round(sale.reduce((sum, line) => sum + line.item.total_price, 0) * 100) / 100;

/** What the AI confirms to the customer: the record as it was saved. */
function chatReceipt(
  kind: 'order' | 'quotation',
  number: string | undefined,
  total: unknown,
  sale: readonly ChatSaleLine[],
): Record<string, unknown> {
  return {
    kind,
    number: number ?? null,
    total: Number(total ?? 0),
    lines: sale.map((line) => line.receipt),
  };
}
