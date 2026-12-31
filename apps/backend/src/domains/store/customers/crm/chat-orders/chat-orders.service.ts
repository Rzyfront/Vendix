import { Injectable, Logger, Optional } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '../../../../../common/errors';
import { localDateString, resolveStoreTimezoneOrDefault } from '../../../../../common/utils/store-timezone.util';
import { geoNamesMatch } from '../../../../../common/utils/geo-name.util';
import { UNREADABLE_EDIT_BODY } from '../../../../public/meta-whatsapp/inbound/whatsapp-message-edit';
import { AIEngineService } from '../../../../../ai-engine/ai-engine.service';
import { parseAiJson } from '../../../../../ai-engine/utils/ai-json.util';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import {
  AgreedPayment,
  ChatOrderAlreadyCreatedError,
  ChatOrderOrigin,
  findChatOrders,
  overlappingChatOrders,
} from '../../../orders/order-history/chat-order-origin.util';
import { requestKitchenAutoFire } from '../../../kitchen-fire/kitchen-auto-fire.util';
import { CreatePosPaymentDto } from '../../../payments/dto/create-pos-payment.dto';
import { PaymentsService } from '../../../payments/payments.service';
import { ProductOptionsService } from '../../../product-options/product-options.service';
import { PRODUCT_NOT_PLAN_WHERE } from '../../../products/services/product-plan.util';
import { NEVER_SELLABLE_WHERE } from '../../../products/services/product-usage-nature.util';
import { ScheduleValidationService } from '../../../settings/schedule-validation.service';
import { CrmConversationsService } from '../conversations/crm-conversations.service';
import { resolveInboxViewer } from '../conversations/crm-inbox-viewer';
import { assertWhatsappMessages, ChatBookingsService, variantLabel } from './chat-bookings.service';
import {
  buildExtractionInput,
  CHAT_ORDER_APP_KEY,
  ChatOrderCalendar,
  ChatOrderExtraction,
  ChatOrderNote,
  ChatOrderSource,
  emptyExtraction,
  ExtractedLine,
  INTERNAL_NOTES_PROMPT,
  readExtraction,
} from './chat-order-extraction.util';
import {
  clearWinner,
  createMatcher,
  matchAddition,
  matchScore,
  MatchStatus,
  matchStatus,
  MatchText,
  matchText,
  OPTION_SCORE,
  rankCandidates,
  ScoredCandidate,
  withoutAgreement,
} from './chat-order-match.util';
import { matchPaymentMethod, StorePaymentOption } from './chat-order-payment.util';
import { CreateChatOrderDto, DraftChatOrderDto } from './dto/chat-orders.dto';

/** All of them: read the chat, sell in the POS and create orders. */
export const CHAT_ORDER_PERMISSIONS = [
  'store:crm_inbox:manage',
  'store:pos:access',
  'store:orders:create',
];

const AI_DEADLINE_MS = 30_000;
/** Text of each message sent to the AI: the longest one WhatsApp allows. */
const MAX_SOURCE_TEXT = 4096;
const CATALOG_PAGE = 5000;

export type ChatOrderAiStatus = 'ok' | 'no_text' | 'no_balance' | 'unavailable';

/** Shape of `req.user` this service hands over to the POS service. */
export interface ChatOrderUser {
  id: number;
  organization_id?: number;
  roles?: string[];
}

interface CatalogVariant {
  id: number;
  name: string;
}

interface CatalogProduct {
  id: number;
  name: string;
  words: MatchText;
  variants: CatalogVariant[];
}

/**
 * Only what «Crear orden» of the POS sends. Everything about charging, tables,
 * other orders or another seller is left out: this lane creates an unpaid
 * order and nothing else.
 */
const SALE_FIELDS = [
  'customer_id',
  'customer_alias',
  'customer_email',
  'store_id',
  'items',
  'subtotal',
  'tax_amount',
  'promotion_ids',
  'coupon_id',
  'coupon_code',
  'total_amount',
  'currency',
  'delivery_type',
  'shipping_method_id',
  'shipping_cost',
  'shipping_address_snapshot',
  'shipping_address_id',
  'shipping_rate_id',
  'manual_shipping_price',
  'manual_shipping_reason',
  'register_id',
  'internal_notes',
  'notes',
] as const satisfies ReadonlyArray<keyof CreatePosPaymentDto>;

/**
 * QUI-1312 · Order from the messages the person selected. `draft` proposes and
 * writes nothing; `create` runs on the person's click and goes through the
 * POS service, so stock, taxes, promotions, shipping and history are the POS's.
 */
@Injectable()
export class ChatOrdersService {
  private readonly logger = new Logger(ChatOrdersService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly conversations: CrmConversationsService,
    private readonly payments: PaymentsService,
    private readonly productOptions: ProductOptionsService,
    private readonly ai: AIEngineService,
    private readonly schedule: ScheduleValidationService,
    private readonly bookings: ChatBookingsService,
    @Optional() private readonly eventEmitter?: EventEmitter2,
  ) {}

  async draft(conversationId: number, dto: DraftChatOrderDto, user: ChatOrderUser) {
    this.assertAllowed();
    const { store_id } = resolveInboxViewer();
    const messages = await this.selectedMessages(conversationId, dto.message_ids);
    const notes = await this.selectedNotes(conversationId, dto.note_ids ?? []);
    const timezone = await resolveStoreTimezoneOrDefault(this.prisma, store_id);
    const today = localDateString(new Date(), timezone);

    const sources: ChatOrderSource[] = [];
    const skipped: Array<{ message_id: number; types: string[] }> = [];
    for (const message of messages) {
      const written = message.body?.trim();
      // QUI-1517: the notice of an edit Meta did not let read is not an order.
      const unreadableEdit = written === UNREADABLE_EDIT_BODY;
      const text = unreadableEdit ? '' : written;
      const media = [
        ...mediaTypes(message.media),
        ...(unreadableEdit ? ['unreadable_edit'] : []),
      ];
      if (text) {
        sources.push({
          message_id: message.id,
          text: text.slice(0, MAX_SOURCE_TEXT),
          created_at: message.created_at,
        });
      }
      // Voice notes and images are not read by the inbox: said, never hidden.
      if (media.length || !text) {
        skipped.push({ message_id: message.id, types: media.length ? media : ['other'] });
      }
    }

    const [reading, methods, orders] = await Promise.all([
      this.read(sources, { today, dayOf: (date) => localDateString(date, timezone) }, notes),
      this.paymentOptions(store_id, user),
      findChatOrders(this.prisma, store_id, conversationId, firstDate(messages)),
    ]);
    const { extraction, status } = reading;
    const [lines, area, booking] = await Promise.all([
      extraction.lines.length ? this.matchLines(store_id, extraction.lines) : [],
      extraction.delivery.address ? this.storeArea(store_id, extraction.delivery.city) : null,
      this.bookings.propose(extraction.reservation, {
        conversation_id: conversationId,
        since: firstDate(messages),
        today,
      }),
    ]);

    return {
      conversation_id: conversationId,
      ai_status: status,
      skipped_messages: skipped,
      existing_orders: overlappingChatOrders(orders, dto.message_ids).map(
        ({ order_id, order_number }) => ({ order_id, order_number }),
      ),
      lines,
      omitted_lines: extraction.omitted_lines,
      unconfirmed: extraction.unconfirmed,
      customer: extraction.customer,
      delivery: { ...extraction.delivery, area },
      payments: extraction.payments.map((payment) => ({
        ...payment,
        store_payment_method_id: matchPaymentMethod(payment.method, methods)?.id ?? null,
      })),
      order_note: extraction.order_note,
      order_note_phrase: extraction.order_note_phrase,
      today,
      reservation: booking.reservation,
      booking_options: booking.options,
      existing_bookings: booking.existing,
    };
  }

  async create(conversationId: number, dto: CreateChatOrderDto, user: ChatOrderUser) {
    this.assertAllowed();
    const { store_id } = resolveInboxViewer();
    const messages = await this.selectedMessages(conversationId, dto.message_ids);
    const first_message_at = firstDate(messages);

    // Retry of a request that already created its order: the same answer,
    // before anything (stock, prices) can fail the second time.
    const previous = (
      await findChatOrders(this.prisma, store_id, conversationId, first_message_at)
    ).find((order) => order.client_request_id === dto.client_request_id);
    if (previous) {
      return { order_id: previous.order_id, order_number: previous.order_number, replayed: true };
    }
    await this.assertOpen(store_id);

    const origin: ChatOrderOrigin = {
      conversation_id: conversationId,
      message_ids: dto.message_ids,
      client_request_id: dto.client_request_id,
      confirm_duplicate: dto.confirm_duplicate === true,
      first_message_at,
      agreed_payments: await this.agreedPayments(store_id, dto, user),
    };

    let order: { id: number; order_number: string };
    try {
      const result = await this.payments.processPosPayment(
        this.toDraftSale(dto.sale, origin, user),
        user,
      );
      if (!result.success || !result.order) {
        throw new VendixHttpException(ErrorCodes.CRM_CHAT_ORDER_004, result.message);
      }
      order = result.order;
    } catch (error) {
      // Double click: the other request got there first.
      if (error instanceof ChatOrderAlreadyCreatedError) {
        return {
          order_id: error.order.order_id,
          order_number: error.order.order_number,
          replayed: true,
        };
      }
      throw error;
    }

    // QUI-1484: with «Enviar a cocina al pedir» the kitchen gets it right away.
    requestKitchenAutoFire(this.eventEmitter, {
      store_id,
      order_id: Number(order.id),
      source: 'delivery_chat',
    });

    // The order exists: a failed note must not look like a failed order.
    try {
      await this.conversations.addSystemNote(
        conversationId,
        `Orden ${order.order_number} creada desde la conversación`,
        { business_ref_type: 'order', business_ref_id: Number(order.id) },
      );
    } catch (error) {
      this.logger.error(
        `Order ${order.id} created from conversation ${conversationId} without its note: ${error instanceof Error ? error.message : error}`,
      );
    }
    return { order_id: Number(order.id), order_number: order.order_number, replayed: false };
  }

  private toDraftSale(
    sale: CreatePosPaymentDto,
    origin: ChatOrderOrigin,
    user: ChatOrderUser,
  ): CreatePosPaymentDto {
    const clean = new CreatePosPaymentDto();
    for (const field of SALE_FIELDS) {
      if (sale[field] !== undefined) Object.assign(clean, { [field]: sale[field] });
    }
    clean.is_draft = true;
    clean.requires_payment = false;
    clean.update_inventory = false;
    // As the POS: who is selling is the signed-in user, never what the body says.
    clean.seller_user_id = String(user.id);
    clean.chat_origin = origin;
    return clean;
  }

  private assertAllowed(): void {
    const context = RequestContextService.getContext();
    const allowed =
      !!context?.is_super_admin ||
      !!context?.is_owner ||
      CHAT_ORDER_PERMISSIONS.every((name) => context?.permissions?.includes(name));
    if (!allowed) throw new VendixHttpException(ErrorCodes.AUTH_PERM_001);
  }

  /** The register's own rule: out of hours only owner, admin and manager sell. */
  private async assertOpen(storeId: number): Promise<void> {
    if (await this.schedule.canBypassScheduleCheck()) return;
    const status = await this.schedule.validateBusinessHours(storeId);
    if (!status.isWithinBusinessHours) {
      throw new VendixHttpException(ErrorCodes.CRM_CHAT_ORDER_005, status.message);
    }
  }

  private selectedMessages(conversationId: number, ids: number[]) {
    return assertWhatsappMessages(this.prisma, this.conversations, conversationId, ids);
  }

  /**
   * QUI-1529 · Notes the team wrote in this conversation. The automatic lines
   * («Orden creada…») share the channel and are not notes of a person.
   */
  private async selectedNotes(conversationId: number, ids: number[]): Promise<ChatOrderNote[]> {
    if (!ids.length) return [];
    const notes = await this.prisma.crm_messages.findMany({
      where: {
        id: { in: ids },
        conversation_id: conversationId,
        channel: 'internal_note',
        is_automatic: false,
      },
      orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
      select: { id: true, body: true, created_at: true },
    });
    if (notes.length !== ids.length) {
      throw new VendixHttpException(ErrorCodes.CRM_CHAT_ORDER_001);
    }
    return notes.flatMap(({ id, body, created_at }) => {
      const text = body?.trim().slice(0, MAX_SOURCE_TEXT);
      return text ? [{ note_id: id, text, created_at }] : [];
    });
  }

  /** One AI call with only the selected texts. Any failure opens the form empty. */
  private async read(
    sources: ChatOrderSource[],
    calendar: ChatOrderCalendar,
    notes: ChatOrderNote[],
  ): Promise<{ extraction: ChatOrderExtraction; status: ChatOrderAiStatus }> {
    if (!sources.length) return { extraction: emptyExtraction(), status: 'no_text' };
    try {
      const response = await this.ai.run(
        CHAT_ORDER_APP_KEY,
        {},
        [
          ...(notes.length ? [{ role: 'system' as const, content: INTERNAL_NOTES_PROMPT }] : []),
          { role: 'user', content: buildExtractionInput(sources, calendar, notes) },
        ],
        { deadlineMs: Date.now() + AI_DEADLINE_MS },
      );
      if (!response.success || !response.content?.trim()) {
        this.logger.warn(`Chat order reading failed: ${response.error_code ?? 'no content'}`);
        return { extraction: emptyExtraction(), status: 'unavailable' };
      }
      return {
        extraction: readExtraction(parseAiJson(response.content), sources, calendar, notes),
        status: 'ok',
      };
    } catch (error) {
      const code = error instanceof VendixHttpException ? error.errorCode : '';
      this.logger.warn(
        `Chat order reading failed: ${code || (error instanceof Error ? error.message : error)}`,
      );
      return {
        extraction: emptyExtraction(),
        status:
          /^(AI_POOL|SUBSCRIPTION)_/.test(code) && code !== 'SUBSCRIPTION_INTERNAL_ERROR'
            ? 'no_balance'
            : 'unavailable',
      };
    }
  }

  /**
   * Municipality of the store, for an address written without its city (or
   * with that same one, to know its department). The person sees and edits it.
   */
  private async storeArea(store_id: number, saidCity: string | null) {
    const area = await this.prisma.addresses.findFirst({
      where: {
        store_id,
        user_id: null,
        type: { in: ['store_physical', 'headquarters', 'branch_office', 'pickup'] },
        city: { not: '' },
        state_province: { not: null },
      },
      orderBy: [{ is_primary: 'desc' }, { id: 'asc' }],
      select: { city: true, state_province: true, country_code: true },
    });
    return area && (!saidCity || geoNamesMatch(area.city, saidCity)) ? area : null;
  }

  private async matchLines(storeId: number, lines: ExtractedLine[]) {
    const catalog = await this.sellableCatalog();
    const matched: Array<{
      line: ExtractedLine;
      wanted: string;
      ranked: ScoredCandidate<CatalogProduct>[];
      status: MatchStatus;
    }> = [];
    for (const line of lines) {
      const wanted = line.variant ? `${line.product} ${line.variant}` : line.product;
      const said = matchText(wanted);
      const whole = createMatcher(wanted);
      const alone = line.variant ? createMatcher(line.product) : null;
      const ranked = rankCandidates(
        catalog,
        (product) =>
          alone && product.variants.length && withoutAgreement(said, product.words) !== 'opposite'
            ? Math.max(alone(product.words), whole(product.words))
            : whole(product.words),
        { leading: { said, textOf: (product) => product.words } },
      );
      matched.push({ line, wanted, ranked, status: matchStatus(ranked) });
      // A big catalog never holds the other requests of the server.
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    // Add-ons only for the options shown on lines that ask for one.
    const optionProductIds = [
      ...new Set(
        matched
          .filter(({ line }) => line.additions.length)
          .flatMap(({ ranked }) => ranked.map(({ item }) => item.id)),
      ),
    ];
    const optionsByProduct = await this.optionsOf(storeId, optionProductIds);

    return matched.map(({ line, wanted, ranked, status }, index) => ({
      key: `${line.message_id ?? 'x'}-${index}`,
      phrase: line.phrase,
      message_id: line.message_id,
      product_text: line.product,
      // Without a variant of the store this text is written in the order.
      variant_text: line.said_variant,
      internal_note: line.internal_note,
      quantity: line.quantity,
      note: line.note,
      status,
      candidates: ranked.map(({ item, score }) => {
        const additions = this.matchAdditions(line.additions, optionsByProduct.get(item.id) ?? []);
        return {
          product_id: item.id,
          name: item.name,
          score,
          variant_id: this.matchVariant(line, wanted, item),
          option_ids: additions.option_ids,
          matched_additions: additions.matched,
          unmatched_additions: additions.unmatched,
          review_additions: additions.review,
        };
      }),
      additions: line.additions,
    }));
  }

  /** The variant the customer named, or the only one. Otherwise the person chooses. */
  private matchVariant(
    line: ExtractedLine,
    wanted: string,
    product: CatalogProduct,
  ): number | null {
    if (!product.variants.length) return null;
    if (product.variants.length === 1) {
      // Asked «sin gas» and the only one is «con gas»: the person decides.
      const [only] = product.variants;
      const name = matchText(`${product.name} ${only.name}`);
      return withoutAgreement(matchText(wanted), name) === 'ok' ? only.id : null;
    }
    if (line.variant) {
      const variantText = line.variant;
      const winner = clearWinner(
        rankCandidates(product.variants, (variant) => matchScore(variantText, variant.name), {
          min: OPTION_SCORE,
        }),
      );
      if (winner) return winner.id;
    }
    const exact = product.variants.filter(
      (variant) => matchScore(wanted, `${product.name} ${variant.name}`) === 100,
    );
    return exact.length === 1 ? exact[0].id : null;
  }

  /**
   * `unmatched` goes to the note; `review`: the ones of it the store may have.
   * `matched`: what the customer wrote for each option, so the window can say
   * it when the option does not fit in the line (limit of its group).
   */
  private matchAdditions(
    additions: string[],
    options: Array<{ id: number; name: string }>,
  ): {
    option_ids: number[];
    matched: Array<{ option_id: number; text: string }>;
    unmatched: string[];
    review: string[];
  } {
    const option_ids: number[] = [];
    const matched: Array<{ option_id: number; text: string }> = [];
    const unmatched: string[] = [];
    const review: string[] = [];
    for (const addition of additions) {
      const match = matchAddition(addition, options);
      // An option is charged once: asking for it twice is also for the person.
      const repeated = match.option !== null && option_ids.includes(match.option.id);
      if (match.option && !repeated) {
        option_ids.push(match.option.id);
        matched.push({ option_id: match.option.id, text: addition });
      }
      if (!match.option || match.review || repeated) unmatched.push(addition);
      if (match.review || repeated) review.push(addition);
    }
    return { option_ids, matched, unmatched, review };
  }

  private async optionsOf(storeId: number, productIds: number[]) {
    const byProduct = new Map<number, Array<{ id: number; name: string }>>();
    // Small groups: each product takes a few queries of the shared pool.
    for (let at = 0; at < productIds.length; at += 5) {
      await Promise.all(
        productIds.slice(at, at + 5).map(async (productId) => {
          const groups = await this.productOptions.applicableForProduct(storeId, productId, {
            withCost: false,
          });
          byProduct.set(
            productId,
            groups.flatMap((group) => group.options.map(({ id, name }) => ({ id, name }))),
          );
        }),
      );
    }
    return byProduct;
  }

  /**
   * Names of what the POS can sell (same rule as its product list). Compared
   * here, never sent to the AI: the size of the catalog does not change the
   * AI call.
   */
  private async sellableCatalog(): Promise<CatalogProduct[]> {
    const products: CatalogProduct[] = [];
    let after = 0;
    for (;;) {
      const rows = await this.prisma.products.findMany({
        where: {
          id: { gt: after },
          state: 'active',
          NOT: NEVER_SELLABLE_WHERE,
          // Plans are sold in the POS: the window does not list them either.
          AND: [PRODUCT_NOT_PLAN_WHERE],
          lodging_unit_type: { is: null },
        },
        orderBy: { id: 'asc' },
        take: CATALOG_PAGE,
        select: {
          id: true,
          name: true,
          product_variants: {
            select: { id: true, name: true, sku: true, attributes: true },
            orderBy: { id: 'asc' },
          },
        },
      });
      for (const row of rows) {
        products.push({
          id: row.id,
          name: row.name,
          words: matchText(row.name),
          variants: row.product_variants.map((variant) => ({
            id: variant.id,
            name: variantLabel(variant),
          })),
        });
      }
      if (rows.length < CATALOG_PAGE) return products;
      after = rows[rows.length - 1].id;
    }
  }

  private async paymentOptions(
    storeId: number,
    user: ChatOrderUser,
  ): Promise<StorePaymentOption[]> {
    const methods = await this.payments.getStorePaymentMethods(storeId, user);
    return methods.map((method) => {
      // Required relation: the POS service only declares its `type`.
      const system = method.system_payment_method as {
        type: string;
        name: string;
        display_name: string | null;
      };
      return {
        id: Number(method.id),
        name: String(method.display_name || system.display_name || system.name),
        type: system.type,
      };
    });
  }

  private async agreedPayments(
    storeId: number,
    dto: CreateChatOrderDto,
    user: ChatOrderUser,
  ): Promise<AgreedPayment[]> {
    if (!dto.agreed_payments.length) return [];
    const methods = await this.paymentOptions(storeId, user);
    return dto.agreed_payments.map((payment) => {
      const method = methods.find(({ id }) => id === payment.store_payment_method_id);
      if (!method) throw new VendixHttpException(ErrorCodes.CRM_CHAT_ORDER_003);
      return {
        store_payment_method_id: method.id,
        label: method.name,
        amount: payment.amount ?? null,
      };
    });
  }
}

function firstDate(messages: ReadonlyArray<{ created_at: Date }>): Date {
  return new Date(Math.min(...messages.map(({ created_at }) => created_at.getTime())));
}

function mediaTypes(media: Prisma.JsonValue): string[] {
  if (!Array.isArray(media)) return [];
  return media.map((item) => {
    const type =
      item && typeof item === 'object' && !Array.isArray(item) ? item.type : null;
    return typeof type === 'string' ? type : 'other';
  });
}
