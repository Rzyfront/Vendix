import { resolveOrderLinePrintedGross } from 'src/domains/store/taxes/utils/final-price.util';
import {
  Inject,
  Injectable,
  Logger,
  ConflictException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { assertNoActiveFinancialSplit } from '../../store/orders/shared/financial-split-policy';
import { Prisma } from '@prisma/client';
import type Redis from 'ioredis';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import { VendixHttpException, ErrorCodes } from '../../../common/errors';
import { TablesService } from '../../store/tables/tables.service';
import { TableSessionsService } from '../../store/tables/table-sessions.service';
import { SettingsService } from '../../store/settings/settings.service';
import { CustomersService } from '../../store/customers/customers.service';
import { KitchenFireService } from '../../store/kitchen-fire/kitchen-fire.service';
import { MenuAvailabilityCheckerService } from '../../store/menus/menu-availability-checker.service';
import { NotificationsSseService } from '../../store/notifications/notifications-sse.service';
import { NotificationsService } from '../../store/notifications/notifications.service';
import { StorePaymentMethodsService } from '../../store/payments/services/store-payment-methods.service';
import { WebhookHandlerService } from '../../store/payments/services/webhook-handler.service';
import { getPaidTowardSale } from '../../store/payments/services/payment-validator.service';
import { COMPLETED_REFUNDS_NET_SELECT } from '../../store/orders/shared/refund-cancelled-lines.util';
import {
  creditOrderBalanceDue,
  creditSettledCents,
  withCreditReceivable,
  type CreditReceivable,
} from '../../store/payments/utils/order-balance-sync.util';
import { PaymentEncryptionService } from '../../store/payments/services/payment-encryption.service';
import { WompiClientFactory } from '../../store/payments/processors/wompi/wompi.factory';
import { WompiClient } from '../../store/payments/processors/wompi/wompi.client';
import {
  type WompiLookup,
  startedInPreviousAccount,
  wompiAccounts,
  wompiLookup,
} from '../../store/payments/processors/wompi/wompi-accounts';
import { refusedByGateway } from '../../store/payments/connectors/payment-gateways';
import { WompiEnvironment } from '../../store/payments/processors/wompi/wompi.types';
import { ORDER_PAYMENTS_CHANGED_EVENT } from '../../store/orders/services/order-sse.service';
import { ReportedPaymentsService } from '../../store/reported-payments/reported-payments.service';
import { ReportPaymentDto } from '../../store/reported-payments/dto/report-payment.dto';
import {
  findRepeatedReport,
  isReportableMethod,
  isReportedPayment,
  needsReceipt,
  reportedMark,
} from '../../store/reported-payments/reported-payment.util';
import { PaymentReceiptUploadService } from '../../store/payment-validation/services/payment-receipt-upload.service';
import { awaitingBankAmount, isAwaitingBank, isRejectedAwaitedTransfer } from '../../store/payment-validation/awaited-transfer.util';
import { S3Service } from '@common/services/s3.service';
import {
  resolveTip,
  resolveTipPolicy,
  type TipsSettingsLike,
} from '../../../common/utils/tip.util';
import { storeIsRestaurant } from '../../../common/helpers/industry-capabilities.helper';
import { AddItemsToTableSessionDto } from '../../store/tables/dto';
import {
  isKitchenAutoFireOn,
  isNothingToSend,
  kitchenSendFailedNotice,
  loadRestaurantSettings,
  qrAutoFires,
  sendUnsentDishes,
} from '../../store/kitchen-fire/kitchen-auto-fire.util';
import { orderItemAddonLabels } from '@common/utils/order-item-addons.util';
import { stripBookingMarker } from '@common/utils/booking-note-marker.util';
// C.7 (CP-pos-exclusive-tax-double-charge, ADR-12) — mismo resolvedor que
// usan los providers del gateway de impresión para las superficies
// `@OptionalAuth` (sin usuario del que leer el estado fiscal).
import { resolvePrintsVatBreakdownForPrint } from '../../store/print-formats/services/print-vat-breakdown.resolver';
import {
  CallWaiterDto,
  IdentifyTableDto,
  PayTableDto,
  RequestBillDto,
  RequestSplitDto,
} from './dto';

/**
 * QR-por-mesa scan behavior — mirrors the `restaurant.qr_scan_behavior`
 * setting (settings-schemas.dto.ts). Defaults to `menu_only` when the
 * block is absent so legacy stores are not surprised by an open tab.
 */
export type QrScanBehavior =
  | 'menu_only'
  | 'mark_occupied'
  | 'open_tab'
  | 'require_staff';

export interface ResolveByTokenResult {
  store_id: number;
  table: { id: number; name: string };
  behavior: QrScanBehavior;
  auto_fire: boolean;
  enable_table_checkout: boolean;
  session_id?: number;
  /**
   * Welcome-wizard gates (Step 4). Both are read from `pos.*` in the same
   * `store_settings` row `getQrSettings` already loads (single read), so the
   * storefront can offer/skip the anonymous option without a second request.
   */
  allow_anonymous: boolean;
  anonymous_default: boolean;
  /**
   * Identity currently attached to the table's active session (if any),
   * resolved SERVER-SIDE from `orders.customer_id`. `null` when the session
   * is anonymous or no session is open. The full `store_settings` object is
   * never exposed — only these derived flags.
   *
   * F1: `name` is the full name ONLY for the authenticated holder
   * (`req.user.id === customer.id`); any other viewer gets the first name.
   */
  customer: { id: number; name: string } | null;
  /**
   * HIGH-6 (cambio de mesa) — sólo presente, y siempre `true`, cuando el
   * cliente mandó el parámetro OPCIONAL `session_id` con la sesión que su
   * `localStorage` creía tener y esa sesión sigue ABIERTA pero en OTRA mesa.
   *
   * Es el aviso en frío: el comensal recargó la página (o cerró y volvió) sin
   * haber recibido el `session_moved` por SSE, y el `public_token` que trae
   * apunta a una mesa que hoy tiene una cuenta que no es la suya. Ausente
   * cuando no se manda el parámetro, cuando la sesión conocida sigue siendo
   * la activa de esta mesa, o cuando ya se cerró (ese caso lo cubre el
   * carril `session_closed`, cuyo mensaje al comensal es distinto).
   */
  session_moved?: boolean;
  /**
   * Solo en recargas (`resume`): la cuenta de esa visita ya no está abierta. No
   * se vuelve a abrir ni se entrega la de quien ocupe la mesa ahora.
   */
  session_closed?: boolean;
}

/**
 * Result of the welcome-wizard identify endpoint (Step 3). `customer` is
 * `null` for the anonymous mode; `session_id` echoes the active session the
 * identity was attached to (null in pre-session modes where no tab exists
 * yet — the client persists the identity and re-sends it on `call-waiter`).
 */
export interface IdentifyTableResult {
  ok: true;
  customer: { id: number; name: string } | null;
  session_id: number | null;
}

export interface AddOrderItemsResult {
  session_id: number;
  order_id: number;
  added: number;
  fired: boolean;
}

export interface ConfirmStaffResult {
  session_id: number;
  order_id: number;
  opened_by: number;
}

export interface SetGuestsResult {
  session_id: number;
  guest_count: number;
}

export interface BillItemView {
  name: string;
  quantity: number;
  unit_price: number;
  total: number;
  /**
   * C.8 (R-1, F-077 partial) — campos ADITIVOS: `unit_price`/`total` de
   * arriba NO cambian de magnitud (siguen en BASE). Derivados en lectura
   * con el fallback de ADR-06 (`final_unit_price ?? (unit_price +
   * tax_amount_item / line_units)`) — este endpoint nunca escribe
   * `final_unit_price`, así que el fallback es el camino normal.
   */
  unit_price_gross: number;
  line_total_gross: number;
  /**
   * C.7 (CP-pos-exclusive-tax-double-charge, ADR-07/ADR-12) — aditivo,
   * derivado igual que `line_total_gross` de arriba: `line_total_gross -
   * total`. Es el impuesto de la línea completa (no por unidad), coherente
   * con `total` (BASE) y `line_total_gross` (bruto) — cierra el hueco por
   * el que el pie del panel QR-mesa quedaba huérfano por construcción
   * (§5.3: sin este dato no hay con qué explicar la diferencia).
   */
  tax_amount: number;
  /**
   * Aditivo (U2-H1) — marca de línea cancelada (soft cancel). La línea sigue
   * en la lista, pero el cliente debe excluirla del Subtotal: los totales de
   * cabecera (`grand_total`, `balance_due`) ya la excluyen.
   */
  cancelled_at: Date | null;
  /**
   * Diner-facing thumbnail: the variant's denormalized image when the line
   * is a variant, else the product's primary image (lowest `sort_order`),
   * else `null`.
   *
   * Returned as a SIGNED S3 URL (24h) — matches the catalog/cart/account
   * contract (vendix-s3-storage). The DB stores raw S3 keys; signing happens
   * on read inside `getBill`. Already-signed (HTTP-with-query-string) values
   * are passed through untouched to avoid double-signing.
   */
  image_url: string | null;
  /** Miniatura firmada de `image_url` (aditivo). Puede no existir en S3. */
  thumbnail_url: string | null;
  /** Adiciones de la línea (nombre y nota). Su valor ya está en el precio. */
  addons: string[];
  /**
   * Nota libre de preparación del mesero o comensal (ej: "sin cebolla").
   */
  notes?: string | null;
}

export interface BillView {
  table: { id: number; name: string };
  session_id: number;
  order_id: number;
  items: BillItemView[];
  subtotal: number;
  /**
   * C.8 (F-077 partial, major) — aditivo. `subtotal` (arriba) y
   * `grand_total` (abajo) divergen exactamente en este monto cuando la
   * línea es exclusiva; sin este campo la diferencia queda huérfana en el
   * documento con el que el comensal anónimo decide pagar (ADR-07). Cierre
   * PARCIAL de F-077: expone el dato; el rótulo de pie en el storefront no
   * está en los `Resources` de este paso (ningún archivo de
   * `store-ecommerce`/`table-banner` frontend fue asignado a C.8).
   */
  tax_amount: number;
  grand_total: number;
  /**
   * Propina SUGERIDA por la tienda (`pos.tips.suggested_*`). Solo informativa:
   * `payTable` no la aplica. `null` si no hay política sugerida o la orden ya
   * tiene propina. `amount` se calcula sobre productos brutos (subtotal + IVA);
   * `total_with_tip` = `balance_due + amount` si queda saldo, o
   * `grand_total + amount` si la cuenta ya está saldada.
   */
  suggested_tip: {
    label: string;
    type: 'percentage' | 'fixed';
    value: number;
    amount: number;
    total_with_tip: number;
  } | null;
  /** Sum of settled payments against this order (see `dinerPaidAmount`). */
  total_paid: number;
  /** Outstanding amount the diner still owes (see `dinerBalanceDue`). */
  balance_due: number;
  /** QUI-1488 — lo que se puede pagar ya: el saldo sin lo que se verifica en el banco. */
  payable_amount: number;
  /**
   * QUI-1351 — manual payments still waiting for the cash register, so the diner
   * can attach the receipt after reloading the page. Never the file itself.
   */
  pending_payments: DinerPendingPayment[];
  currency: string;
  /**
   * C.7 (ADR-12) — gate fiscal del documento, resuelto por
   * `resolvePrintsVatBreakdownForPrint` (fail-closed). Gobierna en el
   * storefront si `subtotal`/`tax_amount` se muestran juntos (regla
   * anti-huérfana §5.3): sin responsabilidad de IVA declarada, o sin el
   * área fiscal `invoicing` activa, viaja en `false` y el panel no
   * desglosa impuesto aunque `tax_amount` sea positivo.
   */
  prints_vat_breakdown: boolean;
}

export interface DinerPendingPayment {
  payment_id: number;
  amount: number;
  method_type: string;
  has_receipt: boolean;
  /** QUI-1488 — el personal ya lo confirmó; falta que llegue al banco. */
  awaiting_bank: boolean;
  /** QUI-1488 — en Pagos marcaron que no llegó: hace falta otro comprobante u otro método. */
  bank_rejected: boolean;
  store_payment_method_id: number | null;
  method_name: string | null;
  reference: string | null;
  /** QUI-1519 — lo avisó el comensal y caja no lo ha registrado: lo puede corregir. */
  editable: boolean;
}

/** QUI-1351 — métodos que confirma el personal y admiten comprobante. */
const MANUAL_TABLE_METHODS = ['cash', 'bank_transfer', 'card', 'voucher', 'paypal'] as const;

/** Intentos de subir comprobante por cuenta de mesa y ventana de tiempo. */
const DINER_RECEIPT_MAX_ATTEMPTS = 10;
const DINER_RECEIPT_WINDOW_SECONDS = 60 * 60;

/** QUI-1343 — what `dinerPaidAmount` reads from the order. */
const DINER_PAID_SELECT = {
  id: true,
  store_id: true,
  grand_total: true,
  tip_amount: true,
  total_paid: true,
  remaining_balance: true,
  payment_form: true,
  active_financial_split_id: true,
  refunds: COMPLETED_REFUNDS_NET_SELECT,
  payments: {
    select: {
      id: true,
      state: true,
      amount: true,
      withheld_amount: true,
      paid_at: true,
      gateway_response: true,
      receipt_uploaded_at: true,
      store_payment_method_id: true,
    },
  },
} satisfies Prisma.ordersSelect;

/**
 * Propina sugerida que ve el comensal, sobre los productos brutos. `null` si la
 * tienda no la sugiere o la orden ya tiene propina.
 */
function suggestedTipFor(
  order: {
    tip_amount?: unknown;
    subtotal_amount?: unknown;
    tax_amount?: unknown;
    stores?: { store_settings?: { settings?: unknown } | null } | null;
  },
  payable: number,
): BillView['suggested_tip'] {
  if (Number(order.tip_amount ?? 0) > 0) return null;
  const settings = order.stores?.store_settings?.settings as { pos?: { tips?: TipsSettingsLike } } | null | undefined;
  const { suggested } = resolveTipPolicy(settings?.pos?.tips, true);
  if (!suggested) return null;
  const round2 = (v: number) => Math.round((Number(v || 0) + Number.EPSILON) * 100) / 100;
  const grossBase = round2(Number(order.subtotal_amount ?? 0) + Number(order.tax_amount ?? 0));
  const { amount } = resolveTip({ tip_type: suggested.type, tip_value: suggested.value }, grossBase, round2);
  if (!(amount > 0)) return null;
  return {
    label: suggested.type === 'percentage' ? `Propina sugerida (${suggested.value}%)` : 'Propina sugerida',
    type: suggested.type,
    value: suggested.value,
    amount,
    total_with_tip: round2(payable + amount),
  };
}

/**
 * QUI-1343 — what the diner already paid, from the settled payments, as the
 * staff screen does: `total_paid` may miss an online payment and would ask for
 * the money again. A split check is paid by account and keeps `total_paid`; a
 * credit order also has abonos outside `payments`, so the larger one counts.
 */
function dinerPaidAmount(
  order: Prisma.ordersGetPayload<{ select: typeof DINER_PAID_SELECT }> | null,
): number {
  const stored = Number(order?.total_paid ?? 0);
  if (!order || order.active_financial_split_id != null) return stored;
  if (order.payment_form === '2') {
    return Math.max(stored, creditSettledCents(order.payments) / 100);
  }
  return Math.max(getPaidTowardSale(order).toNumber(), 0);
}

/** QUI-1360 — what the diner owes, with the same rule as the staff screen. */
function dinerBalanceDue(
  order:
    | (Prisma.ordersGetPayload<{ select: typeof DINER_PAID_SELECT }> & {
        receivable: CreditReceivable | null;
      })
    | null,
  grandTotal: number,
): number {
  if (order?.payment_form === '2' && order.active_financial_split_id == null) {
    return creditOrderBalanceDue(order, order.payments);
  }
  return Math.max(Math.round((grandTotal - dinerPaidAmount(order)) * 100) / 100, 0);
}

/**
 * QUI-1488 — lo que ya espera al banco está comprometido: pagarlo otra vez le
 * cobraría dos veces al comensal. QUI-1519: lo avisado con comprobante, igual.
 */
function dinerPayable(payments: Parameters<typeof awaitingBankAmount>[0], balanceDue: number) {
  const awaited = awaitingBankAmount(payments);
  const reported = payments
    .filter(
      (payment) =>
        isReportedPayment(payment) &&
        !isAwaitingBank(payment) &&
        !isRejectedAwaitedTransfer(payment) &&
        payment.receipt_uploaded_at,
    )
    .reduce((sum, payment) => sum + Number(payment.amount), 0);
  return {
    awaited,
    reported,
    payable: Math.max(Math.round((balanceDue - awaited - reported) * 100) / 100, 0),
  };
}

/**
 * Result for the diner-side pay endpoint. Mirrors the response shape of
 * `POST /ecommerce/checkout/prepare-wompi-payment` (so the storefront can
 * reuse its widget plumbing) but collapses manual methods to a flat
 * `{ payment_id, state }` payload — no Wompi widget data is needed for
 * `cash` / `bank_transfer`.
 */
export interface PayTableResult {
  payment_id: number;
  state: string;
  next?: 'wompi_widget';
  wompi_data?: {
    public_key: string;
    currency: string;
    amount_in_cents: number;
    reference: string;
    signature_integrity: string;
    redirect_url: string;
    acceptance_token: string;
    accept_personal_auth: string;
    customer_email: string;
  };
}

/**
 * Server-derived binding for the diner SSE stream. Always includes the
 * resolved `table_id` (from the `public_token`) so the stream filter can
 * receive `session_opened` events before a session is actually open —
 * otherwise the comensal in `menu_only` / `mark_occupied` / `require_staff`
 * modes would be deaf to the table transitioning into a tab they can join.
 *
 * `session_id` / `order_id` are nullable for the pre-session window; once a
 * session opens, the SSE handler can re-resolve the binding with all three
 * fields populated (typically the comensal reconnects after seeing
 * `session_opened`).
 *
 * All ids are derived SERVER-SIDE from the token — a diner can only ever
 * see KDS/bill events for their own table.
 */
export interface DinerStreamBinding {
  table_id: number;
  session_id: number | null;
  order_id: number | null;
}

/**
 * EcommerceTablesService
 *
 * QR-por-mesa — Pasos 6 + 8.
 *
 * Public-facing service that resolves a table by its `public_token` (the
 * value embedded in the QR URL) and orchestrates the configured scan
 * behavior (`restaurant.qr_scan_behavior`):
 *
 *   - `menu_only`     → no-op, returns context only.
 *   - `mark_occupied` → flips table status to 'occupied' (idempotent).
 *   - `open_tab`      → opens an anonymous table session (draft order +
 *                       table_session) via `TableSessionsService.openTableSessionPublic`.
 *   - `require_staff` → does NOT open a session; notifies store staff via
 *                       SSE so a mesero can confirm and open the tab.
 *
 * Step 8 adds `addOrderItems` (auto-pedido a la cuenta) and `confirmStaff`
 * (mesero confirms a `require_staff` scan).
 *
 * Tenant scope: every read/write relies on `StorePrismaService`
 * auto-scoping. The store_id is resolved from the request context
 * (populated by `DomainResolverMiddleware` from the ecommerce domain).
 */
@Injectable()
export class EcommerceTablesService {
  private readonly logger = new Logger(EcommerceTablesService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly tablesService: TablesService,
    private readonly tableSessionsService: TableSessionsService,
    private readonly settingsService: SettingsService,
    private readonly customersService: CustomersService,
    private readonly kitchenFireService: KitchenFireService,
    private readonly menuAvailabilityChecker: MenuAvailabilityCheckerService,
    private readonly sseService: NotificationsSseService,
    private readonly notificationsService: NotificationsService,
    private readonly storePaymentMethodsService: StorePaymentMethodsService,
    private readonly paymentEncryptionService: PaymentEncryptionService,
    private readonly wompiClientFactory: WompiClientFactory,
    private readonly s3Service: S3Service,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly webhookHandler: WebhookHandlerService,
    private readonly receiptUploads: PaymentReceiptUploadService,
    private readonly eventEmitter: EventEmitter2,
    private readonly reportedPayments: ReportedPaymentsService,
  ) {}

  // ------------------------------------------------------------- settings
  /**
   * Reads `restaurant.qr_scan_behavior`, `restaurant.qr_auto_fire` and
   * `restaurant.enable_table_checkout` from `store_settings.settings`
   * for the current store. Follows the same direct-read pattern as
   * `CheckoutService.getCheckoutSettings` (checkout.service.ts:250) —
   * avoids the heavy `getSettings()` path (which signs S3 URLs etc.) for
   * a lightweight settings-block read.
   */
  private async getQrSettings(): Promise<{
    behavior: QrScanBehavior;
    auto_fire: boolean;
    enable_table_checkout: boolean;
    allow_anonymous_sales: boolean;
    anonymous_sales_as_default: boolean;
  }> {
    const store_id = RequestContextService.getStoreId();
    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }

    const row = await this.prisma.store_settings.findUnique({
      where: { store_id },
      select: { settings: true },
    });
    const restaurant = (row?.settings as any)?.restaurant ?? {};
    // `pos.*` gates the welcome wizard's anonymous option (Step 3/4). Read
    // from the SAME settings row so resolve + identify stay single-read.
    const pos = (row?.settings as any)?.pos ?? {};

    return {
      behavior: (restaurant.qr_scan_behavior as QrScanBehavior) ?? 'menu_only',
      // En cocina física solo con «Enviar a cocina al pedir» (QUI-1484).
      auto_fire: qrAutoFires(restaurant),
      enable_table_checkout: !!restaurant.enable_table_checkout,
      allow_anonymous_sales: pos.allow_anonymous_sales === true,
      anonymous_sales_as_default: pos.anonymous_sales_as_default === true,
    };
  }

  // ---------------------------------------------------------- resolve token
  /**
   * Step 6 — Resolve a table by its `public_token` and execute the
   * configured QR scan behavior.
   *
   * The token is scoped to the current store (StorePrismaService
   * auto-scope), so a token from store A can never resolve a table
   * from store B.
   *
   * @param knownSessionId HIGH-6 — OPCIONAL. Sesión que el cliente creía
   *   tener persistida para este token. Su ausencia preserva exactamente el
   *   comportamiento anterior; cuando llega, habilita el marcador
   *   `session_moved` (ver `ResolveByTokenResult`).
   * @param resume El comensal recargó la página de una visita en curso: solo se
   *   lee el estado, sin abrir cuenta, marcar la mesa ni avisar al mesero.
   */
  async resolveByToken(
    token: string,
    knownSessionId?: number,
    resume = false,
  ): Promise<ResolveByTokenResult> {
    if (!token || typeof token !== 'string') {
      throw new VendixHttpException(
        ErrorCodes.TABLE_NOT_FOUND,
        'Token de mesa requerido',
      );
    }

    // store_id is echoed back so the diner's EventSource (which cannot send
    // an `x-store-id` header) can pass it as `?store_id=` on the /stream URL —
    // `DomainResolverMiddleware` reads `req.query.store_id`.
    const store_id = RequestContextService.getStoreId();
    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.TABLE_NOT_FOUND);
    }

    const table = await this.prisma.tables.findFirst({
      where: { public_token: token },
      select: { id: true, name: true, status: true },
    });
    if (!table) {
      throw new VendixHttpException(ErrorCodes.TABLE_NOT_FOUND);
    }

    const {
      behavior,
      auto_fire,
      enable_table_checkout,
      allow_anonymous_sales,
      anonymous_sales_as_default,
    } = await this.getQrSettings();

    let session_id: number | undefined;

    // La cuenta que el comensal ya tenía sigue abierta en esta mesa: reescanear
    // lo devuelve a ella, sin efectos nuevos.
    let activeSession =
      resume || knownSessionId != null
        ? await this.tablesService.getActiveSession(table.id)
        : null;
    const same_session =
      knownSessionId != null && activeSession?.id === knownSessionId;
    if (same_session) session_id = knownSessionId;

    // HIGH-6 — defensa en frío contra el cambio de mesa. El comensal puede
    // llegar sin SSE (recarga dura, pestaña reabierta) trayendo en su
    // `localStorage` una sesión que ya no vive aquí. Sólo se marca
    // `session_moved` cuando esa sesión sigue ABIERTA en OTRA mesa: si se
    // cerró, el carril correcto es `session_closed`, no éste.
    // Va antes de los efectos: reabrir el link de la mesa anterior no debe abrir
    // allí otra cuenta, ocuparla ni llamar al mesero.
    let session_moved = false;
    if (
      knownSessionId != null &&
      knownSessionId !== (activeSession?.id ?? null)
    ) {
      const previousSession = await this.prisma.table_sessions.findFirst({
        where: { id: knownSessionId, closed_at: null },
        select: { table_id: true },
      });
      session_moved =
        !!previousSession && previousSession.table_id !== table.id;
    }
    const is_new_scan = !resume && !same_session && !session_moved;

    switch (is_new_scan ? behavior : null) {
      case 'menu_only':
        // No-op — the diner sees the digital menu only.
        break;

      case 'mark_occupied':
        // Idempotent: if the table is already 'occupied', the update
        // is a no-op (TablesService.update allows 'occupied' even with
        // an open session — see the state-transition guard).
        if (table.status !== 'occupied') {
          await this.tablesService.update(table.id, { status: 'occupied' });
        }
        break;

      case 'open_tab':
        // Open an anonymous table session (draft order + table_session).
        // Idempotent — re-scanning the QR returns the existing session.
        const session = await this.tableSessionsService.openTableSessionPublic(
          table.id,
        );
        session_id = session.id;
        break;

      case 'require_staff':
        // Do NOT open a session. Notify store staff via SSE so a mesero
        // can approach the table and confirm (POST /:token/confirm).
        // The QR `token` is forwarded so the bell payload includes
        // `public_token` (Step 4b, QR-mesa require_staff — POS approval
        // modal in Step 10 calls /confirm directly from the notif row).
        this.notifyStaffTableScan(table.id, table.name, token);
        break;

      default:
        // Reload / same account, or unknown behavior (menu_only, safest).
        break;
    }

    const session_closed =
      resume &&
      !same_session &&
      !session_moved &&
      (knownSessionId != null || behavior === 'open_tab');

    // Step 4 — resolve the identity attached to the table's active session
    // (if any) so the welcome wizard can pre-fill / skip the identity step.
    // Works for every mode: `open_tab` just opened one; the others may still
    // have a POS-opened session. Derived SERVER-SIDE from `orders.customer_id`.
    let customer: { id: number; name: string } | null = null;
    if (is_new_scan) {
      activeSession = await this.tablesService.getActiveSession(table.id);
    }
    // Visita terminada: quien ocupa la mesa ahora es otro grupo.
    if (activeSession && !session_closed && !session_moved) {
      customer =
        (await this.resolveOrderCustomer(activeSession.order_id)) ??
        // Sin cliente en la orden, pero alguien ya activó su tarjeta en esta mesa.
        (await this.unconfirmedCard(activeSession.order_id));
    }

    // F1 (roku-shop-checkout-tarifa-detalle-orden) — `resolve` es
    // `@OptionalAuth`: un anónimo que escanea el QR veía el nombre completo
    // del titular de la cuenta. El `customer` completo es solo para el
    // titular autenticado (`req.user.id === customer.id`); cualquier otro
    // visor (anónimo o tercero autenticado) recibe solo el primer nombre.
    // El `id` se conserva para no romper el skip del welcome-wizard, que
    // llavea por presencia de `customer`.
    if (customer) {
      const viewerId = RequestContextService.getUserId();
      if (viewerId !== customer.id) {
        const typed = await this.unconfirmedCard(activeSession!.order_id, customer.id);
        customer = { id: customer.id, name: this.firstNameOf((typed ?? customer).name) };
      }
    }

    return {
      store_id,
      table: { id: table.id, name: table.name },
      behavior,
      auto_fire,
      enable_table_checkout,
      allow_anonymous: allow_anonymous_sales,
      anonymous_default: anonymous_sales_as_default,
      customer,
      ...(session_id !== undefined && { session_id }),
      ...(session_moved && { session_moved: true }),
      ...(session_closed && { session_closed: true }),
    };
  }

  // ------------------------------------------------------------- identify
  /**
   * Step 3 — Welcome-wizard identity. A single `@OptionalAuth` endpoint that
   * centralizes the three diner identity modes:
   *
   *   - `anonymous`     → no identity is created. Only allowed when the store
   *                       enables `pos.allow_anonymous_sales`; otherwise the
   *                       SAME `TABLE_SESSION_CUSTOMER_REQUIRED` error that
   *                       `TableSessionsService.openSession` throws for a
   *                       disallowed anonymous open is reused (no new code).
   *   - `guest`         → resolves/creates a "cliente presentado" via
   *                       `CustomersService.resolveTableGuestCustomer`.
   *   - `authenticated` → attaches the logged-in customer (`req.user`).
   *
   * Session assignment happens ONLY when a tab is already open
   * (`open_tab` auto-opened it in `resolveByToken`, or a POS-opened session
   * exists). In `mark_occupied` / `require_staff` there is no session yet, so
   * the resolved identity is returned to the client to persist and re-attach
   * later (e.g. on `call-waiter`).
   */
  async identify(
    token: string,
    dto: IdentifyTableDto,
    userId?: number,
  ): Promise<IdentifyTableResult> {
    const store_id = RequestContextService.getStoreId();
    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    if (!token || typeof token !== 'string') {
      throw new VendixHttpException(
        ErrorCodes.TABLE_NOT_FOUND,
        'Token de mesa requerido',
      );
    }

    const table = await this.prisma.tables.findFirst({
      where: { public_token: token },
      select: { id: true, name: true },
    });
    if (!table) {
      throw new VendixHttpException(ErrorCodes.TABLE_NOT_FOUND);
    }

    // May be null in the pre-session window (menu_only / mark_occupied /
    // require_staff before the mesero confirms). Assignment is a no-op then.
    const session = await this.tablesService.getActiveSession(table.id);

    switch (dto.mode) {
      case 'anonymous': {
        // Gate ONLY the explicit anonymous choice — reuse the exact
        // ErrorCode `openSession` throws for a disallowed anonymous open.
        const { allow_anonymous_sales } = await this.getQrSettings();
        if (allow_anonymous_sales !== true) {
          throw new VendixHttpException(
            ErrorCodes.TABLE_SESSION_CUSTOMER_REQUIRED,
          );
        }
        // No mutation — an already-open session simply stays anonymous.
        return { ok: true, customer: null, session_id: session?.id ?? null };
      }

      case 'guest': {
        if (!dto.guest?.first_name) {
          throw new VendixHttpException(
            ErrorCodes.SYS_VALIDATION_001,
            'El nombre del comensal es requerido para identificarse',
          );
        }
        const c = await this.customersService.resolveTableGuestCustomer(
          store_id,
          dto.guest,
        );
        if (session) {
          await this.tableSessionsService.assignCustomer(
            session.id,
            c.customer_id,
          );
        }
        return {
          ok: true,
          customer: { id: c.customer_id, name: c.name },
          session_id: session?.id ?? null,
        };
      }

      case 'authenticated': {
        if (!userId) {
          throw new VendixHttpException(ErrorCodes.AUTH_CONTEXT_001);
        }
        const name = await this.resolveCustomerName(userId);
        if (session) {
          await this.tableSessionsService.assignCustomer(session.id, userId);
        }
        return {
          ok: true,
          customer: { id: userId, name },
          session_id: session?.id ?? null,
        };
      }

      default:
        // Unreachable — `mode` is enum-validated by the DTO.
        throw new VendixHttpException(
          ErrorCodes.SYS_VALIDATION_001,
          'Modo de identificación inválido',
        );
    }
  }

  // --------------------------------------------------- customer resolution
  /**
   * F1 — primer nombre para visores no titulares. Vacío ⇒ vacío (sin crash
   * ni `undefined` en el payload).
   */
  private firstNameOf(name: string): string {
    return (name ?? '').trim().split(/\s+/)[0] ?? '';
  }

  /**
   * Resolve a diner's display name from `users` (scope-safe: the `users`
   * getter is unscoped, so a findFirst by id carries no AND-wrap caveat).
   * Returns an empty string when the user row is missing.
   */
  private async resolveCustomerName(userId: number): Promise<string> {
    const user = await this.prisma.users.findFirst({
      where: { id: userId },
      select: { first_name: true, last_name: true },
    });
    if (!user) return '';
    return [user.first_name, user.last_name]
      .filter(Boolean)
      .join(' ')
      .trim();
  }

  /**
   * Resolve the identity attached to an order (via `orders.customer_id`),
   * returning `{ id, name }` or `null` for an anonymous order. `orders` is
   * store-scoped (StorePrismaService), and the `order_id` always originates
   * from a store-scoped table + active-session lookup — so this stays
   * tenant-safe.
   */
  private async resolveOrderCustomer(
    orderId: number,
  ): Promise<{ id: number; name: string } | null> {
    const order = await this.prisma.orders.findFirst({
      where: { id: orderId },
      select: { customer_id: true },
    });
    if (!order?.customer_id) return null;
    return {
      id: order.customer_id,
      name: await this.resolveCustomerName(order.customer_id),
    };
  }

  /**
   * QUI-1492 §13.2 — alguien activó la tarjeta de fidelidad en esta mesa con el
   * celular de un cliente, y nadie ha confirmado que sea él. En la mesa se ve el
   * nombre que esa persona escribió (o «Cliente» si eliminó la tarjeta), nunca el
   * guardado. La orden puede seguir sin cliente: se ve igual que con un celular nuevo,
   * para no decir si ya era de alguien. Con `customer_id`, solo su tarjeta cuenta.
   */
  private async unconfirmedCard(
    order_id: number,
    customer_id?: number,
  ): Promise<{ id: number; name: string } | null> {
    const order = await this.prisma.orders.findFirst({
      where: { id: order_id },
      select: {
        loyalty_card_orders: {
          where: {
            card: {
              confirmed_at: null,
              ...(customer_id !== undefined && { account: { customer_id } }),
            },
          },
          orderBy: { card_id: 'desc' },
          select: {
            card: { select: { holder_name: true, account: { select: { customer_id: true } } } },
          },
          take: 1,
        },
      },
    });
    const card = order?.loyalty_card_orders?.[0]?.card;
    return card
      ? { id: card.account.customer_id, name: card.holder_name ?? 'Cliente' }
      : null;
  }

  // --------------------------------------------------------- add order items
  /**
   * Step 8 — Append items to the draft order backing the table's active
   * session (auto-pedido a la cuenta).
   *
   * Gates:
   *   - Only `open_tab` and `require_staff` (after confirmation) modes
   *     allow self-ordering. `menu_only` and `mark_occupied` reject with
   *     409.
   *   - Items are validated as sellable + menu-availability-window
   *     compliant.
   *   - If `qr_auto_fire` is true and the store is a restaurant, the
   *     `prepared` items are fired to the kitchen immediately (same
   *     pattern as POS payment / split auto-fire).
   */
  async addOrderItems(
    token: string,
    dto: AddItemsToTableSessionDto,
  ): Promise<AddOrderItemsResult> {
    const store_id = RequestContextService.getStoreId();
    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }

    // 1. Resolve table by token.
    const table = await this.prisma.tables.findFirst({
      where: { public_token: token },
      select: { id: true, name: true },
    });
    if (!table) {
      throw new VendixHttpException(ErrorCodes.TABLE_NOT_FOUND);
    }

    // 2. Gate by scan behavior — only open_tab / require_staff allow
    //    self-ordering.
    const { behavior, auto_fire } = await this.getQrSettings();
    if (behavior === 'menu_only' || behavior === 'mark_occupied') {
      throw new ConflictException(
        'Este modo de QR no permite pedidos directos a la cuenta. Solicita assistance al mesero.',
      );
    }

    // 3. Resolve the active session for the table.
    const activeSession = await this.tablesService.getActiveSession(
      table.id,
    );
    if (!activeSession) {
      throw new VendixHttpException(
        ErrorCodes.TABLE_SESSION_NOT_FOUND,
        'No hay una cuenta abierta para esta mesa',
      );
    }

    // 4. Validate items are sellable (delegated to TableSessionsService.addItems
    //    which checks is_sellable) + menu availability windows.
    const productIds = Array.from(
      new Set(
        dto.items
          .map((i) => i.product_id)
          .filter((id): id is number => typeof id === 'number'),
      ),
    );
    if (productIds.length > 0) {
      const blocked = await this.menuAvailabilityChecker.getBlockedProductIds(
        store_id,
        productIds,
      );
      if (blocked.size > 0) {
        throw new VendixHttpException(
          ErrorCodes.TABLE_SESSION_ADD_ITEMS_INVALID,
          `Algunos productos no están disponibles en este momento (fuera de ventana de carta)`,
        );
      }
    }

    // 5. Append items to the draft order.
    const updated = await this.tableSessionsService.addItems(
      activeSession.id,
      dto,
      // El comensal compra desde la tienda en línea: respeta «Permitir
      // adiciones en la tienda en línea».
      { channel: 'ecommerce' },
    );

    const orderId = updated.order?.id ?? activeSession.order_id;
    const added = dto.items.length;

    // 5b. Post-commit SSE push — `item_added` for diner-side and staff-side
    //     listeners (ecommerce stream + /store/table-sessions/stream).
    //     The $transaction inside `addItems` has already committed by the
    //     time we get here, so the projected counts are stable.
    //     `store_id` is passed explicitly because the push executes
    //     synchronously and ALS is not relied on at this depth.
    const itemCount = updated.order?.order_items?.length ?? 0;
    const subtotal = Number(updated.order?.subtotal_amount ?? 0);
    this.sseService.push(store_id, {
      id: Date.now(),
      type: 'item_added',
      title: 'Items agregados a la cuenta',
      body: `Mesa ${table.name} — ${added} ítem(s) nuevo(s)`,
      data: {
        table_session_id: activeSession.id,
        item_count: itemCount,
        subtotal,
      },
      created_at: new Date().toISOString(),
    });

    // 6. Auto-fire to kitchen if configured.
    let fired = false;
    if (auto_fire) {
      fired = await this.tryAutoFire(store_id, orderId);
    }

    return {
      session_id: activeSession.id,
      order_id: orderId,
      added,
      fired,
    };
  }

  // ------------------------------------------------------ confirm by staff
  /**
   * Step 8 — Mesero confirms a `require_staff` QR scan. Opens a table
   * session with `opened_by = userId` (the authenticated mesero).
   * `openTableSessionPublic` accepts an optional `openedByUserId` so the
   * opener is set atomically inside the create-session `$transaction`.
   */
  async confirmStaff(token: string, userId: number): Promise<ConfirmStaffResult> {
    const store_id = RequestContextService.getStoreId();
    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }

    const table = await this.prisma.tables.findFirst({
      where: { public_token: token },
      select: { id: true, name: true },
    });
    if (!table) {
      throw new VendixHttpException(ErrorCodes.TABLE_NOT_FOUND);
    }

    // Open the session atomically with opened_by = mesero (require_staff
    // confirmation). openTableSessionPublic accepts an optional userId so
    // the session is created with the correct opener inside the same
    // $transaction — no post-open update needed.
    const session = await this.tableSessionsService.openTableSessionPublic(
      table.id,
      userId,
    );

    this.logger.log(
      `Staff confirmed QR table: session=${session.id} table=${table.id} opened_by=${userId}`,
    );

    return {
      session_id: session.id,
      order_id: session.order_id,
      opened_by: userId,
    };
  }

  // --------------------------------------------------- token → session
  /**
   * Resolve the current store + table + active session from a
   * `public_token`. THROWS `TABLE_SESSION_NOT_FOUND` when the table has
   * no open check — used by the diner write endpoints (set guests, call
   * waiter, request bill/split) which all require an open session.
   *
   * The table lookup is store-scoped (StorePrismaService), so a token
   * from store A can never resolve a table from store B.
   */
  private async resolveActiveSessionByToken(token: string): Promise<{
    store_id: number;
    table: { id: number; name: string; capacity: number | null };
    session: { id: number; order_id: number };
  }> {
    const store_id = RequestContextService.getStoreId();
    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    if (!token || typeof token !== 'string') {
      throw new VendixHttpException(
        ErrorCodes.TABLE_NOT_FOUND,
        'Token de mesa requerido',
      );
    }

    const table = await this.prisma.tables.findFirst({
      where: { public_token: token },
      select: { id: true, name: true, capacity: true },
    });
    if (!table) {
      throw new VendixHttpException(ErrorCodes.TABLE_NOT_FOUND);
    }

    const session = await this.tablesService.getActiveSession(table.id);
    if (!session) {
      throw new VendixHttpException(
        ErrorCodes.TABLE_SESSION_NOT_FOUND,
        'No hay una cuenta abierta para esta mesa',
      );
    }

    return {
      store_id,
      table,
      session: { id: session.id, order_id: session.order_id },
    };
  }

  /**
   * Non-throwing variant used by the diner SSE stream (GAP-3). Always
   * returns a binding (never `null`) as long as the token resolves to a
   * table — even when no session is open yet. The returned `table_id`
   * lets the stream filter accept `session_opened` events for the comensal's
   * table before a tab exists; `session_id` / `order_id` are `null` in that
   * pre-session window and the comensal reconnects after seeing
   * `session_opened` to receive the post-session deltas.
   *
   * Returns `null` only when there is no store context or the token does
   * not resolve — those cases are hard connection denials.
   *
   * The returned ids are derived SERVER-SIDE from the token and used as
   * the default-deny filter key for live events.
   */
  async resolveDinerBinding(
    token: string,
  ): Promise<DinerStreamBinding | null> {
    const store_id = RequestContextService.getStoreId();
    if (!store_id || !token || typeof token !== 'string') {
      return null;
    }
    const table = await this.prisma.tables.findFirst({
      where: { public_token: token },
      select: { id: true },
    });
    if (!table) {
      return null;
    }
    const session = await this.tablesService.getActiveSession(table.id);
    if (!session) {
      // Pre-session binding — table_id is enough for `session_opened`
      // matching (comensal in menu_only/mark_occupied/require_staff
      // already attached to the stream).
      return { table_id: table.id, session_id: null, order_id: null };
    }
    return {
      table_id: table.id,
      session_id: session.id,
      order_id: session.order_id,
    };
  }

  // ------------------------------------------------------------- guests
  /**
   * GAP-10 — the diner declares the party size for the table's active
   * session. Validates against `tables.capacity` (when set) BEFORE
   * delegating the persistence to `TableSessionsService.setGuestCount`.
   */
  async setGuests(
    token: string,
    guestCount: number,
  ): Promise<SetGuestsResult> {
    const { store_id, table, session } =
      await this.resolveActiveSessionByToken(token);

    if (table.capacity != null && guestCount > table.capacity) {
      throw new VendixHttpException(
        ErrorCodes.TABLE_GUEST_COUNT_EXCEEDS_CAPACITY,
        `La mesa "${table.name}" admite máximo ${table.capacity} comensales`,
      );
    }

    await this.tableSessionsService.setGuestCount(session.id, guestCount);

    // Post-commit SSE push — `guest_count_changed` for diner-side and
    // staff-side listeners. The `table_sessions.updateMany` inside
    // `setGuestCount` has already committed by the time we get here.
    // `store_id` is captured from the initial resolution (no ALS reliance
    // at this depth) and passed explicitly to `push()`.
    this.sseService.push(store_id, {
      id: Date.now(),
      type: 'guest_count_changed',
      title: 'Comensales actualizados',
      body: `Mesa ${table.name} — ${guestCount} comensal(es)`,
      data: {
        table_session_id: session.id,
        guest_count: guestCount,
      },
      created_at: new Date().toISOString(),
    });

    return { session_id: session.id, guest_count: guestCount };
  }

  // --------------------------------------------------------------- bill
  /**
   * GAP-5 (read) — the live check the diner sees. Projects the draft
   * order backing the table's active session to a diner-safe shape
   * (name + quantity + unit_price + total per line; no COGS, no cost
   * snapshot, no recipe). 404 `TABLE_SESSION_NOT_FOUND` when the table
   * has no open check.
   */
  async getBill(token: string): Promise<BillView> {
    const { table, session } = await this.resolveActiveSessionByToken(token);

    // Reuse the store-scoped session view for the projected items/totals.
    // Its line photos are not used here: the diner lines below sign their own.
    const view = await this.tableSessionsService.findOne(session.id, {
      signImages: false,
    });
    const order = view.order;

    // `findOne` intentionally omits currency; read it cheaply from the
    // scoped order row so the storefront can format money correctly, and
    // pull the denormalized balance columns while we're here.
    const orderRow = await this.prisma.orders.findFirst({
      where: { id: session.order_id },
      select: {
        currency: true,
        // `remaining_balance` is not read: it is refreshed only when a payment
        // is applied and stays 0 on an unpaid draft tab while items accumulate.
        // The live balance is `grand_total` − settled payments.
        ...DINER_PAID_SELECT,
        // C.7 (CP-pos-exclusive-tax-double-charge, ADR-12) — insumos de
        // `resolvePrintsVatBreakdownForPrint`, misma forma que los providers
        // del gateway de impresión. La cuenta QR-mesa es `@OptionalAuth`: no
        // hay usuario del que leer el estado fiscal, así que viaja resuelto
        // en el payload.
        stores: {
          select: {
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
    const printsVatBreakdown = resolvePrintsVatBreakdownForPrint(
      orderRow?.stores?.organizations,
      orderRow?.stores,
    );

    // Diner-safe line projection: instead of trimming `findOne` (the staff
    // session view), read the order's lines directly with only what the diner
    // may see, photo included.
    // `this.prisma` (StorePrismaService) scopes `order_items` relationally via
    // `orders.store_id`, and the `order_id` was already resolved from a
    // store-scoped table + active-session lookup — so this stays tenant-safe.
    // No cost/COGS/recipe fields are selected (diner-safe).
    const lines = await this.prisma.order_items.findMany({
      where: { order_id: session.order_id },
      select: {
        product_name: true,
        quantity: true,
        unit_price: true,
        total_price: true,
        // C.8 — sólo para derivar `unit_price_gross`/`line_total_gross`
        // (ADR-06 fallback en lectura). No cambia el resto del select.
        final_unit_price: true,
        tax_amount_item: true,
        price_unit_quantity: true,
        variant_image_url: true,
        notes: true,
        order_item_options: {
          orderBy: { id: 'asc' },
          select: { option_name: true, note: true },
        },
        cancelled_at: true,
        products: {
          select: {
            product_images: {
              select: { image_url: true },
              orderBy: { sort_order: 'asc' },
              take: 1,
            },
          },
        },
      },
      orderBy: { id: 'asc' },
    });

    // BUG B — sign each line's `image_url` with the 24h presigner so the
    // storefront "Mi cuenta" panel renders thumbnails without 403s. Mirrors
    // cart/account/catalog (vendix-s3-storage contract: keys in DB, signed
    // on read). `signUrl` is itself defensive — it returns the value
    // untouched when it's already an absolute HTTP(S) URL, so we don't
    // double-sign anything that somehow already came in pre-signed.
    const items: BillItemView[] = await Promise.all(
      lines.map(async (it): Promise<BillItemView> => {
        const rawImageUrl =
          it.variant_image_url ??
          it.products?.product_images?.[0]?.image_url ??
          null;
        const signedImageUrl = rawImageUrl
          ? ((await this.s3Service.signUrl(rawImageUrl)) ?? null)
          : null;
        // C.8 (ADR-06): `final_unit_price` si está poblado; si no, delega al
        // util canónico `resolveOrderLinePrintedGross` (`tax_amount_item` es
        // impuesto POR UNIDAD de precio, ADR-10). `getBill` nunca escribe
        // `final_unit_price` (F-005), así que el util es el camino normal.
        const netUnit = Number(it.unit_price);
        const netTotal = Number(it.total_price);
        let grossUnit: number;
        let lineTotalGross: number;
        if (it.final_unit_price != null) {
          grossUnit = Number(it.final_unit_price);
          const multiplier =
            netUnit !== 0 ? netTotal / netUnit : Number(it.quantity ?? 0);
          lineTotalGross = Math.round(grossUnit * multiplier * 100) / 100;
        } else {
          const printed = resolveOrderLinePrintedGross(it);
          grossUnit = printed.gross_unit_price;
          lineTotalGross = printed.gross_total_price;
        }
        return {
          name: it.product_name,
          quantity: it.quantity,
          unit_price: netUnit,
          total: netTotal,
          unit_price_gross: Math.round(grossUnit * 100) / 100,
          line_total_gross: lineTotalGross,
          // C.7 — misma derivación en lectura que `line_total_gross`/ADR-06:
          // el impuesto de la línea es la diferencia entre el bruto ya
          // calculado arriba y la base (`total`). Nunca negativo por
          // redondeo (tasa 0% ⇒ grossUnit === netUnit ⇒ 0).
          tax_amount: Math.max(Math.round((lineTotalGross - netTotal) * 100) / 100, 0),
          cancelled_at: it.cancelled_at ?? null,
          image_url: signedImageUrl,
          thumbnail_url: await this.s3Service.signThumbnailUrl(rawImageUrl),
          addons: orderItemAddonLabels(it.order_item_options),
          // QUI-1152: the diner sees only the text a person wrote, never the
          // schedule marker (`[BOOKING:{...}]`).
          notes: stripBookingMarker(it.notes) ?? null,
        };
      }),
    );

    const grandTotal = Number(orderRow?.grand_total ?? order?.grand_total ?? 0);
    const totalPaid = dinerPaidAmount(orderRow);
    const balanceDue = dinerBalanceDue(
      orderRow && (await withCreditReceivable(this.prisma, orderRow)),
      grandTotal,
    );

    // Propina sugerida (informativa). Base = productos brutos del bill.
    const suggestedTip = suggestedTipFor(
      {
        tip_amount: orderRow?.tip_amount,
        subtotal_amount: order?.subtotal_amount,
        tax_amount: (order as any)?.tax_amount,
        stores: orderRow?.stores,
      },
      balanceDue > 0 ? balanceDue : grandTotal,
    );

    return {
      table: { id: table.id, name: table.name },
      session_id: session.id,
      order_id: session.order_id,
      items,
      subtotal: Number(order?.subtotal_amount ?? 0),
      tax_amount: Number((order as any)?.tax_amount ?? 0),
      grand_total: Number(order?.grand_total ?? 0),
      total_paid: totalPaid,
      balance_due: balanceDue,
      payable_amount: dinerPayable(orderRow?.payments ?? [], balanceDue).payable,
      pending_payments: await this.listDinerPendingPayments(session.order_id, balanceDue),
      suggested_tip: suggestedTip,
      currency: orderRow?.currency ?? 'COP',
      prints_vat_breakdown: printsVatBreakdown,
    };
  }

  // ------------------------------------------------------- call waiter
  /**
   * GAP-5 (write) — the diner requests attention. Persists + dispatches a
   * `table_call_waiter` notification (bell + SSE + web push) to the
   * waiters assigned to this table (Step 3, QR-mesa); falls back to a
   * store-wide broadcast when the table has no assigned waiters. No
   * table/order mutation.
   *
   * IMPORTANT — call-waiter is a PRE-session escalation. In `mark_occupied`
   * (and `require_staff`) the diner occupies/scans the table and summons a
   * mesero BEFORE any tab exists (precisely to have staff open it). It must
   * therefore NOT require an active session — doing so threw
   * TABLE_SESSION_NOT_FOUND and blocked the diner from calling the waiter on
   * a table they just occupied. We resolve the table by token directly and
   * only enrich the payload with session ids when a tab already exists
   * (`open_tab`). Unlike `requestBill`/`requestSplit`, which genuinely need an
   * open tab, calling a waiter is valid at any point once the table resolves.
   */
  async callWaiter(
    token: string,
    note?: string,
    customer?: { id?: number; name?: string },
  ): Promise<{ ok: true }> {
    const store_id = RequestContextService.getStoreId();
    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    if (!token || typeof token !== 'string') {
      throw new VendixHttpException(
        ErrorCodes.TABLE_NOT_FOUND,
        'Token de mesa requerido',
      );
    }

    const table = await this.prisma.tables.findFirst({
      where: { public_token: token },
      select: { id: true, name: true },
    });
    if (!table) {
      throw new VendixHttpException(ErrorCodes.TABLE_NOT_FOUND);
    }

    // May be null in the pre-session window (mark_occupied / require_staff).
    const session = await this.tablesService.getActiveSession(table.id);

    // Step 3 — identity for the staff notification. Prefer the identity
    // already attached to the active session (canonical); fall back to the
    // client hint for pre-session modes where no tab exists yet. When
    // neither is present the fields stay null (behaviour unchanged).
    let customerId: number | null = customer?.id ?? null;
    let customerName: string | null = customer?.name ?? null;
    if (session) {
      const sessionCustomer = await this.resolveOrderCustomer(
        session.order_id,
      );
      if (sessionCustomer) {
        customerId = sessionCustomer.id;
        customerName = sessionCustomer.name;
      }
    }

    // Entrega GENERAL (decisión del dueño): el llamado llega a TODO el
    // staff, no solo al mesero asignado. Se usa `createAndBroadcast` en vez
    // de `dispatchStaffNotification` a propósito: el envío dirigido
    // (`sendToUser`) solo escribe en el subject por-usuario y jamás llega al
    // subject por-tienda que alimentan el stream staff del plano y la campana
    // general — por eso la mesa nunca destellaba cuando tenía meseros
    // asignados. El broadcast alimenta campana + toast + destello para todos.
    await this.notificationsService.createAndBroadcast(
      store_id,
      'table_call_waiter',
      'Llamado de mesero',
      `Mesa ${table.name} solicita atención`,
      {
        table_id: table.id,
        table_name: table.name,
        table_session_id: session?.id ?? null,
        order_id: session?.order_id ?? null,
        note: note ?? null,
        customer_id: customerId,
        customer_name: customerName,
        public_token: token,
      },
    );

    this.logger.log(
      `QR call-waiter: table=${table.id} session=${session?.id ?? 'none'}`,
    );
    return { ok: true };
  }

  // ------------------------------------------------------- request bill
  /**
   * GAP-5 (write) — the diner requests the bill. Persists + dispatches a
   * `table_request_bill` staff notification (per waiter with broadcast
   * fallback — Step 3) AND pushes a lightweight `bill.requested` event
   * onto the per-store SSE subject so the diner's own stream (GAP-3)
   * reflects the request immediately. No mutation.
   */
  async requestBill(
    token: string,
    dto: RequestBillDto,
  ): Promise<{ ok: true }> {
    const { store_id, table, session } =
      await this.resolveActiveSessionByToken(token);

    const title = 'Solicitud de cuenta';
    const body = `Mesa ${table.name} solicita la cuenta`;

    await this.dispatchStaffNotification(
      store_id,
      table.id,
      'table_request_bill',
      title,
      body,
      {
        table_id: table.id,
        table_name: table.name,
        table_session_id: session.id,
        order_id: session.order_id,
        note: dto.note ?? null,
        payment_preference: dto.payment_preference ?? null,
      },
    );

    // Echo into the diner stream. The diner SSE filter (GAP-3) accepts
    // `bill.requested` events matched by `data.table_session_id`, so the
    // storefront banner flips to "cuenta solicitada" without a refetch.
    this.sseService.push(store_id, {
      id: Date.now(),
      type: 'bill.requested',
      title,
      body,
      data: {
        table_session_id: session.id,
        order_id: session.order_id,
      },
      created_at: new Date().toISOString(),
    });

    this.logger.log(
      `QR request-bill: table=${table.id} session=${session.id}`,
    );
    return { ok: true };
  }

  // ------------------------------------------------------ request split
  /**
   * GAP-8 (conservative) — the diner asks to split the bill. This does
   * NOT mutate anything and does NOT call `SplitOrderService`. It only
   * persists + dispatches a `table_request_split` staff notification
   * (per waiter with broadcast fallback — Step 3) so a mesero can
   * execute the real split from the staff panel.
   */
  async requestSplit(
    token: string,
    dto: RequestSplitDto,
  ): Promise<{ ok: true }> {
    const { store_id, table, session } =
      await this.resolveActiveSessionByToken(token);

    await this.dispatchStaffNotification(
      store_id,
      table.id,
      'table_request_split',
      'Solicitud de división de cuenta',
      `Mesa ${table.name} pide dividir en ${dto.n_splits}`,
      {
        table_id: table.id,
        table_name: table.name,
        table_session_id: session.id,
        order_id: session.order_id,
        n_splits: dto.n_splits,
        mode: dto.mode,
      },
    );

    this.logger.log(
      `QR request-split: table=${table.id} session=${session.id} n=${dto.n_splits} mode=${dto.mode}`,
    );
    return { ok: true };
  }

  // --------------------------------------------------------- table payment
  /**
   * Diner-side payment entry — registers the diner's intent to pay the
   * active session's bill via the chosen store payment method.
   *
   * Gate:
   *   - `restaurant.enable_table_checkout` MUST be true. When the flag
   *     is off (typical for stores that want a mesero to handle
   *     payment from the POS), the request is rejected with 409 +
   *     `TABLE_INVALID_STATUS` carrying a descriptive message.
   *
   * Method dispatch:
   *   - manual methods → a reported payment (QUI-1519): `payments` row with `state='pending'`
   *     (no cash register movement, no accounting entry, no session
   *     close). The staff notification carries the reference so the
   *     mesero can reconcile manually. Pushes `payment.pending` onto
   *     the per-store SSE subject so the diner's banner flips to
   *     "Pago pendiente" immediately.
   *   - `wompi` → `payments` row with `state='pending'` + the Wompi
   *     widget payload (`public_key`, integrity signature, acceptance
   *     tokens). The storefront renders the Wompi Widget just like the
   *     regular ecommerce checkout; the canonical confirm lands via
   *     the webhook (C4, out of scope), with the `/pay/confirm` route
   *     as a force-poll fallback.
   *
   * The session is **NEVER** closed by this path — closing is reserved
   * for the staff-driven `applyPosPaymentToTableSession` flow (C3).
   */
  async getTablePaymentMethods(token: string): Promise<
    Array<{
      id: number;
      type: string;
      name: string;
      icon?: string;
      requires_reference?: boolean;
      /** Sin comprobante no se puede avisar el pago. */
      requires_receipt?: boolean;
    }>
  > {
    const { store_id } = await this.resolveActiveSessionByToken(token);

    // Reusa StorePaymentMethodsService.getEnabledForStore() — ya aplica
    // el filtro de store_payment_methods.enabled + las políticas de la org.
    // El controller del storefront recibe filas enmascaradas (custom_config
    // no se filtra aquí porque no lo necesita el comensal).
    const methods = await this.storePaymentMethodsService.getEnabledForStore();

    return methods
      // `payTable` cobra en línea con Wompi y recibe avisos de los demás.
      .filter(
        (m: any) =>
          m.state === 'enabled' &&
          (m.system_payment_method?.type === 'wompi' || isReportableMethod(m.system_payment_method)),
      )
      .map((m: any) => ({
        id: m.id,
        type: m.system_payment_method.type,
        name: m.display_name ?? m.system_payment_method.name,
        icon: m.system_payment_method.icon,
        requires_reference:
          m.system_payment_method.type === 'bank_transfer' ||
          m.system_payment_method.type === 'wompi',
        requires_receipt:
          m.system_payment_method.type !== 'wompi' && needsReceipt('diner', m.system_payment_method.type),
      }));
  }

  async payTable(
    token: string,
    dto: PayTableDto,
    userId?: number,
    file?: Express.Multer.File,
  ): Promise<PayTableResult> {
    const { store_id, table, session } =
      await this.resolveActiveSessionByToken(token);

    // Gate — only stores that opted in to diner self-checkout expose
    // this endpoint. `enable_table_checkout` is a per-store switch in
    // `restaurant.*` (see settings-schemas.dto.ts).
    const { enable_table_checkout } = await this.getQrSettings();
    if (!enable_table_checkout) {
      throw new VendixHttpException(
        ErrorCodes.TABLE_INVALID_STATUS,
        'El cobro desde la mesa está deshabilitado. Solicita al mesero que procese el pago.',
      );
    }

    // Resolve the chosen payment method. `findOne` already enforces
    // store-scope via StorePrismaService auto-filter.
    const storeMethod = await this.storePaymentMethodsService.findOne(
      dto.store_payment_method_id,
    );
    if (!storeMethod || storeMethod.state !== 'enabled') {
      throw new VendixHttpException(
        ErrorCodes.PAY_METHOD_DISABLED_001,
        'Método de pago no habilitado para esta tienda',
      );
    }
    const methodType: string =
      storeMethod.system_payment_method?.type ?? 'unknown';

    // Resolve the open order so we can default the amount when the
    // diner passes nothing (full bill pay) or accept a partial override.
    const order = await this.prisma.orders.findFirst({
      where: { id: session.order_id },
      select: {
        currency: true,
        ...DINER_PAID_SELECT,
        subtotal_amount: true,
        tax_amount: true,
        stores: { select: { store_settings: { select: { settings: true } } } },
      },
    });
    if (!order) {
      throw new VendixHttpException(ErrorCodes.TABLE_SESSION_NOT_FOUND);
    }
    // Cuenta dividida: la orden principal es informativa; se cobra por cuenta.
    assertNoActiveFinancialSplit(order);

    // La red repitió el envío: ese aviso ya quedó, no es un pago de más.
    const repeated = findRepeatedReport(order.payments, { ...dto, store_payment_method_id: storeMethod.id });
    if (repeated) return { payment_id: repeated.id, state: 'pending' };

    // Outstanding balance, same as getBill. `remaining_balance` stays 0 on an
    // unpaid draft tab, so only a credit order uses it.
    const currencyCode = order.currency ?? 'COP';
    const balanceDue = dinerBalanceDue(
      await withCreditReceivable(this.prisma, order),
      Number(order.grand_total),
    );

    const { awaited, reported, payable } = dinerPayable(order.payments ?? [], balanceDue);

    // Default to the full outstanding balance when the diner does not pass
    // an explicit amount (full-bill pay). A client-supplied amount is
    // accepted only up to the outstanding balance (guarded below).
    const amount = dto.amount ?? payable;

    // Anti-overpayment guard — reject with 4xx BEFORE creating any `payments`
    // row so the diner can never register more than what is owed. A one-cent
    // tolerance absorbs Decimal/float rounding noise on an exact-balance pay.
    if (balanceDue <= 0) {
      throw new VendixHttpException(
        ErrorCodes.PAY_INVALID_AMOUNT_001,
        'La cuenta de la mesa ya está saldada; no hay saldo pendiente por pagar.',
        { balance_due: balanceDue, currency: currencyCode },
      );
    }
    if (awaited > 0 && (payable <= 0 || amount > payable + 0.001)) {
      const verifying = `Ya estamos verificando en el banco ${this.formatMoney(awaited, currencyCode)} de esta cuenta.`;
      throw new VendixHttpException(
        ErrorCodes.POS_TABLE_AWAITING_TRANSFER_001,
        payable > 0
          ? `${verifying} Solo falta pagar ${this.formatMoney(payable, currencyCode)}.`
          : `${verifying} No tienes que pagar otra vez.`,
        { balance_due: payable, currency: currencyCode },
      );
    }
    if (reported > 0 && (payable <= 0 || amount > payable + 0.001)) {
      const told = `Ya avisaste ${this.formatMoney(reported, currencyCode)} de esta cuenta.`;
      throw new VendixHttpException(
        ErrorCodes.REPORTED_PAYMENT_NOT_ALLOWED_001,
        payable > 0
          ? `${told} Solo falta pagar ${this.formatMoney(payable, currencyCode)}.`
          : `${told} Si algo cambió, corrige el aviso.`,
        { balance_due: payable, currency: currencyCode },
      );
    }
    if (amount <= 0) {
      throw new VendixHttpException(
        ErrorCodes.PAY_INVALID_AMOUNT_001,
        'El monto a pagar debe ser mayor a cero.',
        { amount, balance_due: balanceDue, currency: currencyCode },
      );
    }
    if (amount > balanceDue + 0.001) {
      throw new VendixHttpException(
        ErrorCodes.PAY_INVALID_AMOUNT_001,
        `El monto (${this.formatMoney(amount, currencyCode)}) supera el saldo pendiente de la cuenta (${this.formatMoney(balanceDue, currencyCode)}).`,
        { amount, balance_due: balanceDue, currency: currencyCode },
      );
    }

    // Manual methods (cash / bank_transfer) — insert a `pending`
    // payment row and ask the mesero to reconcile. We deliberately
    // do NOT close the session and do NOT touch cash registers /
    // accounting; the staff will reconcile in their own flow.
    const isCreditOrder = order.payment_form === '2';
    if (!isCreditOrder && isReportableMethod(storeMethod.system_payment_method)) {
      if (file) await this.assertDinerReceiptAttempts(store_id, session.id);
      const suggestedTip = methodType === 'cash' ? null : suggestedTipFor(order, amount);
      const { payment_id } = await this.reportedPayments.report(
        session.order_id,
        {
          store_payment_method_id: storeMethod.id,
          amount,
          payment_reference: dto.payment_reference,
          idempotency_key: dto.idempotency_key,
        },
        file,
        {
          source: 'diner',
          name: null,
          extra: {
            diner_user_id: userId ?? null,
            // QUI-1449 — puede transferir el «Total con propina»: el asistente lo tiene en cuenta.
            ...(suggestedTip ? { suggested_tip: suggestedTip.amount } : {}),
          },
        },
      );
      return { payment_id, state: 'pending' };
    }

    // Venta a crédito: el pago es un abono y lo sigue registrando caja, sin aviso.
    if (methodType === 'cash' || methodType === 'bank_transfer') {
      // QUI-1449 — el comensal ve «Total con propina» y puede transferir ese
      // valor, aunque el pago se registre sin ella. La validación automática lo
      // usa para no tomar ese dinero como el de otro cliente.
      const suggestedTip = methodType === 'bank_transfer' ? suggestedTipFor(order, amount) : null;
      if (file) {
        await this.assertDinerReceiptAttempts(store_id, session.id);
        this.receiptUploads.assertReceiptFile(file, { diner: true });
      }
      const payment = await this.prisma.payments.create({
        data: {
          order_id: session.order_id,
          amount,
          currency: order.currency ?? 'COP',
          state: 'pending',
          store_payment_method_id: storeMethod.id,
          transaction_id: `${methodType}_${Date.now()}_${Math.random()
            .toString(36)
            .substring(2, 11)}`,
          gateway_reference: dto.payment_reference ?? null,
          gateway_response: {
            table_session_id: session.id,
            table_id: table.id,
            method_type: methodType,
            diner_user_id: userId ?? null,
            ...(suggestedTip ? { suggested_tip: suggestedTip.amount } : {}),
          },
        },
      });

      if (file) {
        // El pago ya quedó pedido: si el archivo falla, lo puede enviar después.
        await this.receiptUploads
          .uploadForDiner(session.order_id, payment.id, file)
          .catch((error: Error) => this.logger.warn(`Receipt of diner payment ${payment.id} not saved: ${error?.message}`));
      }

      // Post-commit diner SSE — keeps the banner in sync without
      // forcing a refetch.
      this.sseService.push(store_id, {
        id: Date.now(),
        type: 'payment.pending',
        title: 'Pago pendiente',
        body: `Mesa ${table.name} — ${methodType}`,
        data: {
          table_session_id: session.id,
          payment_id: payment.id,
          amount,
          method: methodType,
          state: 'pending',
        },
        created_at: new Date().toISOString(),
      });

      // Staff notification — bell + SSE + web push so the mesero knows
      // to come reconcile.
      await this.notificationsService.createAndBroadcast(
        store_id,
        'table_payment_pending',
        'Pago pendiente de mesa',
        `Mesa ${table.name} — ${methodType} — ${this.formatMoney(amount)}`,
        {
          table_id: table.id,
          table_name: table.name,
          table_session_id: session.id,
          order_id: session.order_id,
          payment_id: payment.id,
          method_type: methodType,
          amount,
          payment_reference: dto.payment_reference ?? null,
        },
      );

      // Mesa y detalle de la orden abiertos en la tienda recargan sus pagos.
      this.eventEmitter.emit(ORDER_PAYMENTS_CHANGED_EVENT, {
        store_id,
        order_id: session.order_id,
      });

      return { payment_id: payment.id, state: 'pending' };
    }

    // Wompi — prepare the widget payload by mirroring the
    // checkout.prepareWompiPayment contract locally (CheckoutService is
    // not directly available from this module — `EcommerceTablesModule`
    // doesn't import `CheckoutModule`).
    if (methodType === 'wompi') {
      const wompiMethod = await this.prisma.store_payment_methods.findFirst(
        {
          where: {
            id: storeMethod.id,
            state: 'enabled',
            system_payment_method: { type: 'wompi' },
          },
          include: { system_payment_method: true },
        },
      );
      if (!wompiMethod?.custom_config) {
        throw new VendixHttpException(
          ErrorCodes.PAY_METHOD_DISABLED_001,
          'Wompi no está configurado para esta tienda',
        );
      }
      const cfg = this.paymentEncryptionService.decryptConfig(
        wompiMethod.custom_config as Record<string, any>,
        'wompi',
      );
      const wompiConfig = {
        public_key: cfg.public_key,
        private_key: cfg.private_key,
        events_secret: cfg.events_secret || '',
        integrity_secret: cfg.integrity_secret || '',
        environment:
          (cfg.environment as WompiEnvironment) || WompiEnvironment.SANDBOX,
      };
      const client: WompiClient = this.wompiClientFactory.getClient(
        `store-${store_id}`,
        wompiConfig,
      );

      // QUI-1343 — a reference belongs to ONE amount: reuse it only while its
      // Wompi payment is pending for the same amount. If the check grew, a new
      // payment is created, so what is registered is what the widget charges.
      const pendingOnline = await this.prisma.payments.findMany({
        where: {
          order_id: session.order_id,
          state: 'pending',
          financial_account_id: null,
          gateway_reference: { not: null },
          store_payment_method: { system_payment_method: { type: 'wompi' } },
        },
        select: { id: true, amount: true, gateway_reference: true, created_at: true },
        orderBy: { created_at: 'desc' },
      });
      const accounts = wompiAccounts(wompiMethod.custom_config, this.paymentEncryptionService);
      // The new account does not know a reference of the previous one: the diner
      // could pay it in both (QUI-1405).
      const reusable = pendingOnline.find(
        (p) =>
          Math.round(Number(p.amount) * 100) === Math.round(amount * 100) &&
          !startedInPreviousAccount(accounts, p.created_at),
      );
      await this.assertNoOverlappingWompiCharge(
        // The earlier attempt may be in the account the store had before.
        (startedAt) =>
          wompiLookup(this.wompiClientFactory, `store-${store_id}`, accounts, startedAt),
        pendingOnline.filter((p) => p.id !== reusable?.id),
        amount,
        payable,
        currencyCode,
      );
      let reference: string;
      let paymentId: number;
      if (reusable?.gateway_reference) {
        reference = reusable.gateway_reference;
        paymentId = reusable.id;
        // Conectores keeps the keys by the last attempt (QUI-1405).
        await this.prisma.payments.updateMany({
          where: { id: reusable.id, state: 'pending' },
          data: { updated_at: new Date() },
        });
      } else {
        reference = `vendix_${store_id}_${session.order_id}_${Date.now()}`;
        const created = await this.prisma.payments.create({
          data: {
            order_id: session.order_id,
            amount,
            currency: order.currency ?? 'COP',
            state: 'pending',
            store_payment_method_id: wompiMethod.id,
            transaction_id: `wompi_${Date.now()}_${Math.random()
              .toString(36)
              .substring(2, 11)}`,
            gateway_reference: reference,
            gateway_response: {
              table_session_id: session.id,
              table_id: table.id,
              method_type: 'wompi',
              diner_user_id: userId ?? null,
            },
          },
        });
        paymentId = created.id;
      }

      const currency = order.currency ?? 'COP';
      const amountInCents = Math.round(amount * 100);
      const signature = client.generateIntegritySignature(
        reference,
        amountInCents,
        currency,
      );
      const tokens = await client.getAcceptanceTokens();

      return {
        payment_id: paymentId,
        state: 'pending',
        next: 'wompi_widget',
        wompi_data: {
          public_key: cfg.public_key,
          currency,
          amount_in_cents: amountInCents,
          reference,
          signature_integrity: signature,
          redirect_url: '',
          acceptance_token: tokens.acceptance_token,
          accept_personal_auth: tokens.personal_auth_token,
          customer_email: '',
        },
      };
    }

    // Anything else (card via Stripe / PayPal / wallet / …) is not
    // part of the v1 comensal surface — staff-only. Reject with a
    // descriptive 409 so the storefront can surface a friendly error
    // instead of timing out on the Widget.
    throw new VendixHttpException(
      ErrorCodes.PAY_METHOD_DISABLED_001,
      `Método de pago "${methodType}" no soportado en cobro de mesa`,
    );
  }

  /**
   * QUI-1351 — el comensal adjunta la foto del comprobante de un pago de SU mesa
   * mientras siga pendiente. Subirlo no confirma nada: eso lo hace caja. La
   * respuesta no trae enlace al archivo: quien escanee el QR después no lo ve.
   */
  async uploadPaymentReceipt(
    token: string,
    paymentId: number,
    file: Express.Multer.File | undefined,
  ): Promise<{ payment_id: number; has_receipt: true }> {
    const { store_id, session } = await this.resolveActiveSessionByToken(token);
    const { enable_table_checkout } = await this.getQrSettings();
    if (!enable_table_checkout) {
      throw new VendixHttpException(
        ErrorCodes.TABLE_INVALID_STATUS,
        'El cobro desde la mesa está deshabilitado. Muéstrale el comprobante al personal.',
      );
    }
    const payment = await this.prisma.payments.findFirst({
      where: {
        id: paymentId,
        order_id: session.order_id,
        financial_account_id: null,
        store_payment_method: {
          system_payment_method: { type: { in: [...MANUAL_TABLE_METHODS] } },
        },
      },
      select: { id: true, state: true },
    });
    if (!payment) throw new VendixHttpException(ErrorCodes.PAYVAL_PAYMENT_NOT_FOUND);
    if (payment.state !== 'pending') {
      throw new VendixHttpException(ErrorCodes.PAYVAL_RECEIPT_DINER_NOT_PENDING);
    }
    await this.assertDinerReceiptAttempts(store_id, session.id);
    await this.receiptUploads.uploadForDiner(session.order_id, payment.id, file);
    return { payment_id: payment.id, has_receipt: true };
  }

  /** QUI-1519 — el comensal corrige su aviso mientras caja no lo registre. */
  async correctReportedPayment(
    token: string,
    paymentId: number,
    dto: ReportPaymentDto,
    file?: Express.Multer.File,
  ): Promise<{ payment_id: number }> {
    const { store_id, session } = await this.resolveCheckoutSession(token);
    if (file) await this.assertDinerReceiptAttempts(store_id, session.id);
    await this.reportedPayments.correct(session.order_id, paymentId, dto, file, 'diner');
    return { payment_id: paymentId };
  }

  async withdrawReportedPayment(token: string, paymentId: number): Promise<{ payment_id: number }> {
    const { session } = await this.resolveCheckoutSession(token);
    await this.reportedPayments.withdraw(session.order_id, paymentId, 'diner');
    return { payment_id: paymentId };
  }

  private async resolveCheckoutSession(token: string) {
    const resolved = await this.resolveActiveSessionByToken(token);
    if (!(await this.getQrSettings()).enable_table_checkout) {
      throw new VendixHttpException(
        ErrorCodes.TABLE_INVALID_STATUS,
        'El cobro desde la mesa está deshabilitado. Pídele al mesero que procese el pago.',
      );
    }
    return resolved;
  }

  /** Los que ya no caben en lo que falta por pagar no se podrían confirmar: no se esperan. */
  private async listDinerPendingPayments(
    orderId: number,
    balanceDue: number,
  ): Promise<DinerPendingPayment[]> {
    const rows = await this.prisma.payments.findMany({
      where: {
        order_id: orderId,
        state: 'pending',
        financial_account_id: null,
        store_payment_method: {
          system_payment_method: { type: { in: [...MANUAL_TABLE_METHODS] } },
        },
      },
      orderBy: { id: 'asc' },
      select: {
        id: true,
        amount: true,
        state: true,
        gateway_response: true,
        receipt_uploaded_at: true,
        receipt_s3_key: true,
        gateway_reference: true,
        store_payment_method_id: true,
        store_payment_method: {
          select: { display_name: true, system_payment_method: { select: { type: true, display_name: true } } },
        },
      },
    });
    return rows.filter((row) => Number(row.amount) <= balanceDue + 0.01).map((row) => ({
      payment_id: row.id,
      amount: Number(row.amount),
      method_type: row.store_payment_method?.system_payment_method?.type ?? '',
      has_receipt: !!row.receipt_s3_key,
      awaiting_bank: isAwaitingBank(row),
      bank_rejected: isRejectedAwaitedTransfer(row),
      store_payment_method_id: row.store_payment_method_id ?? null,
      method_name:
        row.store_payment_method?.display_name ||
        row.store_payment_method?.system_payment_method?.display_name ||
        null,
      reference: row.gateway_reference ?? null,
      editable: isReportedPayment(row) && reportedMark(row)?.source === 'diner' && !isAwaitingBank(row),
    }));
  }

  /**
   * Tope por cuenta de mesa. La hora corre desde el primer intento: insistir no
   * la alarga. Si Redis falla, no se bloquea al comensal.
   */
  private async assertDinerReceiptAttempts(storeId: number, sessionId: number): Promise<void> {
    const key = `table-receipt:${storeId}:${sessionId}`;
    let attempts = 0;
    try {
      const replies = await this.redis
        .multi()
        .set(key, 0, 'EX', DINER_RECEIPT_WINDOW_SECONDS, 'NX')
        .incr(key)
        .exec();
      attempts = Number(replies?.[1]?.[1] ?? 0);
    } catch (error) {
      this.logger.warn(`diner receipt limit unavailable: ${(error as Error)?.message}`);
    }
    if (attempts > DINER_RECEIPT_MAX_ATTEMPTS) {
      throw new VendixHttpException(ErrorCodes.PAYVAL_RECEIPT_DINER_LIMIT);
    }
  }

  /**
   * QUI-1343 — another online payment of this check may still be in progress at
   * Wompi (PSE, for example). If both together exceed what is owed, the diner
   * would pay twice. An attempt that never reached Wompi blocks nothing.
   */
  private async assertNoOverlappingWompiCharge(
    lookupFor: (startedAt: Date | null) => WompiLookup,
    others: Array<{
      id: number;
      amount: unknown;
      gateway_reference: string | null;
      created_at: Date | null;
    }>,
    amount: number,
    balanceDue: number,
    currency: string,
  ): Promise<void> {
    let inProgress = 0;
    let unverified = false;
    let refused = false;
    for (const other of others) {
      try {
        const found = await lookupFor(other.created_at).getTransactionsByReference(
          other.gateway_reference!,
        );
        const live = (found?.data ?? []).find((t) =>
          ['PENDING', 'APPROVED'].includes(String(t.status)),
        );
        if (live) inProgress += Number(live.amount_in_cents ?? Number(other.amount) * 100) / 100;
      } catch (err) {
        // Unknown is not «free»: counting it avoids charging the diner twice.
        inProgress += Number(other.amount);
        unverified = true;
        refused ||= refusedByGateway(err);
        this.logger.warn(
          `payTable: could not check Wompi payment ${other.id}: ${(err as Error).message}`,
        );
      }
    }
    if (inProgress > 0 && amount + inProgress > balanceDue + 0.01) {
      throw new VendixHttpException(
        ErrorCodes.POS_TABLE_CHARGE_IN_PROGRESS_001,
        refused
          ? 'No pudimos verificar tu pago en línea anterior: Wompi ya no acepta las llaves de la cuenta donde empezó. Pídele al mesero que confirme en Wompi que ese pago no se hizo antes de cobrar.'
          : unverified
            ? 'No pudimos verificar si tu pago en línea anterior ya se hizo. Vuelve a intentar en un momento o pídele al mesero que cobre.'
            : `Ya hay un pago en línea de ${this.formatMoney(inProgress, currency)} en proceso. Espera a que se confirme y vuelve a intentar.`,
      );
    }
  }

  /**
   * Force-confirms a Wompi payment registered via `payTable` by polling
   * the Wompi API for the transaction state. Mirrors
   * `CheckoutService.confirmWompiPayment` so the diner's return from
   * the widget sees a deterministic state immediately.
   *
   * Idempotent: if the payment is already terminal (succeeded / failed
   * / cancelled / refunded) it is returned as-is; a paid one only refreshes
   * the open screens (SSE), without a new staff notification.
   * If Wompi doesn't know the reference yet (user closed the widget
   * before submitting) the payment row stays `pending` and we report
   * that — the canonical webhook (C4) is still responsible for the
   * terminal state transition.
   *
   * On terminal success, fires:
   *   - `payment.confirmed` onto the per-store SSE subject, through
   *     `GATEWAY_TABLE_PAYMENT_EVENT` (diner filter, see `matchesDiner`).
   *   - `table_payment_confirmed` staff notification (bell + push).
   */
  async confirmWompiTablePayment(
    token: string,
    paymentId: number,
  ): Promise<{ state: string; order_state: string }> {
    const { store_id, table, session } =
      await this.resolveActiveSessionByToken(token);

    // Gate — same `enable_table_checkout` requirement.
    const { enable_table_checkout } = await this.getQrSettings();
    if (!enable_table_checkout) {
      throw new VendixHttpException(
        ErrorCodes.TABLE_INVALID_STATUS,
        'El cobro desde la mesa está deshabilitado',
      );
    }

    const payment = await this.prisma.payments.findFirst({
      where: { id: paymentId, order_id: session.order_id },
      include: {
        store_payment_method: {
          include: { system_payment_method: true },
        },
      },
    });
    if (!payment) {
      throw new VendixHttpException(
        ErrorCodes.PAY_FIND_001,
        'Pago no encontrado para esta mesa',
      );
    }
    if (
      payment.store_payment_method?.system_payment_method?.type !== 'wompi'
    ) {
      throw new VendixHttpException(
        ErrorCodes.PAY_INVALID_ORDER_001,
        'La orden no fue creada con Wompi',
      );
    }

    // Idempotency — terminal states short-circuit.
    const terminal = [
      'succeeded',
      'captured',
      'failed',
      'cancelled',
      'refunded',
    ];
    if (terminal.includes(payment.state)) {
      // The webhook landed first: refresh the screens that missed its event.
      if (['succeeded', 'captured'].includes(payment.state)) {
        this.sseService.push(store_id, {
          id: Date.now(),
          type: 'payment.confirmed',
          title: 'Pago confirmado',
          body: `Mesa ${table.name}`,
          data: {
            table_session_id: session.id,
            payment_id: payment.id,
            amount: Number(payment.amount),
            method: 'wompi',
            state: payment.state,
          },
          created_at: new Date().toISOString(),
        });
      }
      const order = await this.prisma.orders.findFirst({
        where: { id: payment.order_id },
        select: { state: true },
      });
      return {
        state: payment.state,
        order_state: order?.state ?? 'unknown',
      };
    }

    // The keys of the payment's own method, even if it was turned off or
    // disconnected meanwhile: the diner already paid (QUI-1405).
    const customConfig = payment.store_payment_method?.custom_config;
    if (!customConfig) {
      throw new VendixHttpException(
        ErrorCodes.PAY_METHOD_DISABLED_001,
        'Wompi no está configurado para esta tienda',
      );
    }
    const client = wompiLookup(
      this.wompiClientFactory,
      `store-${store_id}`,
      wompiAccounts(customConfig, this.paymentEncryptionService),
      payment.created_at,
    );

    // Lookup priority: real Wompi id first, then Vendix reference.
    let txn: any = null;
    const placeholderRe = /^[a-z_]+_\d{10,}_[a-z0-9]+$/i;
    if (
      payment.transaction_id &&
      !placeholderRe.test(payment.transaction_id)
    ) {
      try {
        const resp = await client.getTransaction(payment.transaction_id);
        if (resp?.data?.id) txn = resp.data;
      } catch (err) {
        this.logger.warn(
          `confirmWompiTablePayment getTransaction failed: ${
            (err as Error).message
          }`,
        );
      }
    }
    if (!txn && payment.gateway_reference) {
      try {
        const resp = await client.getTransactionsByReference(
          payment.gateway_reference,
        );
        const list = resp?.data ?? [];
        if (list.length > 0) {
          txn = list.reduce(
            (latest: any, c: any) =>
              !latest ||
              new Date(c.created_at) > new Date(latest.created_at)
                ? c
                : latest,
            list[0],
          );
        }
      } catch (err) {
        this.logger.warn(
          `confirmWompiTablePayment getTransactionsByReference failed: ${
            (err as Error).message
          }`,
        );
      }
    }

    if (!txn) {
      this.logger.log(
        `confirmWompiTablePayment: no Wompi txn for payment=${payment.id} ref=${payment.gateway_reference}`,
      );
      return { state: payment.state, order_state: 'pending_payment' };
    }

    // Same path as the webhook (QUI-1343): one place moves the payment, books the
    // sale and updates the order balance, whoever arrives first.
    await this.webhookHandler.applyWompiTransaction(txn, store_id);
    const finalPayment = await this.prisma.payments.findUnique({
      where: { id: payment.id },
      select: { state: true, transaction_id: true, amount: true },
    });
    const finalOrder = await this.prisma.orders.findFirst({
      where: { id: payment.order_id },
      select: { state: true },
    });

    // Terminal success → staff notification. The open screens were already told
    // by GATEWAY_TABLE_PAYMENT_EVENT, emitted by whoever moved the payment.
    const finalState = finalPayment?.state ?? payment.state;
    if (finalState === 'succeeded' || finalState === 'captured') {
      // The row now holds what Wompi really charged.
      const paidAmount = Number(finalPayment?.amount ?? payment.amount);
      await this.notificationsService.createAndBroadcast(
        store_id,
        'table_payment_confirmed',
        'Pago confirmado de mesa',
        `Mesa ${table.name} — wompi — ${this.formatMoney(paidAmount)}`,
        {
          table_id: table.id,
          table_name: table.name,
          table_session_id: session.id,
          payment_id: payment.id,
          method_type: 'wompi',
          amount: paidAmount,
        },
      );
    }
    return {
      state: finalState,
      order_state: finalOrder?.state ?? 'unknown',
    };
  }

  /**
   * Cheap currency formatting for staff notifications — uses `Intl` so
   * the message reads naturally (e.g. `$ 45.000,00 COP`). Avoids
   * pulling `CurrencyPipe` (frontend only) and stays defensive when
   * `currency` is missing.
   */
  private formatMoney(amount: number, currency = 'COP'): string {
    try {
      return new Intl.NumberFormat('es-CO', {
        style: 'currency',
        currency,
        maximumFractionDigits: 2,
      }).format(amount);
    } catch {
      return `${amount} ${currency}`;
    }
  }
  /**
   * Best-effort auto-fire of `prepared` order items to the kitchen.
   * Mirrors the pattern in `split-order.service.ts:447` and
   * `payments.service.ts:1002`: `prepareFireContext` outside the
   * transaction, `fireOrderItemsInTx` inside, then
   * `emitKitchenFiredAfterCommit` after commit.
   *
   * Non-restaurant stores skip the fire (no kitchen). Failures are
   * logged but never bubble up — the items are already on the draft
   * order and the mesero can fire them manually from the KDS page.
   */
  private async tryAutoFire(
    store_id: number,
    order_id: number,
  ): Promise<boolean> {
    let fired = false;
    try {
      const store = await this.prisma.stores.findUnique({
        where: { id: store_id },
        select: { industries: true },
      });
      if (!storeIsRestaurant(store?.industries)) {
        return false;
      }

      // Todos los platos sin enviar de la cuenta, no solo los recién pedidos.
      // Si otro pedido de la mesa se envía a la vez, se reintenta con los que
      // queden (QUI-1484).
      const fireResult = await sendUnsentDishes(
        async () => {
          const order = await this.prisma.orders.findFirst({
            where: { id: order_id },
            select: {
              order_items: {
                where: {
                  inventory_consumed_at_fire: false,
                  // [resid-fiscal] — Mismo criterio que
                  // payments.service.ts:1217: un ítem cancelado no se re-dispara
                  // a cocina. Sin esto, el domiciliario/cocinero recibe un
                  // plato fantasma en la comanda.
                  cancelled_at: null,
                  products: { product_type: 'prepared' },
                },
                select: { id: true },
              },
            },
          });
          return (order?.order_items ?? []).map((i) => i.id);
        },
        async (candidateIds) => {
          const ctx = await this.kitchenFireService.prepareFireContext(
            order_id,
            candidateIds,
          );
          // Otro envío los tomó todos entre la lectura y la preparación.
          if (!ctx || ctx.firedItemIds.length === 0) return null;
          return this.prisma.$transaction((tx) =>
            this.kitchenFireService.fireOrderItemsInTx(tx, store_id, ctx),
          );
        },
      );
      if (!fireResult) {
        // QUI-1507 — solo bebidas en cocina física: sale su hoja. Con pantalla, el
        // alta ya las mandó a su estación y aquí no queda nada.
        return (
          (await this.kitchenFireService.sendPendingDeliveryLines(order_id, {
            fromServer: true,
          })) != null
        );
      }
      fired = true;

      await this.kitchenFireService.emitKitchenFiredAfterCommit(
        store_id,
        undefined,
        fireResult,
        order_id,
      );

      this.logger.log(
        `Auto-fired QR order: order=${order_id} ticket=${fireResult.ticketId} items=${fireResult.firedItemSnapshots.length}`,
      );
      return true;
    } catch (err) {
      this.logger.error(
        `Auto-fire failed for QR order ${order_id}: ${(err as Error).message}`,
        (err as Error).stack,
      );
      if (!fired) await this.notifyAutoFireFailure(store_id, order_id, err);
      return fired;
    }
  }

  /**
   * QUI-1484 — el comensal ya pidió y nadie más se entera: la tienda recibe el
   * mismo aviso que los demás orígenes. Solo con «Enviar a cocina al pedir».
   */
  private async notifyAutoFireFailure(
    store_id: number,
    order_id: number,
    error: unknown,
  ): Promise<void> {
    if (isNothingToSend(error)) return;
    try {
      if (!isKitchenAutoFireOn(await loadRestaurantSettings(this.prisma, store_id))) return;
      const order = await this.prisma.orders.findFirst({
        where: { id: order_id },
        select: { order_number: true },
      });
      const notice = kitchenSendFailedNotice(
        { id: order_id, order_number: order?.order_number ?? String(order_id) },
        error,
      );
      await this.notificationsService.createAndBroadcast(
        store_id,
        notice.type,
        notice.title,
        notice.body,
        notice.data,
      );
    } catch (noticeError) {
      this.logger.error(
        `Auto-fire notice failed for QR order ${order_id}: ${(noticeError as Error)?.message}`,
      );
    }
  }

  // --------------------------------------------- dispatchStaffNotification
  /**
   * Step 3 (QR-mesa) — per-user delivery helper. Resolves the waiters
   * assigned to `tableId` via `TablesService.getAssignedWaiterUserIds`
   * (Step 2) and emits ONE `sendToUser` per waiter with
   * `data.target_user_id` baked in. Falls back to a store-wide
   * `createAndBroadcast` when the table has NO assigned waiters, so
   * legacy tables and stores that never opt into the assignment
   * pivot keep working.
   *
   * The bell filter in `NotificationsService.findAll` honours
   * `data.target_user_id` and hides the row from non-recipient users,
   * so a mesero who is NOT assigned to the table does not see the
   * notification in their bell — only the assigned meseros do (plus
   * the diner-facing SSE channel, which is keyed off
   * `table_session_id` and unaffected).
   */
  private async dispatchStaffNotification(
    store_id: number,
    tableId: number,
    type: string,
    title: string,
    body: string,
    data: Record<string, any>,
    publicToken?: string,
  ): Promise<void> {
    // Step 4b (QR-mesa require_staff) — guarantee the per-table handle
    // (`public_token`) and `table_id` are always present in the payload
    // so the POS approval modal (Step 10) can call
    // `POST /ecommerce/tables/:token/confirm` directly from the
    // notification's `data` row without an extra table lookup. The token
    // is already public via the physical QR print, so it is not a
    // sensitive field.
    const enrichedData: Record<string, any> = {
      ...data,
      table_id: data.table_id ?? tableId,
      ...(publicToken ? { public_token: publicToken } : {}),
    };

    const waiterIds =
      await this.tablesService.getAssignedWaiterUserIds(tableId);
    if (waiterIds.length === 0) {
      await this.notificationsService.createAndBroadcast(
        store_id,
        type,
        title,
        body,
        enrichedData,
      );
      return;
    }
    // One notice for every waiter: the flow copies get it once (S8.4).
    await this.notificationsService.sendToUsers(
      store_id,
      waiterIds,
      type,
      title,
      body,
      enrichedData,
    );
  }

  // ------------------------------------------------------- notify staff
  /**
   * Step 3 (QR-mesa) — A diner scanning the QR under `require_staff`
   * behaviour now produces a persisted + bell + web push notification
   * routed through `dispatchStaffNotification` (per-waiter with
   * broadcast fallback) so the assigned mesero sees the request in
   * their bell. Previously this method only pushed an ephemeral SSE
   * tick on the store-wide channel — there was no DB row, so the
   * bell could not show it after a page reload.
   *
   * Fire-and-forget: the helper is awaited internally but the
   * surrounding `resolveByToken` returns its HTTP response without
   * waiting for the notification write — same pattern as
   * `createAndBroadcast` (which is non-throwing by design).
   */
  private notifyStaffTableScan(
    tableId: number,
    tableName: string,
    publicToken?: string,
  ): void {
    const store_id = RequestContextService.getStoreId();
    if (!store_id) return;

    void this.dispatchStaffNotification(
      store_id,
      tableId,
      'qr_table_scan',
      'Mesa escaneada',
      `Un cliente escaneó el QR de la mesa ${tableName} y solicita confirmación`,
      { table_id: tableId, table_name: tableName },
      publicToken,
    );
  }

  // --------------------------------------------------- active_devices (Redis)
  /**
   * Tracks active diner devices per `table_session` so the
   * `session_closed` / `guest_count_changed` SSE handlers can know how
   * many clients are still attached and decide whether to push a banner
   * vs silently close the channel. Backed by a Redis Set
   * `table_session:{id}:devices` with a 2h sliding safety TTL.
   *
   * `uuid` is the diner's anonymous device identifier sent on the SSE
   * connection (GAP-7 device-id contract). `sadd` returns 1 the first
   * time a uuid joins, 0 if it was already in the set — used by the
   * SSE connect handler to fire a `guest_joined` event.
   */
  async registerDevice(
    sessionId: string | number,
    uuid: string,
  ): Promise<number> {
    const key = `table_session:${sessionId}:devices`;
    const added = await this.redis.sadd(key, uuid);
    await this.redis.expire(key, 7200);
    return added;
  }

  /**
   * Removes a diner device from the active set on SSE close / reconnect
   * mismatch. `srem` returns 1 if the uuid was present, 0 otherwise —
   * the SSE close handler uses this to skip a `guest_left` push when
   * the device was already evicted (e.g. session-closed wipe).
   */
  async unregisterDevice(
    sessionId: string | number,
    uuid: string,
  ): Promise<number> {
    return this.redis.srem(`table_session:${sessionId}:devices`, uuid);
  }

  /**
   * Current device count for a session — used by the session-close path
   * to decide whether to broadcast a final `session_closed` summary
   * (count === 0) or just mark the session closed server-side without
   * notifying (count > 0; the still-attached devices receive the event
   * on the next snapshot tick).
   */
  async getActiveDevicesCount(
    sessionId: string | number,
  ): Promise<number> {
    return this.redis.scard(`table_session:${sessionId}:devices`);
  }
}