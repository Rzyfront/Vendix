import { Injectable, Logger } from '@nestjs/common';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { EmailBrandingService } from '../../../email/services/email-branding.service';
import { EmailTemplateData } from '../../../email/services/email-template-variables';
import { EmailAssetUrlService } from './email-asset-url.service';
import { TemplateContextRefs } from './template-flows.types';
import { DURATION_UNIT_MINUTES } from '../../../common/utils/service-rules.util';
import { resolveTimezoneCascade } from '../../../common/utils/store-timezone.util';
import { depositBalance } from '../service-deposits/utils/service-deposit-math';
import { getPaidTowardSale, refundedBeforeDelivery } from '../payments/services/payment-validator.service';
import { COMPLETED_REFUNDS_NET_SELECT } from '../orders/shared/refund-cancelled-lines.util';
import { activeStopWhere } from '../dispatch-routes/utils/active-stop';

const ORDER_STATE_LABELS: Record<string, string> = {
  draft: 'Borrador',
  created: 'Creada',
  pending_payment: 'Pendiente de pago',
  processing: 'En proceso',
  shipped: 'Enviada',
  delivered: 'Entregada',
  cancelled: 'Cancelada',
  refunded: 'Reembolsada',
  finished: 'Finalizada',
  pending_delivery: 'Pendiente de entrega',
};

const BOOKING_STATUS_LABELS: Record<string, string> = {
  pending: 'Pendiente',
  confirmed: 'Confirmada',
  in_progress: 'En curso',
  arriving: 'En camino',
  attending: 'En atención',
  completed: 'Completada',
  cancelled: 'Cancelada',
  no_show: 'No asistió',
};

/** Orders that no longer owe anything, whatever their payments say. */
const CLOSED_ORDER_STATES = new Set(['cancelled', 'refunded']);

/** Payments that actually collected money for the order. */
const COLLECTED_PAYMENT_STATES = new Set(['succeeded', 'captured', 'authorized', 'partially_refunded']);

const SHORT_DESCRIPTION_MAX = 140;

type Group = Record<string, string>;

interface AddressLike {
  label?: string | null;
  address_line1?: string | null;
  address_line2?: string | null;
  city?: string | null;
}

/**
 * QUI-1131 · Builds the token data (`{{customer.first_name}}`,
 * `{{order.total}}`…) of ONE recipient from real records. Shared by every
 * channel (email here; WhatsApp in QUI-1132 extends it).
 *
 * Every lookup is filtered by `store_id`: a customer, order, booking or
 * product of another store never fills a token. Missing records simply leave
 * their group empty, and the template falls back to its readable defaults.
 */
@Injectable()
export class TemplateTokenResolver {
  private readonly logger = new Logger(TemplateTokenResolver.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly branding: EmailBrandingService,
    private readonly assets: EmailAssetUrlService,
  ) {}

  /**
   * 404 `ORD_FIND_001` unless the order belongs to the store. `resolve` alone
   * leaves an unknown order's group empty (the dispatch fallbacks rely on it);
   * the editors' real-data pickers must tell the person instead.
   */
  async assertOrderOfStore(storeId: number, orderId: number): Promise<void> {
    const order = await this.prisma.orders.findFirst({
      where: { id: orderId, store_id: storeId },
      select: { id: true },
    });
    if (!order) throw new VendixHttpException(ErrorCodes.ORD_FIND_001);
  }

  async resolve(storeId: number, refs: TemplateContextRefs = {}): Promise<EmailTemplateData> {
    const store = await this.storeGroup(storeId);
    const currency = store.__currency || 'COP';
    const timezone = store.__timezone || resolveTimezoneCascade();
    delete store.__currency;
    delete store.__timezone;

    const order = refs.order_id
      ? await this.orderGroup(storeId, refs.order_id, currency, store.url, timezone)
      : null;
    const customerId = refs.customer_id ?? order?.__customer_id ?? null;
    const customer = customerId ? await this.customerGroup(storeId, Number(customerId), currency) : {};
    if (order) delete order.__customer_id;
    if (order && !customer.email && order.__contact_email) customer.email = order.__contact_email;
    // QUI-1132: a guest checkout is reachable on WhatsApp by the order's phone.
    if (order && !customer.phone && order.__contact_phone) customer.phone = order.__contact_phone;
    if (order && !customer.first_name && order.__contact_name) {
      customer.full_name = order.__contact_name;
      customer.first_name = order.__contact_name.split(/\s+/)[0];
    }
    if (order) {
      delete order.__contact_email;
      delete order.__contact_name;
      delete order.__contact_phone;
    }

    const booking = refs.booking_id
      ? await this.bookingGroup(storeId, refs.booking_id, currency, store)
      : {};
    const stay = refs.lodging_reservation_id
      ? await this.stayGroup(storeId, refs.lodging_reservation_id)
      : {};
    const product = refs.product_id
      ? await this.productGroup(storeId, refs.product_id, currency, store.url)
      : {};
    // QUI-1132: «product acquired» in an order tells how many units were bought.
    if (refs.product_id && refs.order_id && product.name) {
      const quantity = await this.orderedQuantity(storeId, refs.order_id, refs.product_id);
      if (quantity > 0) product.quantity = String(quantity);
    }

    const promotion = refs.coupon_id
      ? await this.couponGroup(storeId, refs.coupon_id, currency, store.url)
      : {};

    const now = new Date();
    const data: EmailTemplateData = {
      customer,
      store,
      order: order ?? {},
      booking,
      stay,
      product,
      promotion,
      extra: {
        current_date: formatDate(now),
        current_year: String(now.getFullYear()),
      },
    };
    return mergeData(data, refs.extra ?? {});
  }

  private async storeGroup(storeId: number): Promise<Group> {
    const store = await this.prisma.stores.findFirst({
      where: { id: storeId },
      select: {
        name: true,
        logo_url: true,
        timezone: true,
        organizations: { select: { email: true, phone: true, website: true } },
        addresses: {
          where: { is_primary: true },
          select: { address_line1: true, city: true },
          take: 1,
        },
        store_settings: { select: { settings: true } },
      },
    });
    if (!store) return {};
    const settings = (store.store_settings?.settings ?? {}) as Record<string, any>;
    const address = store.addresses?.[0];
    const url = (await this.branding.getStoreEcommerceUrl(storeId).catch(() => null)) ?? '';
    const social = (settings.social ?? settings.ecommerce?.social ?? {}) as Record<string, string>;
    return {
      name: store.name,
      logo_url: this.publicImage(store.logo_url ?? settings.branding?.logo_url ?? ''),
      address: address ? [address.address_line1, address.city].filter(Boolean).join(', ') : '',
      phone: store.organizations?.phone ?? '',
      email: store.organizations?.email ?? '',
      url,
      website: store.organizations?.website ?? url,
      instagram: social.instagram ?? '',
      facebook: social.facebook ?? '',
      whatsapp: social.whatsapp ?? '',
      __currency: settings.general?.currency ?? 'COP',
      __timezone: resolveTimezoneCascade(store.timezone, settings.general?.timezone),
    };
  }

  /**
   * QUI-1199 · E-W2 · `customer.*` of many customers of one store, flat
   * (`customer.balance`), with the same reading as `resolve`: a campaign
   * resolves its store once and its recipients here in three queries, instead
   * of one `resolve` per recipient. A customer of another store fills nothing.
   */
  async customerTokens(storeId: number, customerIds: number[]): Promise<Map<number, Record<string, string>>> {
    const out = new Map<number, Record<string, string>>();
    const ids = [...new Set(customerIds)].filter((id) => Number.isInteger(id) && id > 0);
    if (!ids.length) return out;
    const [store, links, wallets] = await Promise.all([
      this.prisma.stores.findFirst({
        where: { id: storeId },
        select: { store_settings: { select: { settings: true } } },
      }),
      this.prisma.store_users.findMany({
        where: { store_id: storeId, user_id: { in: ids } },
        select: { user_id: true, user: { select: CUSTOMER_USER_SELECT } },
      }),
      this.prisma.wallets
        .findMany({
          where: { store_id: storeId, customer_id: { in: ids } },
          select: { customer_id: true, balance: true },
          // A customer with more than one wallet always gets the same one (the first created).
          orderBy: { id: 'asc' },
        })
        .catch(() => []),
    ]);
    const settings = (store?.store_settings?.settings ?? {}) as Record<string, any>;
    const currency = settings.general?.currency ?? 'COP';
    const balances = new Map<number, unknown>();
    for (const wallet of wallets) {
      if (!balances.has(wallet.customer_id)) balances.set(wallet.customer_id, wallet.balance);
    }
    for (const link of links) {
      if (!link.user || out.has(link.user_id)) continue;
      const group = customerGroupOf(link.user, balances.get(link.user_id), currency);
      const flat: Record<string, string> = {};
      for (const [key, value] of Object.entries(group)) flat[`customer.${key}`] = value;
      out.set(link.user_id, flat);
    }
    return out;
  }

  private async customerGroup(storeId: number, customerId: number, currency: string): Promise<Group> {
    const link = await this.prisma.store_users.findFirst({
      where: { store_id: storeId, user_id: customerId },
      select: { user: { select: CUSTOMER_USER_SELECT } },
    });
    const user = link?.user;
    if (!user) return {};
    const wallet = await this.prisma.wallets
      .findFirst({
        where: { store_id: storeId, customer_id: customerId },
        select: { balance: true },
        orderBy: { id: 'asc' },
      })
      .catch(() => null);
    return customerGroupOf(user, wallet?.balance, currency);
  }

  private async orderGroup(
    storeId: number,
    orderId: number,
    currency: string,
    storeUrl: string,
    timezone: string,
  ): Promise<Group | null> {
    const order = await this.prisma.orders.findFirst({
      where: { id: orderId, store_id: storeId },
      select: {
        order_number: true,
        grand_total: true,
        currency: true,
        state: true,
        created_at: true,
        customer_id: true,
        contact_name: true,
        contact_email: true,
        contact_phone: true,
        order_items: { select: { product_name: true, quantity: true } },
        shipping_address_snapshot: true,
        addresses_orders_shipping_address_idToaddresses: {
          select: { address_line1: true, address_line2: true, city: true },
        },
        shipping_method: {
          select: {
            name: true,
            provider_name: true,
            default_carrier_supplier: { select: { name: true } },
          },
        },
        tip_amount: true,
        // QUI-1397: what was given back and is still owed no longer pays the order.
        refunds: COMPLETED_REFUNDS_NET_SELECT,
        payments: {
          select: {
            id: true,
            state: true,
            amount: true,
            withheld_amount: true,
            gateway_response: true,
            store_payment_method: {
              select: {
                display_name: true,
                system_payment_method: { select: { display_name: true } },
              },
            },
          },
          orderBy: { id: 'asc' },
        },
        fulfillment_schedule: { select: { scheduled_start: true, scheduled_end: true } },
        // Who really carries the order: the external carrier of the active
        // route of its remisión, else the courier written on the remisión.
        dispatch_notes: {
          where: { store_id: storeId, direction: 'outbound', status: { not: 'voided' } },
          select: {
            courier_name: true,
            dispatch_route_stops: {
              where: activeStopWhere(),
              select: { route: { select: { external_carrier: { select: { name: true } } } } },
              orderBy: { id: 'desc' },
              take: 1,
            },
          },
          orderBy: { id: 'desc' },
        },
      },
    });
    if (!order) return null;
    const owed = Number(order.grand_total ?? 0) - Number(getPaidTowardSale(order));
    const items = order.order_items ?? [];
    const count = items.reduce((sum, item) => sum + (item.quantity ?? 0), 0);
    const orderCurrency = order.currency || currency;
    const schedule = order.fulfillment_schedule;
    const methods = (order.payments ?? [])
      .filter((payment) => COLLECTED_PAYMENT_STATES.has(payment.state))
      .map(
        (payment) =>
          payment.store_payment_method?.display_name ||
          payment.store_payment_method?.system_payment_method?.display_name ||
          '',
      )
      .filter(Boolean);
    const shipping =
      formatAddress(order.shipping_address_snapshot as AddressLike | null) ||
      formatAddress(order.addresses_orders_shipping_address_idToaddresses);
    return {
      number: order.order_number,
      total: formatMoney(Number(order.grand_total), orderCurrency),
      status: ORDER_STATE_LABELS[order.state] ?? '',
      date: order.created_at ? formatDate(order.created_at) : '',
      items_count: String(count),
      items_summary: items.map((item) => `${item.quantity} × ${item.product_name}`).join(', '),
      url: storeUrl ? `${storeUrl}/account/orders` : '',
      // `remaining_balance` is not kept up to date by every sale path (it stays
      // 0 on unpaid checkout/POS orders), so the balance is derived from the
      // settled payments, same as the folio and the check-out.
      balance_due: formatMoney(
        CLOSED_ORDER_STATES.has(order.state) || owed <= refundedBeforeDelivery(order.refunds).tolerance ? 0 : owed,
        orderCurrency,
      ),
      payment_method: [...new Set(methods)].join(', '),
      shipping_address: shipping,
      shipping_method: order.shipping_method?.name ?? '',
      carrier:
        dispatchedCarrier(order.dispatch_notes) ||
        order.shipping_method?.default_carrier_supplier?.name ||
        order.shipping_method?.provider_name ||
        '',
      scheduled_date: schedule ? formatDate(schedule.scheduled_start, false, timezone) : '',
      scheduled_slot: schedule
        ? `${formatTime(schedule.scheduled_start, timezone)} – ${formatTime(schedule.scheduled_end, timezone)}`
        : '',
      __customer_id: order.customer_id ? String(order.customer_id) : '',
      __contact_name: order.contact_name ?? '',
      __contact_email: order.contact_email ?? '',
      __contact_phone: order.contact_phone ?? '',
    };
  }

  private async bookingGroup(
    storeId: number,
    bookingId: number,
    currency: string,
    store: Group,
  ): Promise<Group> {
    const booking = await this.prisma.bookings.findFirst({
      where: { id: bookingId, store_id: storeId },
      select: {
        booking_number: true,
        date: true,
        start_time: true,
        status: true,
        notes: true,
        quoted_amount: true,
        service_location_type: true,
        service_address: {
          select: { label: true, address_line1: true, address_line2: true, city: true },
        },
        product: {
          select: {
            name: true,
            base_price: true,
            service_duration_minutes: true,
            service_duration_unit: true,
          },
        },
        product_variants: {
          select: { service_duration_minutes: true, service_duration_unit: true, price_override: true },
        },
        provider: { select: { display_name: true } },
        service_deposits_booking_fkey: {
          where: { store_id: storeId },
          select: { kind: true, status: true, amount: true },
        },
      },
    });
    if (!booking) return {};
    const variant = booking.product_variants;
    const duration = variant?.service_duration_minutes
      ? formatServiceDuration(variant.service_duration_minutes, variant.service_duration_unit)
      : formatServiceDuration(
          booking.product?.service_duration_minutes,
          booking.product?.service_duration_unit,
        );
    // Quoted amount first, then the price of the chosen variant, then the
    // service base price (both before taxes, like `{{product.price}}`).
    const priceSource =
      booking.quoted_amount ?? variant?.price_override ?? booking.product?.base_price ?? null;
    const price = priceSource == null ? Number.NaN : Number(priceSource);
    const totals = depositBalance(
      (booking.service_deposits_booking_fkey ?? []).map((row) => ({
        kind: row.kind,
        status: row.status,
        amount: row.amount,
      })) as Parameters<typeof depositBalance>[0],
    );
    // Applied deposits were still paid by the customer: only refunds and
    // released holds give the money back.
    const paid = Math.max(0, totals.received_cents - totals.refunded_cents - totals.released_cents) / 100;
    const hasPrice = Number.isFinite(price);
    const location =
      booking.service_location_type === 'home'
        ? formatAddress(booking.service_address)
        : (store.address ?? '');
    return {
      number: booking.booking_number,
      service: booking.product?.name ?? '',
      date: booking.date ? formatDate(booking.date, true) : '',
      time: booking.start_time ?? '',
      provider: booking.provider?.display_name ?? '',
      duration,
      location,
      status: BOOKING_STATUS_LABELS[booking.status] ?? '',
      price: hasPrice ? formatMoney(price, currency) : '',
      deposit_paid: paid > 0 ? formatMoney(paid, currency) : '',
      balance_due: hasPrice ? formatMoney(Math.max(0, price - paid), currency) : '',
      notes: booking.notes?.trim() ?? '',
      // The online store has no per-booking reschedule page: «Mis reservas»
      // is where the customer reschedules or cancels.
      manage_url: store.url ? `${store.url}/account/reservations` : '',
    };
  }

  /** Hotel / PMS reservation (`lodging_reservations`) of the same store. */
  private async stayGroup(storeId: number, reservationId: number): Promise<Group> {
    const reservation = await this.prisma.lodging_reservations.findFirst({
      where: { id: reservationId, store_id: storeId },
      select: {
        reservation_number: true,
        arrival_date: true,
        departure_date: true,
        rooms: {
          where: { cancelled_at: null },
          select: {
            adults: true,
            children: true,
            unit_type: { select: { name: true } },
            unit: { select: { code: true } },
          },
        },
      },
    });
    if (!reservation) return {};
    const rooms = reservation.rooms ?? [];
    const nights = Math.max(
      0,
      Math.round(
        (reservation.departure_date.getTime() - reservation.arrival_date.getTime()) / 86_400_000,
      ),
    );
    const guests = rooms.reduce((sum, room) => sum + (room.adults ?? 0) + (room.children ?? 0), 0);
    return {
      number: reservation.reservation_number,
      room_type: [...new Set(rooms.map((room) => room.unit_type?.name).filter(Boolean))].join(', '),
      room: rooms
        .map((room) => room.unit?.code)
        .filter(Boolean)
        .join(', '),
      arrival_date: formatDate(reservation.arrival_date, true),
      departure_date: formatDate(reservation.departure_date, true),
      nights: String(nights),
      guests: guests > 0 ? String(guests) : '',
    };
  }

  private async productGroup(
    storeId: number,
    productId: number,
    currency: string,
    storeUrl: string,
  ): Promise<Group> {
    const product = await this.prisma.products.findFirst({
      where: { id: productId, store_id: storeId },
      select: {
        name: true,
        slug: true,
        base_price: true,
        description: true,
        service_duration_minutes: true,
        service_duration_unit: true,
        product_images: {
          select: { image_url: true },
          orderBy: [{ is_main: 'desc' }, { sort_order: 'asc' }],
          take: 1,
        },
      },
    });
    if (!product) return {};
    return {
      name: product.name,
      price: formatMoney(Number(product.base_price), currency),
      image_url: this.publicImage(product.product_images?.[0]?.image_url ?? ''),
      url: storeUrl && product.slug ? `${storeUrl}/products/${product.slug}` : '',
      duration: formatServiceDuration(product.service_duration_minutes, product.service_duration_unit),
      short_description: shortText(product.description ?? ''),
    };
  }

  /**
   * Units of one product in an order of the same store (0 when none). Never
   * blocks a message: on error the token falls back to its default.
   */
  private async orderedQuantity(storeId: number, orderId: number, productId: number): Promise<number> {
    try {
      const items = await this.prisma.order_items.findMany({
        where: { order_id: orderId, product_id: productId, orders: { store_id: storeId } },
        select: { quantity: true },
      });
      return items.reduce((sum, item) => sum + Number(item.quantity ?? 0), 0);
    } catch (error) {
      this.logger.warn(`Ordered quantity unavailable (order ${orderId}): ${(error as Error)?.message}`);
      return 0;
    }
  }

  /**
   * A real coupon of the store: `{{promotion.code}}`, discount, validity and a
   * link to the online store where it is redeemed. Inactive or expired coupons
   * still fill the tokens (the campaign was sent with it).
   */
  private async couponGroup(
    storeId: number,
    couponId: number,
    currency: string,
    storeUrl: string,
  ): Promise<Group> {
    const coupon = await this.prisma.coupons.findFirst({
      where: { id: couponId, store_id: storeId, loyalty_reward_id: null },
      select: {
        code: true,
        name: true,
        discount_type: true,
        discount_value: true,
        valid_until: true,
      },
    });
    if (!coupon) return {};
    const value = Number(coupon.discount_value);
    return {
      name: coupon.name,
      code: coupon.code,
      discount:
        coupon.discount_type === 'PERCENTAGE'
          ? `${Number.isInteger(value) ? value : value.toFixed(2)} %`
          : formatMoney(value, currency),
      valid_until: coupon.valid_until ? formatDate(coupon.valid_until) : '',
      url: storeUrl,
    };
  }

  /** S3 keys become permanent public URLs; external URLs stay as they are. */
  private publicImage(value: string): string {
    if (!value) return '';
    if (/^https?:\/\//i.test(value)) return value;
    if (/^organizations\/[^?#]+\.(png|jpe?g|gif|webp)$/i.test(value)) {
      return this.assets.urlFor(value);
    }
    return '';
  }
}

const CUSTOMER_USER_SELECT = {
  first_name: true,
  last_name: true,
  email: true,
  phone: true,
  document_number: true,
} as const;

interface CustomerUserRow {
  first_name: string | null;
  last_name: string | null;
  email: string | null;
  phone: string | null;
  document_number: string | null;
}

/** The `customer` group of one store customer; no wallet = empty balance. */
function customerGroupOf(user: CustomerUserRow, balance: unknown, currency: string): Group {
  const fullName = [user.first_name, user.last_name].filter(Boolean).join(' ').trim();
  return {
    first_name: user.first_name ?? '',
    last_name: user.last_name ?? '',
    full_name: fullName,
    email: user.email ?? '',
    phone: user.phone ?? '',
    document_number: user.document_number ?? '',
    balance: balance === undefined || balance === null ? '' : formatMoney(Number(balance), currency),
  };
}

function formatMoney(amount: number, currency: string): string {
  if (!Number.isFinite(amount)) return '';
  try {
    return new Intl.NumberFormat('es-CO', {
      style: 'currency',
      currency: currency || 'COP',
      maximumFractionDigits: currency === 'COP' ? 0 : 2,
    }).format(amount);
  } catch {
    return amount.toFixed(2);
  }
}

/** `dateOnly` values are stored at UTC midnight: format them in UTC. */
function formatDate(value: Date, dateOnly = false, timezone = 'America/Bogota'): string {
  return new Intl.DateTimeFormat('es-CO', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: dateOnly ? 'UTC' : timezone,
  }).format(value);
}

/** `HH:mm` (24 h) of an instant in the store timezone. */
function formatTime(value: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: timezone,
  }).formatToParts(value);
  const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? '00';
  return `${pick('hour')}:${pick('minute')}`;
}

const DURATION_UNIT_LABELS: Record<string, [string, string]> = {
  minute: ['minuto', 'minutos'],
  hour: ['hora', 'horas'],
  day: ['día', 'días'],
};

/**
 * The duration exactly as the admin typed it: a whole number plus its unit
 * (it is saved as `amount × factor` minutes plus that unit, QUI-1122). Never
 * converted to another unit; a value that does not divide evenly (legacy
 * rows) is shown in minutes.
 */
export function formatServiceDuration(minutes?: number | null, unit?: string | null): string {
  const total = Number(minutes ?? 0);
  if (!Number.isInteger(total) || total <= 0) return '';
  const key = unit && unit in DURATION_UNIT_MINUTES ? unit : 'minute';
  const factor = DURATION_UNIT_MINUTES[key as keyof typeof DURATION_UNIT_MINUTES];
  const [amount, label] = total % factor === 0 ? [total / factor, key] : [total, 'minute'];
  const [one, many] = DURATION_UNIT_LABELS[label];
  return `${amount} ${amount === 1 ? one : many}`;
}

/** Carrier of the latest remisión that is on an active route, else its courier. */
function dispatchedCarrier(
  notes:
    | {
        courier_name: string | null;
        dispatch_route_stops: { route: { external_carrier: { name: string } | null } | null }[];
      }[]
    | null
    | undefined,
): string {
  for (const note of notes ?? []) {
    const routed = note.dispatch_route_stops?.[0]?.route?.external_carrier?.name?.trim();
    if (routed) return routed;
  }
  for (const note of notes ?? []) {
    const courier = note.courier_name?.trim();
    if (courier) return courier;
  }
  return '';
}

function formatAddress(address: AddressLike | null | undefined): string {
  if (!address || typeof address !== 'object') return '';
  const line = [address.address_line1, address.address_line2, address.city]
    .map((part) => (typeof part === 'string' ? part.trim() : ''))
    .filter(Boolean)
    .join(', ');
  const label = typeof address.label === 'string' ? address.label.trim() : '';
  return label && line ? `${label} · ${line}` : line;
}

/** Plain text of a (possibly HTML) description, cut at a word boundary. */
function shortText(value: string): string {
  const text = value
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length <= SHORT_DESCRIPTION_MAX) return text;
  const cut = text.slice(0, SHORT_DESCRIPTION_MAX);
  const space = cut.lastIndexOf(' ');
  return `${(space > 80 ? cut.slice(0, space) : cut).replace(/[\s,.;:]+$/, '')}…`;
}

function mergeData(base: EmailTemplateData, extra: EmailTemplateData): EmailTemplateData {
  const out: EmailTemplateData = { ...base };
  for (const [key, value] of Object.entries(extra)) {
    const current = out[key];
    out[key] =
      value && typeof value === 'object' && current && typeof current === 'object'
        ? { ...(current as object), ...(value as object) }
        : value;
  }
  return out;
}

/**
 * QUI-1132 · Reads one token (`customer.first_name`) from the resolved data as
 * plain text (`''` when absent). WhatsApp fills Meta's positional parameters
 * with it.
 */
export function readTemplateToken(data: EmailTemplateData, token: string): string {
  let current: unknown = data;
  for (const segment of String(token ?? '').split('.')) {
    if (current === null || typeof current !== 'object') return '';
    current = (current as Record<string, unknown>)[segment];
  }
  if (typeof current === 'string') return current;
  if (typeof current === 'number' || typeof current === 'boolean') return String(current);
  return '';
}
