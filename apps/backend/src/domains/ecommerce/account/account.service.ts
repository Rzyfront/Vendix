import { loadSessionIntakeAnswers } from '../../store/service-sessions/utils/session-intake-answers.util';
import { revokeMcpKeysOfUser } from '../../store/integrations/api-keys/api-key.util';
import { resolveOrderLinePrintedGross } from 'src/domains/store/taxes/utils/final-price.util';
import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  Optional,
  PayloadTooLargeException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import * as crypto from 'crypto';
import { Prisma } from '@prisma/client';
import { lockOrderLifecycle } from '../../store/orders/order-flow/order-lifecycle-lock.util';
import { EcommercePrismaService } from '../../../prisma/services/ecommerce-prisma.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import {
  UpdateProfileDto,
  ChangePasswordDto,
  CreateAddressDto,
  UpdateAddressDto,
} from './dto/account.dto';
import * as bcrypt from 'bcrypt';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { S3Service } from '@common/services/s3.service';
import { S3PathHelper } from '@common/helpers/s3-path.helper';
import { resolvePrintsVatBreakdownForPrint } from '../../store/print-formats/services/print-vat-breakdown.resolver';
import { lateUnavailableBookingIds } from '../../store/reservations/late-payment-bookings.events';
import { orderItemAddonLabels } from '@common/utils/order-item-addons.util';
import { stripBookingMarker } from '@common/utils/booking-note-marker.util';
import {
  PROGRESS_DISPATCH_NOTES,
  PROGRESS_KITCHEN_ROW_SELECT,
  PROGRESS_ORDER_EVENTS,
  customerOrderProgress,
} from '../../store/orders/utils/customer-order-progress.util';
import { permissionsFromRow } from '../../store/customers/consent/customer-consent';
import {
  CUSTOMER_CONTACT_CHANGED,
  CustomerContactChangedEvent,
} from '../../store/customers/customer-contact.events';

@Injectable()
export class AccountService {
  private readonly logger = new Logger(AccountService.name);
  // `S3PathHelper` es stateless (sin constructor): se instancia directo.
  private readonly receiptPaths = new S3PathHelper();

  /**
   * Contrato de comprobante (espejo guest/checkout): MIME imagen/PDF,
   * 5 MB, URL firmada TTL 5 min para el visor.
   */
  private static readonly RECEIPT_ALLOWED_MIME_TYPES: readonly string[] = [
    'image/jpeg',
    'image/png',
    'image/webp',
    'application/pdf',
  ];
  private static readonly RECEIPT_MAX_BYTES = 5 * 1024 * 1024;
  private static readonly RECEIPT_URL_TTL_SECONDS = 300;

  constructor(
    private readonly prisma: EcommercePrismaService,
    private readonly s3Service: S3Service,
    // Solo lectura de las atenciones de estación ligadas a órdenes del cliente
    // (los modelos de estaciones no están en el scope de ecommerce).
    private readonly storePrisma: StorePrismaService,
    @Optional() private readonly eventEmitter?: EventEmitter2,
  ) {}

  /**
   * Resumen de las atenciones de estación de servicio dueñas de órdenes SVC del
   * cliente: estación, servicio, lo atendido y estado. Las órdenes ya vienen
   * filtradas por cliente, así que solo se leen sesiones de esas órdenes.
   */
  private async serviceSessionSummaries(sessionIds: number[]) {
    const ids = [...new Set(sessionIds)];
    const out = new Map<number, { status: string; opened_at: Date; closed_at: Date | null; station_name: string | null; service_name: string | null; subject_label: string | null; provider_name: string | null }>();
    if (!ids.length) return out;
    const sessions = await this.storePrisma.service_sessions.findMany({
      where: { id: { in: ids } },
      select: { id: true, status: true, opened_at: true, closed_at: true, station_id: true, product_id: true },
    });
    const allocations = await this.storePrisma.service_allocations.findMany({
      where: { session_id: { in: ids } },
      orderBy: { id: 'desc' },
      select: { session_id: true, provider_id: true },
    });
    const providerIds = [...new Set(allocations.map((a) => a.provider_id).filter((id): id is number => id != null))];
    const providers = providerIds.length
      ? await this.storePrisma.service_providers.findMany({ where: { id: { in: providerIds } }, select: { id: true, display_name: true } })
      : [];
    const [stations, products, subjects] = await Promise.all([
      this.storePrisma.service_stations.findMany({ where: { id: { in: sessions.map((x) => x.station_id) } }, select: { id: true, name: true } }),
      // QUI-1167: a session without a service has no product.
      this.storePrisma.products.findMany({ where: { id: { in: sessions.map((x) => x.product_id).filter((id): id is number => id !== null) } }, select: { id: true, name: true } }),
      this.storePrisma.service_subjects.findMany({ where: { session_id: { in: ids } }, select: { session_id: true, label: true, subject_type: true } }),
    ]);
    for (const session of sessions) {
      const subject = subjects.find((x) => x.session_id === session.id);
      out.set(session.id, {
        status: session.status,
        opened_at: session.opened_at,
        closed_at: session.closed_at,
        station_name: stations.find((x) => x.id === session.station_id)?.name ?? null,
        service_name: products.find((x) => x.id === session.product_id)?.name ?? null,
        subject_label: subject && subject.subject_type !== 'person' ? subject.label : null,
        provider_name: (() => {
          const providerId = allocations.find((a) => a.session_id === session.id)?.provider_id;
          return providers.find((p) => p.id === providerId)?.display_name ?? null;
        })(),
      });
    }
    return out;
  }

  async getProfile() {
    // user_id se obtiene del contexto del JWT
    const context = RequestContextService.getContext();
    const user_id = context?.user_id;

    if (!user_id) {
      throw new VendixHttpException(ErrorCodes.AUTH_CONTEXT_001);
    }

    const user = await this.prisma.users.findUnique({
      where: { id: user_id },
      select: {
        id: true,
        username: true,
        email: true,
        first_name: true,
        last_name: true,
        phone: true,
        document_type: true,
        document_number: true,
        avatar_url: true,
        created_at: true,
        addresses: {
          orderBy: { is_primary: 'desc' },
        },
        // QUI-1217: the buyer's saved permissions in this store, so checkout
        // shows the real state instead of a default.
        store_users: {
          where: { store_id: RequestContextService.getStoreId() ?? -1 },
          select: { whatsapp_consent: true, ai_ads_consent: true },
          take: 1,
        },
      },
    });

    if (!user) {
      throw new VendixHttpException(ErrorCodes.ECOM_ACCOUNT_001);
    }

    const { store_users, ...profile } = user;
    const link = store_users[0];
    return {
      ...profile,
      ...(link ? permissionsFromRow(link) : {}),
    };
  }

  async updateProfile(dto: UpdateProfileDto) {
    // user_id se obtiene del contexto del JWT
    const context = RequestContextService.getContext();
    const user_id = context?.user_id;

    if (!user_id) {
      throw new VendixHttpException(ErrorCodes.AUTH_CONTEXT_001);
    }

    const user = await this.prisma.users.findUnique({
      where: { id: user_id },
    });

    if (!user) {
      throw new VendixHttpException(ErrorCodes.ECOM_ACCOUNT_001);
    }

    const updated = await this.prisma.users.update({
      where: { id: user_id },
      data: {
        first_name: dto.first_name,
        last_name: dto.last_name,
        phone: dto.phone,
        document_type: dto.document_type as any,
        document_number: dto.document_number,
        avatar_url: dto.avatar_url,
        username: dto.username,
        updated_at: new Date(),
      },
      select: {
        id: true,
        email: true,
        first_name: true,
        last_name: true,
        phone: true,
        document_type: true,
        document_number: true,
        avatar_url: true,
        username: true,
      },
    });
    // QUI-1256: the store inbox links the conversations of the new phone.
    const store_id = context?.store_id;
    if (dto.phone !== undefined && store_id) {
      const event: CustomerContactChangedEvent = {
        store_id,
        customer_id: user_id,
      };
      this.eventEmitter?.emit(CUSTOMER_CONTACT_CHANGED, event);
    }
    return updated;
  }

  async changePassword(dto: ChangePasswordDto) {
    // user_id se obtiene del contexto del JWT
    const context = RequestContextService.getContext();
    const user_id = context?.user_id;

    if (!user_id) {
      throw new VendixHttpException(ErrorCodes.AUTH_CONTEXT_001);
    }

    const user = await this.prisma.users.findUnique({
      where: { id: user_id },
    });

    if (!user) {
      throw new VendixHttpException(ErrorCodes.ECOM_ACCOUNT_001);
    }

    const is_valid = await bcrypt.compare(dto.current_password, user.password);
    if (!is_valid) {
      throw new VendixHttpException(ErrorCodes.ECOM_ACCOUNT_002);
    }

    const hashed_password = await bcrypt.hash(dto.new_password, 12);

    await this.prisma.users.update({
      where: { id: user_id },
      data: { password: hashed_password, updated_at: new Date() },
    });
    // La misma persona puede ser empleada: su contraseña es una sola.
    await revokeMcpKeysOfUser(this.prisma.withoutScope(), user_id);

    return { message: 'Password changed successfully' };
  }

  async getOrders(page = 1, limit = 10) {
    // store_id y user_id se aplican automáticamente por EcommercePrismaService
    const skip = (page - 1) * limit;

    const [data, total] = await Promise.all([
      this.prisma.orders.findMany({
        where: {}, // store_id y customer_id se aplican automáticamente
        skip,
        take: Number(limit),
        orderBy: { created_at: 'desc' },
        select: {
          id: true,
          order_number: true,
          state: true,
          grand_total: true,
          currency: true,
          created_at: true,
          placed_at: true,
          completed_at: true,
          total_paid: true,
          service_session_id: true,
          // Pull the first order item's product name so the list view
          // can show "1 producto(s): <name>" instead of just the count.
          // We take 1 ordered by id asc to get a stable "first" item.
          order_items: {
            select: { product_name: true },
            take: 1,
            orderBy: { id: 'asc' },
          },
          _count: {
            select: { order_items: true },
          },
        },
      }),
      this.prisma.orders.count({
        where: {}, // store_id y customer_id se aplican automáticamente
      }),
    ]);

    const sessions = await this.serviceSessionSummaries(
      data.map((order) => order.service_session_id).filter((id): id is number => id != null),
    );

    return {
      data: data.map((order) => {
        const { order_items, _count, ...rest } = order;
        return {
          ...rest,
          item_count: _count.order_items,
          first_item_name: order_items?.[0]?.product_name ?? null,
          // Orden de estación de servicio: qué se atendió y dónde.
          service_session: order.service_session_id ? sessions.get(order.service_session_id) ?? null : null,
        };
      }),
      meta: {
        total,
        page: Number(page),
        limit: Number(limit),
        total_pages: Math.ceil(total / Number(limit)),
      },
    };
  }

  /**
   * Bruto por línea derivado en LECTURA (C.8 / ADR-06). `unit_price`/
   * `total_price` siguen en la base. Si `final_unit_price` está poblado se
   * respeta; si no, delega al util canónico `resolveOrderLinePrintedGross`
   * (`tax_amount_item` es impuesto POR UNIDAD de precio, ADR-10).
   */
  /**
   * Cocina por línea (paridad guest order-summary): devuelve el estado
   * in-flight (`pending`/`in_preparation`/`ready`) si hay alguno, si no el
   * más reciente. Null = la línea nunca se disparó a cocina.
   */
  private kitchenStatusFor(
    ticketItems: { id: number; status: string }[] | null | undefined,
  ): string | null {
    if (!ticketItems || ticketItems.length === 0) return null;
    const inFlight = ticketItems.find(
      (k) =>
        k.status === 'pending' ||
        k.status === 'in_preparation' ||
        k.status === 'ready',
    );
    if (inFlight) return inFlight.status;
    return ticketItems[0].status;
  }

  private deriveLineGross(item: {
    unit_price: any;
    total_price: any;
    tax_amount_item?: any;
    final_unit_price?: any;
    price_unit_quantity?: any;
    quantity: any;
    weight?: any;
  }): { unit_price_gross: number; line_total_gross: number } {
    if (item.final_unit_price != null) {
      const netUnit = Number(item.unit_price ?? 0);
      const netTotal = Number(item.total_price ?? 0);
      const grossUnit = Number(item.final_unit_price);
      const multiplier =
        netUnit !== 0 ? netTotal / netUnit : Number(item.quantity ?? 0);
      return {
        unit_price_gross: Math.round(grossUnit * 100) / 100,
        line_total_gross: Math.round(grossUnit * multiplier * 100) / 100,
      };
    }
    const { gross_unit_price, gross_total_price } =
      resolveOrderLinePrintedGross(item);
    return {
      unit_price_gross: gross_unit_price,
      line_total_gross: gross_total_price,
    };
  }

  async getOrderDetail(order_id: number) {
    // store_id y user_id se aplican automáticamente por EcommercePrismaService
    const order = await this.prisma.orders.findFirst({
      where: {
        id: order_id,
        // store_id y customer_id se aplican automáticamente
      },
      include: {
        order_items: {
          include: {
            products: {
              include: {
                product_images: {
                  where: { is_main: true },
                  take: 1,
                },
              },
            },
            order_item_options: {
              orderBy: { id: 'asc' },
              select: { option_name: true, note: true },
            },
            // Cocina en vivo + ETA variant-aware (paridad guest
            // order-summary): solo estado e id del ticket-item.
            kitchen_ticket_items: {
              orderBy: { id: 'desc' },
              select: PROGRESS_KITCHEN_ROW_SELECT,
            },
            product_variants: {
              select: { preparation_time_minutes: true },
            },
          },
        },
        payments: {
          include: {
            store_payment_method: {
              include: {
                system_payment_method: true,
              },
            },
          },
        },
        addresses_orders_shipping_address_idToaddresses: true,
        dispatch_notes: PROGRESS_DISPATCH_NOTES,
        order_events: PROGRESS_ORDER_EVENTS,
        bookings: {
          include: { product: { select: { name: true } } },
          orderBy: { date: 'asc' },
        },
        // Persisted discount snapshots — read what was actually charged,
        // never recalculate against current promotions/coupons.
        order_promotions: {
          // Filas en 0 = promociones que dejaron de aplicar tras una edición.
          where: { discount_amount: { gt: 0 } },
          select: {
            id: true,
            promotion_id: true,
            discount_amount: true,
            created_at: true,
            promotions: {
              select: {
                id: true,
                name: true,
                code: true,
                type: true,
                scope: true,
                value: true,
              },
            },
          },
          orderBy: { created_at: 'asc' },
        },
        coupon_uses: {
          select: {
            id: true,
            coupon_id: true,
            discount_applied: true,
            used_at: true,
            coupon: {
              select: {
                id: true,
                code: true,
                name: true,
                discount_type: true,
                discount_value: true,
              },
            },
          },
          orderBy: { used_at: 'asc' },
        },
        // Identidad de la tienda + insumos del gate fiscal C.7 (paridad
        // guest order-summary): nombre/logo del encabezado, settings para
        // el default de ETA y el gate de IVA.
        stores: {
          select: {
            id: true,
            name: true,
            logo_url: true,
            industries: true,
            store_settings: { select: { settings: true } },
            organizations: {
              select: {
                fiscal_scope: true,
                organization_settings: { select: { settings: true } },
              },
            },
          },
        },
      },
    });

    if (!order) {
      throw new NotFoundException('Order not found');
    }

    // ETA default de la tienda (paridad guest): default de settings, 15 si ausente.
    const defaultPrep =
      (order.stores?.store_settings?.settings as any)?.operations
        ?.default_preparation_time_minutes ?? 15;

    // MAX por ítem ACTIVO físico/preparado (variante ?? producto
    // ?? default tienda). Las líneas canceladas se muestran pero no manejan ETA.
    const physicalItems = order.order_items.filter(
      (i) => i.cancelled_at == null && i.products?.product_type !== 'service',
    );
    const prep_minutes_max = physicalItems.length
      ? Math.max(
          ...physicalItems.map(
            (i) =>
              i.product_variants?.preparation_time_minutes ??
              i.products?.preparation_time_minutes ??
              defaultPrep,
          ),
        )
      : null;

    // Logo firmado defensivo: si S3 falla, null y la vista usa el fallback.
    let storeLogoUrl: string | null = null;
    try {
      storeLogoUrl = order.stores?.logo_url
        ? ((await this.s3Service.signUrl(order.stores.logo_url)) ?? null)
        : null;
    } catch {
      storeLogoUrl = null;
    }

    // C.7 (paridad guest) — gate fiscal Subtotal/Impuestos, fail-closed.
    const printsVatBreakdown = resolvePrintsVatBreakdownForPrint(
      order.stores?.organizations,
      order.stores,
    );

    const serviceSession = order.service_session_id
      ? (await this.serviceSessionSummaries([order.service_session_id])).get(order.service_session_id) ?? null
      : null;
    // Sin claves ni PIN: un walk-in mal asignado expondría los datos de otro cliente.
    const serviceIntake = order.service_session_id
      ? await loadSessionIntakeAnswers(this.storePrisma, order.store_id, order.service_session_id, { hideSensitive: true })
      : [];
    const lateUnavailable = lateUnavailableBookingIds(order.payments);
    // QUI-1486: mismo cálculo que el invitado y los avisos en vivo.
    const progress = customerOrderProgress(order, order.stores?.industries);

    return {
      id: order.id,
      order_number: order.order_number,
      state: order.state,
      progress,
      service_session: serviceSession ? { ...serviceSession, intake: serviceIntake } : null,
      total_paid: order.total_paid,
      subtotal_amount: order.subtotal_amount,
      discount_amount: order.discount_amount,
      tax_amount: order.tax_amount,
      shipping_cost: order.shipping_cost,
      grand_total: order.grand_total,
      currency: order.currency,
      created_at: order.created_at,
      placed_at: order.placed_at,
      completed_at: order.completed_at,
      channel: order.channel,
      // Drives the "home vs shop" reading of a service order on the detail
      // page: `pickup` means the customer goes to the store.
      delivery_type: order.delivery_type,
      // ETA persistido + MAX + gate fiscal + tienda (paridad guest).
      estimated_ready_at: order.estimated_ready_at,
      estimated_delivered_at: order.estimated_delivered_at,
      prep_minutes_max,
      prints_vat_breakdown: printsVatBreakdown,
      store: order.stores
        ? {
            id: order.stores.id,
            name: order.stores.name,
            logo_url: storeLogoUrl,
          }
        : null,
      shipping_address:
        order.shipping_address_snapshot ||
        order.addresses_orders_shipping_address_idToaddresses,
      items: await Promise.all(
        order.order_items.map(async (item) => ({
          id: item.id,
          // The order-detail page needs the product behind the line to send
          // the customer back to it (e.g. re-creating a service reservation
          // that was never persisted as a `bookings` row).
          product_id: item.product_id,
          product_name: item.product_name,
          variant_sku: item.variant_sku,
          variant_attributes: item.variant_attributes,
          // QUI-1152: the schedule saved in the note (`[BOOKING:{...}]`) is
          // internal; the customer sees only the text a person wrote.
          notes: stripBookingMarker(item.notes) ?? null,
          addons: orderItemAddonLabels(item.order_item_options),
          quantity: item.quantity,
          unit_price: item.unit_price,
          total_price: item.total_price,
          // C.8 (R-1, F-008 major): campos ADITIVOS — `unit_price`/
          // `total_price` de arriba NO cambian de magnitud (siguen en
          // BASE). F-008: este endpoint nunca tuvo sombra y nunca escribió
          // `final_unit_price`, así que el fallback derivado de ADR-06 es
          // el camino normal aquí, no una excepción.
          ...this.deriveLineGross(item as any),
          // [resid-fiscal] — Aditivo. La línea cancelada sigue presente
          // en la respuesta (no la quitamos: el cliente la pidió, debe
          // verla tachada con el motivo). El FE la renderiza tachada con
        //   distintivo "Cancelado" cuando `cancelled_at != null`. El total
        //   agregado ya excluye cancelados (`orders.grand_total`).
          cancelled_at: item.cancelled_at ?? null,
          cancellation_reason: item.cancellation_reason ?? null,
          image_url: item.products?.product_images?.[0]?.image_url
            ? await this.s3Service.signUrl(
                item.products.product_images[0].image_url,
              )
            : null,
          variant_image_url: item.variant_image_url
            ? await this.s3Service.signUrl(item.variant_image_url)
            : null,
          thumbnail_url: await this.s3Service.signThumbnailUrl(
            item.variant_image_url ||
              item.products?.product_images?.[0]?.image_url,
          ),
          // Tells the detail page whether the line is a bookable service.
          // Without it the page treats every order as physical: it renders
          // the shipping stepper for a service-only order and never surfaces
          // the reservation block or the "Reagendar" action.
          product_type: item.products?.product_type ?? null,
          // QUI-1162: only a bookable service offers «Reagendar reserva»; a
          // service sold without booking is bought like a product.
          requires_booking: item.products?.requires_booking === true,
          // Cocina/ETA por línea (paridad guest): estado in-flight del
          // ticket + prep variante ?? producto (null si ninguno).
          kitchen_status: progress.kitchen
            ? this.kitchenStatusFor(item.kitchen_ticket_items)
            : null,
          preparation_time_minutes:
            item.product_variants?.preparation_time_minutes ??
            item.products?.preparation_time_minutes ??
            null,
        })),
      ),
      // Comprobante por pago (paridad guest): presencia + content-type
      // del HEAD (el visor distingue PDF/imagen con él). Sin key no hay HEAD.
      payments: await Promise.all(
        order.payments.map(async (p) => {
          const hasReceipt = !!p.receipt_s3_key;
          const head = hasReceipt
            ? await this.s3Service.headObject(p.receipt_s3_key)
            : null;
          return {
            id: p.id,
            amount: p.amount,
            state: p.state,
            method: p.store_payment_method?.system_payment_method?.display_name,
            method_type: p.store_payment_method?.system_payment_method?.type ?? null,
            paid_at: p.paid_at,
            has_receipt: hasReceipt,
            receipt_content_type: head?.contentType ?? null,
          };
        }),
      ),
      bookings:
        order.bookings?.map((b: any) => ({
          id: b.id,
          booking_number: b.booking_number,
          date: b.date,
          start_time: b.start_time,
          end_time: b.end_time,
          status: b.status,
          product_id: b.product_id,
          product_name: b.product?.name,
          // «El pago gana siempre»: paid, but its slot was taken meanwhile;
          // the store contacts the customer (no error shown).
          awaiting_store_contact:
            b.status === 'cancelled' && lateUnavailable.has(b.id),
        })) || [],
      // Historical discount snapshots persisted on the order.
      applied_promotions: order.order_promotions.map((op) => ({
        id: op.id,
        promotion_id: op.promotion_id,
        name: op.promotions?.name ?? null,
        code: op.promotions?.code ?? null,
        type: op.promotions?.type ?? null,
        scope: op.promotions?.scope ?? null,
        value: op.promotions?.value ?? null,
        discount_amount: op.discount_amount,
        created_at: op.created_at,
      })),
      applied_coupons: order.coupon_uses.map((cu) => ({
        id: cu.id,
        coupon_id: cu.coupon_id,
        code: cu.coupon?.code ?? null,
        name: cu.coupon?.name ?? null,
        discount_type: cu.coupon?.discount_type ?? null,
        discount_value: cu.coupon?.discount_value ?? null,
        discount_applied: cu.discount_applied,
        used_at: cu.used_at,
      })),
    };
  }

  /**
   * Binding server-side customer→orden→pago para los endpoints de
   * comprobante (espejo de `resolveGuestPayment` con JWT en vez de token).
   * UNA sola lectura relacional; el vínculo pago↔orden lo impone la
   * propia relación, no un parámetro del cliente.
   *
   * 404 ciego: pago ajeno/inexistente y contexto sin usuario/tienda
   * responden el mismo shape de "no existe" sin distinguirlos.
   */
  private async resolveAccountPayment(
    paymentId: number,
    prisma: Pick<Prisma.TransactionClient, 'orders'> = this.prisma,
  ) {
    const context = RequestContextService.getContext();
    const user_id = context?.user_id;
    const store_id = context?.store_id;
    if (!user_id || !store_id) {
      throw new VendixHttpException(ErrorCodes.PAY_FIND_001);
    }

    // The order owns authorization. payments.customer_id may be null for valid
    // OrderFlow payments; nested projection must not impose that denormalized field.
    const order = await prisma.orders.findFirst({
      where: { store_id, customer_id: user_id, payments: { some: { id: paymentId } } },
      select: {
        id: true, state: true, store_id: true, customer_id: true,
        payments: {
          where: { id: paymentId },
          select: {
            id: true, order_id: true, state: true, receipt_s3_key: true,
            receipt_uploaded_at: true,
            store_payment_method: { select: { system_payment_method: { select: { type: true } } } },
          },
        },
      },
    });
    const payment = order?.payments[0];
    if (!order || !payment || order.store_id !== store_id || order.customer_id !== user_id || payment.order_id !== order.id) {
      throw new VendixHttpException(ErrorCodes.PAY_FIND_001);
    }
    return { payment, order };
  }

  private assertReceiptAllowed(
    payment: { state: string; store_payment_method?: { system_payment_method?: { type: string } | null } | null },
    order: { state: string },
  ): void {
    if (['cancelled', 'refunded', 'finished', 'delivered'].includes(order.state)) {
      throw new VendixHttpException(ErrorCodes.PAY_VALIDATE_001, 'Esta orden ya está cerrada y no recibe más comprobantes.');
    }
    if (['succeeded', 'captured', 'refunded', 'cancelled'].includes(payment.state)) {
      throw new VendixHttpException(ErrorCodes.PAY_VALIDATE_001, 'Este pago ya quedó resuelto y no necesita comprobante.');
    }
    const method = payment.store_payment_method?.system_payment_method?.type;
    if (method !== 'bank_transfer') {
      throw new VendixHttpException(ErrorCodes.PAY_VALIDATE_001, 'Este medio de pago no recibe comprobante. Solo la transferencia bancaria lo permite.');
    }
  }

  /**
   * Espejo de cuenta de `getGuestPaymentReceiptUrl`: URL firmada TTL 5 min
   * + HEAD de content-type. La autorización es el binding de arriba.
   */
  async getPaymentReceiptUrl(
    paymentId: number,
  ): Promise<{ url: string; expires_at: string; content_type: string | null }> {
    const { payment } = await this.resolveAccountPayment(paymentId);

    if (!payment.receipt_s3_key) {
      throw new VendixHttpException(ErrorCodes.PAY_RECEIPT_NOT_FOUND_001);
    }

    const TTL_SECONDS = AccountService.RECEIPT_URL_TTL_SECONDS;
    const [url, head] = await Promise.all([
      this.s3Service.getPresignedUrl(payment.receipt_s3_key, TTL_SECONDS),
      this.s3Service.headObject(payment.receipt_s3_key),
    ]);
    const expires_at = new Date(
      Date.now() + TTL_SECONDS * 1000,
    ).toISOString();

    return { url, expires_at, content_type: head?.contentType ?? null };
  }

  /**
   * Subida tardía del comprobante desde el detalle logueado. Mismo
   * contrato que el guest: solo `bank_transfer`, MIME
   * imagen/PDF, 5MB, sin terminales. Re-subir REEMPLAZA la key.
   */
  async uploadPaymentReceipt(
    paymentId: number,
    file: Express.Multer.File | undefined,
  ): Promise<{
    payment_id: number;
    has_receipt: boolean;
    receipt_content_type: string | null;
    receipt_uploaded_at: Date;
  }> {
    const { payment, order } = await this.resolveAccountPayment(paymentId);

    this.assertReceiptAllowed(payment, order);

    if (!file || !file.buffer?.length) {
      throw new VendixHttpException(
        ErrorCodes.PAY_VALIDATE_001,
        'Adjunta el comprobante de tu transferencia (imagen o PDF, máximo 5 MB).',
      );
    }

    if (
      !file.mimetype ||
      !AccountService.RECEIPT_ALLOWED_MIME_TYPES.includes(file.mimetype)
    ) {
      throw new VendixHttpException(ErrorCodes.VALIDATION_FILE_TYPE);
    }

    if (file.size > AccountService.RECEIPT_MAX_BYTES || file.buffer.length > AccountService.RECEIPT_MAX_BYTES) {
      throw new PayloadTooLargeException(
        'El comprobante supera los 5 MB. Comprime la imagen o el PDF e inténtalo de nuevo.',
      );
    }

    const key = await this.uploadAccountReceipt(file, order.store_id);
    const receipt_uploaded_at = new Date();
    let callbackCompleted = false;
    try {
      await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        try {
          await lockOrderLifecycle(tx, order.id, order.store_id);
        } catch (error) {
          if (error instanceof NotFoundException) {
            throw new VendixHttpException(ErrorCodes.PAY_FIND_001);
          }
          throw error;
        }
        const fresh = await this.resolveAccountPayment(paymentId, tx);
        if (fresh.order.id !== order.id || fresh.order.store_id !== order.store_id || fresh.order.customer_id !== order.customer_id) {
          throw new VendixHttpException(ErrorCodes.PAY_FIND_001);
        }
        this.assertReceiptAllowed(fresh.payment, fresh.order);
        const persisted = await tx.orders.update({
          where: {
            id: fresh.order.id, store_id: fresh.order.store_id,
            customer_id: fresh.order.customer_id, state: fresh.order.state,
          },
          data: {
            payments: {
              updateMany: {
                where: { id: fresh.payment.id, state: fresh.payment.state, receipt_s3_key: fresh.payment.receipt_s3_key },
                data: { receipt_s3_key: key, receipt_uploaded_at },
              },
            },
          },
          select: { payments: { where: { id: paymentId }, select: { receipt_s3_key: true } } },
        });
        // Nested updateMany has no count: a successful parent update alone is not
        // evidence that the receipt CAS actually matched/applied.
        if (persisted.payments[0]?.receipt_s3_key !== key) {
          throw new VendixHttpException(ErrorCodes.PAY_FIND_001);
        }
        callbackCompleted = true;
      });
    } catch (error) {
      const definitelyAborted = error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2034';
      if (!callbackCompleted || definitelyAborted) {
        try {
          await this.s3Service.deleteFile(key);
        } catch (cleanupError) {
          this.logger.warn(`Orphan receipt cleanup failed for key ${key}: ${(cleanupError as Error)?.message}`);
        }
      } else {
        // Commit acknowledgement may be lost after the callback completed. The
        // key can already be referenced: leave it for the existing offline purge.
        this.logger.warn(`Receipt commit outcome uncertain for key ${key}; retained for reconciliation.`);
      }
      throw error;
    }

    return {
      payment_id: payment.id,
      has_receipt: true,
      receipt_content_type: file.mimetype,
      receipt_uploaded_at,
    };
  }

  /**
   * Espejo de `uploadGuestReceipt` con la tienda del binding (orden del
   * customer). Misma key `.../receipts/{YYYY}/{MM}/{uuid}-{sanitized}`.
   */
  private async uploadAccountReceipt(
    file: Express.Multer.File,
    storeId: number,
  ): Promise<string> {
    // `organizations` no existe como delegate en el prisma scopeado:
    // se lee por relación desde la tienda (mismo shape que el guest).
    const store = await this.prisma.stores.findUnique({
      where: { id: storeId },
      select: {
        id: true,
        slug: true,
        organization_id: true,
        organizations: { select: { id: true, slug: true } },
      },
    });
    if (!store) {
      throw new VendixHttpException(ErrorCodes.STORE_FIND_001);
    }

    const organization = store.organizations;
    if (!organization) {
      throw new VendixHttpException(ErrorCodes.ORG_FIND_001);
    }

    const basePath = this.receiptPaths.buildReceiptPath(
      { id: organization.id, slug: organization.slug },
      { id: store.id, slug: store.slug },
    );

    const now = new Date();
    const year = String(now.getUTCFullYear());
    const month = String(now.getUTCMonth() + 1).padStart(2, '0');

    const safeFilename = this.sanitizeReceiptFilename(file.originalname);
    const key = `${basePath}/${year}/${month}/${crypto.randomUUID()}-${safeFilename}`;

    await this.s3Service.uploadFile(file.buffer, key, file.mimetype);
    return key;
  }

  /**
   * Solo `[a-zA-Z0-9._-]`, resto a `_`; vacío ⇒ `receipt`.
   */
  private sanitizeReceiptFilename(name: string | undefined | null): string {
    const base = (name ?? '').split(/[\\/]/).pop() ?? '';
    const sanitized = base.replace(/[^a-zA-Z0-9._-]/g, '_');
    return sanitized.length > 0 ? sanitized : 'receipt';
  }

  async getAddresses() {
    // user_id se aplica automáticamente por EcommercePrismaService
    return this.prisma.addresses.findMany({
      where: {}, // user_id se aplica automáticamente
      orderBy: { is_primary: 'desc' },
    });
  }

  async createAddress(dto: CreateAddressDto) {
    // user_id se obtiene del contexto del JWT
    const context = RequestContextService.getContext();
    const user_id = context?.user_id;

    if (!user_id) {
      throw new VendixHttpException(ErrorCodes.AUTH_CONTEXT_001);
    }

    // If is_primary, unset other primary addresses (user_id se aplica automáticamente)
    if (dto.is_primary) {
      await this.prisma.addresses.updateMany({
        where: { is_primary: true }, // user_id se aplica automáticamente
        data: { is_primary: false },
      });
    }

    // user_id se inyecta automáticamente
    return this.prisma.addresses.create({
      data: {
        address_line1: dto.address_line1,
        address_line2: dto.address_line2,
        city: dto.city,
        state_province: dto.state_province,
        country_code: dto.country_code,
        postal_code: dto.postal_code,
        phone_number: dto.phone_number,
        latitude: dto.latitude,
        longitude: dto.longitude,
        is_primary: dto.is_primary || false,
        type: 'shipping',
      },
    });
  }

  async deleteAddress(address_id: number) {
    // user_id se aplica automáticamente por EcommercePrismaService
    const address = await this.prisma.addresses.findFirst({
      where: {
        id: address_id,
        // user_id se aplica automáticamente
      },
    });

    if (!address) {
      throw new VendixHttpException(ErrorCodes.ECOM_ACCOUNT_001);
    }

    await this.prisma.addresses.delete({
      where: { id: address_id },
    });

    return { message: 'Address deleted' };
  }

  async updateAddress(address_id: number, dto: UpdateAddressDto) {
    const context = RequestContextService.getContext();
    const user_id = context?.user_id;

    if (!user_id) {
      throw new VendixHttpException(ErrorCodes.AUTH_CONTEXT_001);
    }

    // Verify address belongs to user
    const address = await this.prisma.addresses.findFirst({
      where: {
        id: address_id,
        user_id,
      },
    });

    if (!address) {
      throw new VendixHttpException(ErrorCodes.ECOM_ACCOUNT_001);
    }

    // If is_primary, unset other primary addresses
    if (dto.is_primary) {
      await this.prisma.addresses.updateMany({
        where: { user_id, is_primary: true },
        data: { is_primary: false },
      });
    }

    return this.prisma.addresses.update({
      where: { id: address_id },
      data: {
        address_line1: dto.address_line1,
        address_line2: dto.address_line2,
        city: dto.city,
        state_province: dto.state_province,
        country_code: dto.country_code,
        postal_code: dto.postal_code,
        phone_number: dto.phone_number,
        latitude: dto.latitude,
        longitude: dto.longitude,
        is_primary: dto.is_primary,
        type: dto.type,
      },
    });
  }

  async setAddressPrimary(address_id: number) {
    const context = RequestContextService.getContext();
    const user_id = context?.user_id;

    if (!user_id) {
      throw new VendixHttpException(ErrorCodes.AUTH_CONTEXT_001);
    }

    // Verify address belongs to user
    const address = await this.prisma.addresses.findFirst({
      where: {
        id: address_id,
        user_id,
      },
    });

    if (!address) {
      throw new VendixHttpException(ErrorCodes.ECOM_ACCOUNT_001);
    }

    // Unset all primary addresses for this user
    await this.prisma.addresses.updateMany({
      where: { user_id },
      data: { is_primary: false },
    });

    // Set new primary
    return this.prisma.addresses.update({
      where: { id: address_id },
      data: { is_primary: true },
    });
  }
}
