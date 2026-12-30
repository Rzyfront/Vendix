import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma, type order_state_enum } from '@prisma/client';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';
import { SettingsService } from '../settings/settings.service';
import { NotificationsService } from '../notifications/notifications.service';
import { NotificationsSseService } from '../notifications/notifications-sse.service';
import { PaymentReceiptUploadService } from '../payment-validation/services/payment-receipt-upload.service';
import {
  cancelRejectedAwaitedTransfers,
  isAwaitingBank,
  isRejectedAwaitedTransfer,
} from '../payment-validation/awaited-transfer.util';
import { getPaidTowardSale } from '../payments/services/payment-validator.service';
import { canConfirmTablePayments } from '../payments/utils/payment-confirm-permission.util';
import { getUnpaidBalanceForFinish } from '../orders/order-flow/order-action-policy.util';
import { lockOrderLifecycle } from '../orders/order-flow/order-lifecycle-lock.util';
import { OrderHistoryService } from '../orders/order-history/order-history.service';
import { ORDER_PAYMENTS_CHANGED_EVENT } from '../orders/services/order-sse.service';
import { assertNoActiveFinancialSplit } from '../orders/shared/financial-split-policy';
import { COMPLETED_REFUNDS_NET_SELECT } from '../orders/shared/refund-cancelled-lines.util';
import { formatTableMoney } from '../tables/utils/table-charge-guard.util';
import { ReportPaymentDto } from './dto/report-payment.dto';
import {
  isReportableMethod,
  isReportedPayment,
  needsReceipt,
  reportedMark,
  type ReportedPaymentMark,
  type ReportedPaymentSource,
} from './reported-payment.util';
import { rolesCanReport } from './reported-payments.settings';

/** `processing` ya se cobró; las demás no reciben pagos. */
const REPORTABLE_ORDER_STATES: ReadonlySet<string> = new Set([
  'draft',
  'created',
  'pending_payment',
  'shipped',
  'delivered',
  'finished',
]);

const MAX_OPEN_REPORTS = 5;

const ORDER_SELECT = {
  id: true,
  store_id: true,
  order_number: true,
  state: true,
  currency: true,
  grand_total: true,
  tip_amount: true,
  subtotal_amount: true,
  tax_amount: true,
  total_paid: true,
  remaining_balance: true,
  payment_form: true,
  active_financial_split_id: true,
  lodging_folio: { select: { id: true } },
  stores: { select: { organization_id: true } },
  refunds: COMPLETED_REFUNDS_NET_SELECT,
  table_sessions: {
    where: { closed_at: null },
    orderBy: { id: 'desc' },
    take: 1,
    select: { id: true, table: { select: { id: true, name: true } } },
  },
  payments: {
    orderBy: { id: 'asc' },
    select: {
      id: true,
      state: true,
      amount: true,
      withheld_amount: true,
      paid_at: true,
      created_at: true,
      gateway_response: true,
      gateway_reference: true,
      receipt_s3_key: true,
      receipt_uploaded_at: true,
      store_payment_method_id: true,
      store_payment_method: {
        select: {
          display_name: true,
          system_payment_method: { select: { type: true, display_name: true, processing_mode: true } },
        },
      },
    },
  },
} satisfies Prisma.ordersSelect;

type ReportOrder = Prisma.ordersGetPayload<{ select: typeof ORDER_SELECT }>;
type ReportRow = ReportOrder['payments'][number];

export interface ReportedPaymentView {
  payment_id: number;
  amount: number;
  store_payment_method_id: number | null;
  method_type: string | null;
  method_name: string;
  reference: string | null;
  has_receipt: boolean;
  source: ReportedPaymentSource;
  reported_by: string | null;
  reported_at: string;
  /** En Pagos marcaron que no llegó y nadie ha subido otro comprobante. */
  rejected: boolean;
}

export interface OrderReportsView {
  order_id: number;
  /** El ajuste está encendido, su rol fue elegido y la cuenta recibe avisos. */
  can_report: boolean;
  /** Puede registrar el cobro (caja). */
  can_register: boolean;
  balance_due: number;
  /** Lo que falta por avisar: saldo menos lo avisado y lo que espera al banco. */
  available: number;
  methods: Array<{ id: number; type: string; name: string }>;
  reports: ReportedPaymentView[];
}

interface ReportActor {
  source: ReportedPaymentSource;
  name: string | null;
  /** Datos que el flujo del comensal guarda en el pago. */
  extra?: Prisma.InputJsonObject;
}

/** Avisado y sin registrar: la que caja ya dejó esperando al banco no se registra otra vez. */
const toRegister = (row: ReportRow): boolean => isReportedPayment(row) && !isAwaitingBank(row);

const money = (value: number): number => Math.round((value + Number.EPSILON) * 100) / 100;

/** QUI-1519 — avisos de pago de un mesero (`staff`) o del comensal (`diner`). */
@Injectable()
export class ReportedPaymentsService {
  private readonly logger = new Logger(ReportedPaymentsService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly settings: SettingsService,
    private readonly uploads: PaymentReceiptUploadService,
    private readonly history: OrderHistoryService,
    private readonly notifications: NotificationsService,
    private readonly sse: NotificationsSseService,
    private readonly events: EventEmitter2,
  ) {}

  // ------------------------------------------------------------------ lectura

  async forOrder(orderId: number): Promise<OrderReportsView> {
    const order = await this.loadOrder(orderId, this.prisma);
    const [canReport, methods] = await Promise.all([this.actorCanReport(), this.reportableMethods()]);
    const { balanceDue, available } = this.balanceOf(order);
    return {
      order_id: order.id,
      can_report: canReport && this.blockedReason(order, balanceDue) === null,
      can_register: canConfirmTablePayments(RequestContextService.getContext()),
      balance_due: balanceDue,
      available,
      methods,
      reports: this.toViews(order.payments.filter(toRegister)),
    };
  }

  /** Avisos por registrar de toda la tienda, los más antiguos primero. */
  async listOpen() {
    const orders = (await this.prisma.orders.findMany({
      where: {
        store_id: this.storeId(),
        state: { in: [...REPORTABLE_ORDER_STATES] as order_state_enum[] },
        active_financial_split_id: null,
        lodging_folio: { is: null },
        payments: {
          some: {
            state: 'pending',
            OR: (['staff', 'diner'] as const).map((source) => ({
              gateway_response: { path: ['reported_payment', 'source'], equals: source },
            })),
          },
        },
      },
      orderBy: { id: 'asc' },
      take: 100,
      select: ORDER_SELECT,
    })) as ReportOrder[];
    const open = orders
      // Pagada por otro lado (en línea, por ejemplo): ya no hay nada que registrar.
      .filter((order) => this.blockedReason(order, this.balanceOf(order).balanceDue) === null)
      .flatMap((order) => order.payments.filter(toRegister).map((row) => ({ order, row })));
    const views = this.toViews(open.map(({ row }) => row));
    return open
      .map(({ order }, index) => ({
        ...views[index],
        order_id: order.id,
        order_number: order.order_number,
        table_name: order.table_sessions[0]?.table?.name ?? null,
        table_session_id: order.table_sessions[0]?.id ?? null,
      }))
      .sort((a, b) => a.payment_id - b.payment_id);
  }

  async reportableMethods(): Promise<OrderReportsView['methods']> {
    const rows = await this.prisma.store_payment_methods.findMany({
      where: { state: 'enabled' },
      orderBy: { display_order: 'asc' },
      select: {
        id: true,
        display_name: true,
        system_payment_method: { select: { type: true, display_name: true, processing_mode: true } },
      },
    });
    return rows
      .filter((row) => isReportableMethod(row.system_payment_method))
      .map((row) => ({
        id: row.id,
        type: row.system_payment_method.type,
        name: row.display_name || row.system_payment_method.display_name,
      }));
  }

  // -------------------------------------------------------------- del personal

  async reportAsStaff(orderId: number, dto: ReportPaymentDto, file?: Express.Multer.File) {
    await this.assertActorCanReport();
    const created = await this.report(orderId, dto, file, { source: 'staff', name: await this.actorName() });
    return { ...(await this.forOrder(orderId)), payment_id: created.payment_id };
  }

  /** Lo corrige quien puede avisar; caja lo cambia al registrarlo. */
  async correctAsStaff(orderId: number, paymentId: number, dto: ReportPaymentDto, file?: Express.Multer.File) {
    await this.assertActorCanReport();
    await this.correct(orderId, paymentId, dto, file, 'staff');
    return this.forOrder(orderId);
  }

  async withdrawAsStaff(orderId: number, paymentId: number) {
    if (!canConfirmTablePayments(RequestContextService.getContext())) await this.assertActorCanReport();
    await this.withdraw(orderId, paymentId, 'staff');
    return this.forOrder(orderId);
  }

  // ------------------------------------------------------------- núcleo común

  /** Crea el aviso. El comprobante se exige y se revisa antes de escribir nada. */
  async report(
    orderId: number,
    dto: ReportPaymentDto,
    file: Express.Multer.File | undefined,
    actor: ReportActor,
  ): Promise<{ payment_id: number; amount: number }> {
    const diner = actor.source === 'diner';
    const method = await this.resolveMethod(dto.store_payment_method_id);
    if (file) this.uploads.assertReceiptFile(file, { diner });
    else if (needsReceipt(actor.source, method.type)) {
      throw new VendixHttpException(ErrorCodes.REPORTED_PAYMENT_RECEIPT_REQUIRED_001);
    }
    const storeId = this.storeId();
    const now = new Date();
    const mark: ReportedPaymentMark = {
      source: actor.source,
      by_user_id: RequestContextService.getUserId() ?? null,
      by_name: actor.name,
      at: now.toISOString(),
      ...(dto.idempotency_key ? { request_key: dto.idempotency_key } : {}),
    };

    const { payment, order, repeated } = await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await lockOrderLifecycle(tx, orderId, storeId);
      const locked = await this.loadOrder(orderId, tx);
      const same = mark.request_key
        ? locked.payments.find(
            (row) =>
              isReportedPayment(row) &&
              reportedMark(row)?.request_key === mark.request_key &&
              row.store_payment_method_id === method.id &&
              money(Number(row.amount)) === money(dto.amount),
          )
        : undefined;
      if (same) return { payment: { id: same.id }, order: locked, repeated: true };
      this.assertFits(locked, dto.amount);
      // Los que Pagos rechazó no apartan saldo. Si el nuevo aviso ocupa el lugar de uno, lo reemplaza.
      const rejected = locked.payments.filter((row) => isReportedPayment(row) && isRejectedAwaitedTransfer(row));
      const rejectedAmount = rejected.reduce((sum, row) => sum + Number(row.amount), 0);
      if (rejected.length && dto.amount > this.balanceOf(locked).available - rejectedAmount + 0.01) {
        await cancelRejectedAwaitedTransfers(
          tx,
          this.history,
          { id: orderId, store_id: storeId, organization_id: locked.stores?.organization_id },
          rejected,
        );
      } else if (locked.payments.filter(isReportedPayment).length >= MAX_OPEN_REPORTS) {
        throw new VendixHttpException(ErrorCodes.REPORTED_PAYMENT_LIMIT_001);
      }
      const session = locked.table_sessions[0];
      const created = await tx.payments.create({
        data: {
          order_id: orderId,
          amount: dto.amount,
          currency: locked.currency ?? 'COP',
          state: 'pending',
          store_payment_method_id: method.id,
          transaction_id: `${method.type}_${now.getTime()}_${Math.random().toString(36).substring(2, 11)}`,
          gateway_reference: dto.payment_reference?.trim() || null,
          gateway_response: {
            method_type: method.type,
            ...(session ? { table_session_id: session.id, table_id: session.table?.id ?? null } : {}),
            ...(actor.extra ?? {}),
            reported_payment: { ...mark },
          },
        },
        select: { id: true },
      });
      return { payment: created, order: locked, repeated: false };
    });
    // El primer envío sube el comprobante y le avisa a caja.
    if (repeated) return { payment_id: payment.id, amount: dto.amount };

    try {
      if (file) await this.uploadReceipt(orderId, payment.id, file, diner);
    } catch (error) {
      // Sin comprobante guardado no queda ningún aviso.
      await this.prisma.payments.updateMany({
        where: { id: payment.id, state: 'pending', receipt_s3_key: null },
        data: { state: 'cancelled', updated_at: new Date() },
      });
      throw error;
    }
    await this.announce(order, payment.id, dto, method, actor, !!file);
    return { payment_id: payment.id, amount: dto.amount };
  }

  /** Mientras nadie lo registre, se corrige el método, el valor, la referencia o el comprobante. */
  async correct(
    orderId: number,
    paymentId: number,
    dto: ReportPaymentDto,
    file: Express.Multer.File | undefined,
    by: ReportedPaymentSource,
  ): Promise<void> {
    if (file) this.uploads.assertReceiptFile(file, { diner: by === 'diner' });
    const method = await this.resolveMethod(dto.store_payment_method_id);
    const storeId = this.storeId();
    const current = await this.findOpen(orderId, paymentId, by, this.prisma);
    this.assertFits(current.order, dto.amount, paymentId);
    const source = reportedMark(current.report)?.source ?? by;
    const receiptNeeded = needsReceipt(source, method.type);
    // El comprobante de un aviso que no llegó al banco ya no sirve: hace falta otro.
    const lacksReceipt = (report: ReportRow) =>
      receiptNeeded && (!report.receipt_s3_key || isRejectedAwaitedTransfer(report));
    if (!file && lacksReceipt(current.report)) {
      throw new VendixHttpException(ErrorCodes.REPORTED_PAYMENT_RECEIPT_REQUIRED_001);
    }
    const apply = async (tx: Prisma.TransactionClient): Promise<void> => {
      await lockOrderLifecycle(tx, orderId, storeId);
      const { order, report } = await this.findOpen(orderId, paymentId, by, tx);
      this.assertFits(order, dto.amount, paymentId);
      // En Pagos pudieron rechazarlo mientras se corregía.
      if (!file && lacksReceipt(report)) {
        throw new VendixHttpException(ErrorCodes.REPORTED_PAYMENT_RECEIPT_REQUIRED_001);
      }
      const { bank_rejected_at, ...metadata } = ((report.gateway_response as Prisma.JsonObject | null)?.metadata ??
        {}) as Prisma.JsonObject;
      const { count } = await tx.payments.updateMany({
        where: { id: paymentId, order_id: orderId, state: 'pending' },
        data: {
          store_payment_method_id: method.id,
          // La cuenta de destino era del método anterior.
          ...(report.store_payment_method_id !== method.id ? { bank_account_id: null } : {}),
          amount: dto.amount,
          gateway_reference: dto.payment_reference?.trim() || null,
          gateway_response: {
            ...((report.gateway_response ?? {}) as Prisma.JsonObject),
            method_type: method.type,
            // Pasó a efectivo por cobrar: ya no hay transferencia que no haya llegado.
            ...(bank_rejected_at && !receiptNeeded ? { metadata } : {}),
          },
          updated_at: new Date(),
        },
      });
      if (count !== 1) throw new VendixHttpException(ErrorCodes.REPORTED_PAYMENT_CLOSED_001);
      const system = report.store_payment_method;
      await this.history.record(tx, {
        orderId,
        storeId,
        organizationId: order.stores?.organization_id ?? undefined,
        type: 'payment_report_corrected',
        paymentId,
        amount: dto.amount,
        payload: {
          from_amount: Number(report.amount),
          from_method: system?.display_name || system?.system_payment_method?.display_name || null,
          to_method: method.name,
        },
        ...this.dinerActor(by),
      });
    };
    // El comprobante y la corrección se guardan juntos: si algo falla, el aviso queda como estaba.
    if (file) await this.uploadReceipt(orderId, paymentId, file, by === 'diner', apply);
    else await this.prisma.$transaction(apply);
    const actor = { source: by, name: by === 'staff' ? await this.actorName() : null };
    await this.announce(current.order, paymentId, dto, method, actor, receiptNeeded, true);
  }

  async withdraw(orderId: number, paymentId: number, by: ReportedPaymentSource): Promise<void> {
    const storeId = this.storeId();
    await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await lockOrderLifecycle(tx, orderId, storeId);
      const { order, report } = await this.findOpen(orderId, paymentId, by, tx);
      const { count } = await tx.payments.updateMany({
        where: { id: paymentId, order_id: orderId, state: 'pending' },
        data: {
          state: 'cancelled',
          updated_at: new Date(),
          gateway_response: {
            ...((report.gateway_response ?? {}) as Prisma.JsonObject),
            cancelled_at: new Date().toISOString(),
            cancellation_reason: 'Se retiró el aviso de pago',
          },
        },
      });
      if (count !== 1) throw new VendixHttpException(ErrorCodes.REPORTED_PAYMENT_CLOSED_001);
      await this.history.record(tx, {
        orderId,
        storeId,
        organizationId: order.stores?.organization_id ?? undefined,
        type: 'payment_cancelled',
        paymentId,
        amount: Number(report.amount),
        ...this.dinerActor(by),
      });
    });
    this.changed(orderId);
  }

  /** Sin sesión iniciada, el historial dice «Comensal». */
  private dinerActor(by: ReportedPaymentSource) {
    return by === 'diner' && !RequestContextService.getUserId()
      ? { actorLabel: 'Comensal', actorType: 'customer' as const, source: 'http' as const }
      : {};
  }

  // ------------------------------------------------------------------ reglas

  /** Por qué esta cuenta no recibe avisos; `null` si los recibe. */
  private blockedReason(order: ReportOrder, balanceDue: number): string | null {
    if (!REPORTABLE_ORDER_STATES.has(order.state)) return 'Esta orden ya no recibe pagos.';
    if (order.payment_form === '2') return 'Esta venta es a crédito: caja registra sus abonos.';
    if (order.active_financial_split_id) return 'La cuenta está dividida: cada parte se paga por aparte.';
    if (order.lodging_folio) return 'Esta cuenta se paga en Hotelería.';
    if (balanceDue <= 0.01) return 'La cuenta ya está pagada: no queda saldo.';
    return null;
  }

  private balanceOf(order: ReportOrder, exceptId?: number): { balanceDue: number; available: number } {
    // En una mesa abierta la cuenta sigue creciendo: manda el total vivo, no el saldo guardado.
    const owed = order.table_sessions.length
      ? Number(order.grand_total) - getPaidTowardSale(order).toNumber()
      : getUnpaidBalanceForFinish(order);
    const balanceDue = Math.max(money(owed), 0);
    const committed = order.payments
      .filter(
        (payment) =>
          payment.id !== exceptId &&
          (isReportedPayment(payment) || isAwaitingBank(payment)) &&
          !isRejectedAwaitedTransfer(payment),
      )
      .reduce((sum, payment) => sum + Number(payment.amount), 0);
    return { balanceDue, available: Math.max(money(balanceDue - committed), 0) };
  }

  private assertFits(order: ReportOrder, amount: number, exceptId?: number): void {
    assertNoActiveFinancialSplit(order);
    const { balanceDue, available } = this.balanceOf(order, exceptId);
    const reason = this.blockedReason(order, balanceDue);
    if (reason) throw new VendixHttpException(ErrorCodes.REPORTED_PAYMENT_NOT_ALLOWED_001, reason);
    if (amount <= available + 0.01) return;
    throw new VendixHttpException(
      ErrorCodes.PAY_INVALID_AMOUNT_001,
      available > 0.01
        ? `Solo falta avisar ${formatTableMoney(available)} de esta cuenta.`
        : 'Ya se avisó el pago de toda la cuenta. Si algo cambió, corrige el aviso.',
      { available, balance_due: balanceDue },
    );
  }

  private async findOpen(
    orderId: number,
    paymentId: number,
    by: ReportedPaymentSource,
    db: Pick<Prisma.TransactionClient, 'orders'> | StorePrismaService,
  ): Promise<{ order: ReportOrder; report: ReportRow }> {
    const order = await this.loadOrder(orderId, db);
    const report = order.payments.find((payment) => payment.id === paymentId);
    // El comensal solo ve los suyos: el QR lo escanea cualquiera en la mesa.
    if (!report || !reportedMark(report) || (by === 'diner' && reportedMark(report)?.source !== 'diner')) {
      throw new VendixHttpException(ErrorCodes.PAYVAL_PAYMENT_NOT_FOUND);
    }
    // La que caja ya dejó esperando al banco no se cambia desde aquí.
    if (!isReportedPayment(report) || isAwaitingBank(report)) {
      throw new VendixHttpException(ErrorCodes.REPORTED_PAYMENT_CLOSED_001);
    }
    return { order, report };
  }

  private async loadOrder(
    orderId: number,
    db: Pick<Prisma.TransactionClient, 'orders'> | StorePrismaService,
  ): Promise<ReportOrder> {
    const order = (await (db as Prisma.TransactionClient).orders.findFirst({
      where: { id: orderId, store_id: this.storeId() },
      select: ORDER_SELECT,
    })) as ReportOrder | null;
    if (!order) throw new VendixHttpException(ErrorCodes.ORD_FIND_001);
    return order;
  }

  private async resolveMethod(id: number): Promise<OrderReportsView['methods'][number]> {
    const method = (await this.reportableMethods()).find((row) => row.id === id);
    if (!method) {
      throw new VendixHttpException(
        ErrorCodes.PAY_METHOD_DISABLED_001,
        'Este método no se puede avisar: elige otro o pide que lo cobren en caja.',
      );
    }
    return method;
  }

  // -------------------------------------------------------------- permiso

  private async actorCanReport(): Promise<boolean> {
    const settings = (await this.settings.getSettings()) as { reported_payments?: unknown } | null;
    return rolesCanReport(settings?.reported_payments, RequestContextService.getRoles());
  }

  private async assertActorCanReport(): Promise<void> {
    if (!(await this.actorCanReport())) {
      throw new VendixHttpException(ErrorCodes.REPORTED_PAYMENT_FORBIDDEN_001);
    }
  }

  private async actorName(): Promise<string | null> {
    const id = RequestContextService.getUserId();
    if (!id) return null;
    const user = await this.prisma.users.findFirst({
      where: { id },
      select: { first_name: true, last_name: true },
    });
    return [user?.first_name, user?.last_name].filter(Boolean).join(' ').trim() || null;
  }

  // ------------------------------------------------------------- auxiliares

  private uploadReceipt(
    orderId: number,
    paymentId: number,
    file: Express.Multer.File | undefined,
    diner: boolean,
    ...alongside: [((tx: Prisma.TransactionClient) => Promise<void>)?]
  ) {
    return diner
      ? this.uploads.uploadForDiner(orderId, paymentId, file, ...alongside)
      : this.uploads.uploadForOrderPayment(orderId, paymentId, file, ...alongside);
  }

  private toViews(rows: ReportRow[]): ReportedPaymentView[] {
    return rows.map((row) => {
      const mark = reportedMark(row) as ReportedPaymentMark;
      const system = row.store_payment_method?.system_payment_method;
      return {
        payment_id: row.id,
        amount: Number(row.amount),
        store_payment_method_id: row.store_payment_method_id,
        method_type: system?.type ?? null,
        method_name: row.store_payment_method?.display_name || system?.display_name || 'Otro',
        reference: row.gateway_reference,
        has_receipt: !!row.receipt_s3_key,
        source: mark.source,
        reported_by: mark.by_name,
        reported_at: mark.at,
        rejected: isRejectedAwaitedTransfer(row),
      };
    });
  }

  /** El aviso ya quedó guardado: si falla el timbre, no se pierde ni se repite. */
  private async announce(
    order: ReportOrder,
    paymentId: number,
    dto: ReportPaymentDto,
    method: { type: string; name: string },
    actor: ReportActor,
    hasReceipt: boolean,
    corrected = false,
  ): Promise<void> {
    const session = order.table_sessions[0];
    const place = session?.table ? `Mesa ${session.table.name}` : `Orden #${order.order_number}`;
    const who = actor.source === 'diner' ? 'El cliente' : (actor.name ?? 'El mesero');
    this.changed(order.id);
    try {
      if (session) {
        this.sse.push(order.store_id, {
          id: Date.now(),
          type: 'payment.pending',
          title: 'Pago pendiente',
          body: `${place} — ${method.name}`,
          data: {
            table_session_id: session.id,
            payment_id: paymentId,
            amount: dto.amount,
            method: method.type,
            state: 'pending',
          },
          created_at: new Date().toISOString(),
        });
      }
      await this.notifications.createAndBroadcast(
        order.store_id,
        'table_payment_pending',
        `${corrected ? 'Aviso de pago corregido' : 'Aviso de pago'} · ${place}`,
        `${who} ${corrected ? 'corrigió el aviso: ahora son' : 'avisó'} ${formatTableMoney(dto.amount)} por ${method.name}. ${hasReceipt ? 'Revisa el comprobante y registra el pago.' : 'Cóbralo y registra el pago.'}`,
        {
          order_id: order.id,
          payment_id: paymentId,
          method_type: method.type,
          amount: dto.amount,
          payment_reference: dto.payment_reference?.trim() || null,
          ...(session
            ? { table_session_id: session.id, table_id: session.table?.id ?? null, table_name: session.table?.name ?? null }
            : { route: `/admin/orders/${order.id}` }),
        },
      );
    } catch (error) {
      this.logger.warn(`Reported payment ${paymentId} saved but not announced: ${(error as Error)?.message}`);
    }
  }

  private changed(orderId: number): void {
    this.events.emit(ORDER_PAYMENTS_CHANGED_EVENT, { store_id: this.storeId(), order_id: orderId });
  }

  private storeId(): number {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    return storeId;
  }
}
