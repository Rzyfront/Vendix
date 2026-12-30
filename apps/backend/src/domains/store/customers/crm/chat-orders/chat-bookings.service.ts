import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '../../../../../common/errors';
import { dateOnlyString } from '../../../../../common/utils/store-timezone.util';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { NEVER_SELLABLE_WHERE } from '../../../products/services/product-usage-nature.util';
import { occupyingBookingWhere } from '../../../reservations/booking-occupancy.util';
import { CreateBookingDto } from '../../../reservations/dto/create-booking.dto';
import { ReservationsService } from '../../../reservations/reservations.service';
import { CrmConversationsService } from '../conversations/crm-conversations.service';
import { resolveInboxViewer } from '../conversations/crm-inbox-viewer';
import { ExtractedReservation } from './chat-order-extraction.util';
import { clearWinner, matchScore, OPTION_SCORE, rankCandidates } from './chat-order-match.util';
import { endTimeOf } from './chat-order-reservation.util';
import { CreateChatBookingDto } from './dto/chat-orders.dto';

/** All of them: read the chat and create reservations. */
export const CHAT_BOOKING_PERMISSIONS = ['store:crm_inbox:manage', 'store:reservations:create'];

const MAX_SERVICES = 300;
const MAX_TABLES = 500;
const DEFAULT_DURATION = 30;

const BOOKABLE_WHERE = {
  state: 'active',
  requires_booking: true,
  NOT: NEVER_SELLABLE_WHERE,
  lodging_unit_type: { is: null },
} satisfies Prisma.productsWhereInput;

/** «Roja / M» from the name of the variant or, without one, its attributes. */
export function variantLabel(variant: {
  name: string | null;
  sku: string;
  attributes: Prisma.JsonValue;
}): string {
  if (variant.name?.trim()) return variant.name.trim();
  const attributes = variant.attributes;
  if (attributes && typeof attributes === 'object' && !Array.isArray(attributes)) {
    const values = Object.values(attributes).filter(
      (value): value is string | number =>
        typeof value === 'string' || typeof value === 'number',
    );
    if (values.length) return values.join(' / ');
  }
  return variant.sku;
}

/** Exactly the selected messages, all of them received in this visible WhatsApp conversation. */
export async function assertWhatsappMessages(
  prisma: StorePrismaService,
  conversations: CrmConversationsService,
  conversationId: number,
  ids: number[],
) {
  // The inbox's own visibility rule: a hidden conversation answers 404.
  const conversation = await conversations.findOne(conversationId);
  if (conversation.channel !== 'whatsapp') {
    throw new VendixHttpException(ErrorCodes.CRM_CHAT_ORDER_001);
  }
  const messages = await prisma.crm_messages.findMany({
    where: {
      id: { in: ids },
      conversation_id: conversationId,
      direction: 'inbound',
      channel: 'whatsapp',
    },
    orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
    select: { id: true, body: true, media: true, created_at: true },
  });
  if (messages.length !== ids.length) {
    throw new VendixHttpException(ErrorCodes.CRM_CHAT_ORDER_001);
  }
  return messages;
}

/**
 * QUI-1516 · Reservation from the messages the person selected. `propose` only
 * reads; `create` runs on the person's click and goes through the agenda
 * (`ReservationsService.create`), so its settings and rules are the store's.
 */
@Injectable()
export class ChatBookingsService {
  private readonly logger = new Logger(ChatBookingsService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly conversations: CrmConversationsService,
    private readonly reservations: ReservationsService,
  ) {}

  /** `options` null: this person cannot create reservations. */
  async propose(said: ExtractedReservation | null) {
    if (!this.allowed()) {
      return { options: null, reservation: said && { ...said, product_id: null, table_id: null } };
    }
    const services = await this.services();
    const tables = services.length ? await this.tables() : [];
    if (!said) return { options: { services, tables }, reservation: null };

    const table = said.place ? this.matchTable(said.place, tables) : null;
    // A table the store does not have by that name is not lost: it goes in the note.
    const unplaced = said.place && !table ? said.place : null;
    return {
      options: { services, tables },
      reservation: {
        ...said,
        product_id: this.matchService(said, services),
        table_id: table?.id ?? null,
        note: [unplaced, said.note].filter(Boolean).join(' · ') || null,
      },
    };
  }

  async create(conversationId: number, dto: CreateChatBookingDto) {
    if (!this.allowed()) throw new VendixHttpException(ErrorCodes.AUTH_PERM_001);
    const { store_id } = resolveInboxViewer();
    await assertWhatsappMessages(this.prisma, this.conversations, conversationId, dto.message_ids);

    const anchor = `chat-${dto.client_request_id}`;
    const previous = await this.previous(store_id, anchor, dto);
    if (previous) return { ...previous, replayed: true };

    const product = await this.prisma.products.findFirst({
      where: { id: dto.product_id, ...BOOKABLE_WHERE },
      select: {
        service_duration_minutes: true,
        product_variants: {
          where: { id: dto.product_variant_id ?? 0 },
          select: { service_duration_minutes: true },
        },
      },
    });
    if (!product) throw new VendixHttpException(ErrorCodes.CRM_CHAT_BOOKING_001);
    const minutes =
      product.product_variants[0]?.service_duration_minutes ??
      product.service_duration_minutes ??
      DEFAULT_DURATION;

    const booking = await this.reservations.create({
      customer_id: dto.customer_id,
      product_id: dto.product_id,
      product_variant_id: dto.product_variant_id,
      date: dto.date,
      ...(dto.start_time
        ? {
            start_time: dto.start_time,
            end_time: dto.end_time ?? endTimeOf(dto.start_time, minutes),
          }
        : {}),
      channel: 'whatsapp',
      table_id: dto.table_id,
      provider_id: dto.provider_id,
      station_id: dto.station_id,
      service_location_type: dto.service_location_type,
      departure_id: dto.departure_id,
      pax_adults: dto.pax_adults,
      pax_children: dto.pax_children,
      notes:
        [dto.people ? `Personas: ${dto.people}` : null, dto.notes?.trim()]
          .filter(Boolean)
          .join(' · ') || undefined,
      cart_item_id: anchor,
    } as CreateBookingDto);

    // The reservation exists: a failed note must not look like a failed reservation.
    try {
      await this.conversations.addSystemNote(
        conversationId,
        `Reserva ${booking.booking_number} creada desde la conversación`,
        { business_ref_type: 'booking', business_ref_id: Number(booking.id) },
      );
    } catch (error) {
      this.logger.error(
        `Booking ${booking.id} created from conversation ${conversationId} without its note: ${error instanceof Error ? error.message : error}`,
      );
    }
    return {
      booking_id: Number(booking.id),
      booking_number: String(booking.booking_number),
      date: dto.date,
      start_time: String(booking.start_time ?? dto.start_time ?? ''),
      replayed: false,
    };
  }

  /**
   * The same request again, or the same customer, service, day and hour: it is
   * the reservation that already exists, also when it was made in the agenda.
   */
  private async previous(store_id: number, anchor: string, dto: CreateChatBookingDto) {
    const row = await this.prisma.bookings.findFirst({
      where: {
        store_id,
        ...occupyingBookingWhere(),
        OR: [
          { cart_item_id: anchor },
          {
            customer_id: dto.customer_id,
            product_id: dto.product_id,
            date: new Date(dto.date),
            ...(dto.start_time ? { start_time: dto.start_time } : {}),
          },
        ],
      },
      orderBy: { id: 'desc' },
      select: { id: true, booking_number: true, date: true, start_time: true },
    });
    return row
      ? {
          booking_id: row.id,
          booking_number: row.booking_number,
          date: dateOnlyString(row.date),
          start_time: row.start_time,
        }
      : null;
  }

  private allowed(): boolean {
    const context = RequestContextService.getContext();
    return (
      !!context?.is_super_admin ||
      !!context?.is_owner ||
      CHAT_BOOKING_PERMISSIONS.every((name) => context?.permissions?.includes(name))
    );
  }

  /** What the shared calendar needs to know of each service. */
  private async services() {
    const rows = await this.prisma.products.findMany({
      where: BOOKABLE_WHERE,
      orderBy: { name: 'asc' },
      take: MAX_SERVICES,
      select: {
        id: true,
        name: true,
        product_type: true,
        requires_booking: true,
        requires_station: true,
        booking_mode: true,
        service_duration_minutes: true,
        service_duration_unit: true,
        service_pricing_type: true,
        service_arrival_time: true,
        rental_pricing_mode: true,
        is_eligible_for_home_service: true,
        plan_duration_days: true,
        plan_departure_mode: true,
        plan_min_pax: true,
        plan_max_pax: true,
        product_variants: {
          select: {
            id: true,
            name: true,
            sku: true,
            attributes: true,
            service_pricing_type: true,
            service_duration_minutes: true,
          },
          orderBy: { id: 'asc' },
        },
      },
    });
    return rows.map(({ product_variants, ...service }) => ({
      ...service,
      product_variants: product_variants.map((variant) => ({
        id: variant.id,
        name: variantLabel(variant),
        service_pricing_type: variant.service_pricing_type,
        service_duration_minutes: variant.service_duration_minutes,
      })),
    }));
  }

  private tables() {
    return this.prisma.tables.findMany({
      orderBy: [{ zone: 'asc' }, { sort_order: 'asc' }, { id: 'asc' }],
      take: MAX_TABLES,
      select: { id: true, name: true, zone: true, capacity: true },
    });
  }

  /** The one they named, or the only one of the store. Otherwise the person chooses. */
  private matchService(
    said: ExtractedReservation,
    services: Array<{ id: number; name: string }>,
  ): number | null {
    if (services.length === 1) return services[0].id;
    const wanted = said.service ?? said.place;
    if (!wanted) return null;
    return (
      clearWinner(
        rankCandidates(services, (service) => matchScore(wanted, service.name), {
          min: OPTION_SCORE,
        }),
      )?.id ?? null
    );
  }

  private matchTable<T extends { id: number; name: string }>(place: string, tables: T[]): T | null {
    return clearWinner(
      rankCandidates(tables, (table) => matchScore(place, table.name), { min: OPTION_SCORE }),
    );
  }
}
