import { Inject, Injectable, Logger, forwardRef } from '@nestjs/common';
import { Prisma, payments_state_enum } from '@prisma/client';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { createHash, randomUUID } from 'crypto';
import Redis from 'ioredis';
import { buildTaxBreakdown } from '@common/interfaces/tax-breakdown.interface';
import { REDIS_CLIENT } from '../../../common/redis/redis.module';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import {
  VendixHttpException,
  ErrorCodes,
  FinancialSplitErrors,
} from 'src/common/errors';
import { PaymentGatewayService } from '../payments/services/payment-gateway.service';
import { SettingsService } from '../settings/settings.service';
import { SessionsService } from '../cash-registers/sessions/sessions.service';
import { MovementsService } from '../cash-registers/movements/movements.service';
import { shouldRecordCashMovement } from '../cash-registers/movements/cash-movement-policy.util';
import { TableSessionsService } from './table-sessions.service';
import { OrderFlowService } from '../orders/order-flow/order-flow.service';
import { SplitOrderService } from './split-order.service';
import {
  SplitAccountPayDto,
  ConfirmSplitAccountPaymentDto,
} from './dto/split-order.dto';

const RECEIVED: payments_state_enum[] = ['succeeded', 'captured'];
const BUDGETED: payments_state_enum[] = [...RECEIVED, 'pending', 'authorized'];
const MANUAL_METHODS = ['cash', 'card', 'bank_transfer', 'voucher'];

/**
 * Proveedores que cobran por pasarela: su pago lo confirma el proveedor, nunca
 * el cajero. Todo lo demás (internal / organization) se registra a mano en caja.
 */
const GATEWAY_PROVIDERS = ['stripe', 'paypal', 'wompi', 'mercadopago', 'addi'];

/**
 * Un método manual se registra en caja, sin pasarela.
 *
 * El discriminador es el PROVEEDOR, no `processing_mode`: el seed marca
 * `payment_vouchers` (datáfono) y varios métodos internos como ONLINE aunque se
 * cobren en un equipo físico y el cajero los registre a mano. Exigir DIRECT
 * dejaba al datáfono (y a cualquier `card` interno en ONLINE) fuera del cobro de
 * cuentas divididas con SPLIT_PAYMENT_METHOD.
 */
function isManualMethod(
  type: string | null | undefined,
  provider: string | null | undefined,
): boolean {
  if (!MANUAL_METHODS.includes(type ?? '')) return false;
  return !GATEWAY_PROVIDERS.includes((provider ?? '').toLowerCase());
}
const money = (value: unknown) => new Prisma.Decimal(String(value ?? 0));

/**
 * Reserves account AND source capacity under the same source row lock.
 * Provider I/O is strictly post-commit and delegated to the canonical gateway.
 */
@Injectable()
export class SplitAccountPaymentService {
  private readonly logger = new Logger(SplitAccountPaymentService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    @Inject(forwardRef(() => PaymentGatewayService))
    private readonly gateway: PaymentGatewayService,
    private readonly splitOrders: SplitOrderService,
    private readonly events: EventEmitter2,
    private readonly settings: SettingsService,
    private readonly sessions: SessionsService,
    private readonly tableSessions: TableSessionsService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    @Inject(forwardRef(() => OrderFlowService))
    private readonly orderFlow: OrderFlowService,
    private readonly movements: MovementsService,
  ) {}

  private context() {
    const ctx = RequestContextService.getContext();
    if (!ctx?.store_id || !ctx.organization_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    return {
      ...ctx,
      store_id: ctx.store_id,
      organization_id: ctx.organization_id,
      user_id: ctx.user_id,
    };
  }

  private reject(
    message: string,
    code: keyof typeof FinancialSplitErrors = 'SPLIT_ACCOUNT_LOCKED',
    details?: Record<string, unknown>,
  ): never {
    throw new VendixHttpException(
      FinancialSplitErrors[code],
      message,
      details as any,
    );
  }

  private async lockedAccount(tx: any, orderId: number, accountId: number) {
    const { store_id } = this.context();
    const rows =
      await tx.$queryRaw`SELECT id FROM orders WHERE id = ${orderId} AND store_id = ${store_id} FOR UPDATE`;
    if (!rows.length)
      throw new VendixHttpException(ErrorCodes.SPLIT_ORDER_NOT_FOUND);
    const order = await tx.orders.findFirst({
      where: { id: orderId, store_id },
    });
    const account = await tx.order_financial_accounts.findFirst({
      where: {
        id: accountId,
        store_id,
        split_id: order.active_financial_split_id ?? -1,
        state: 'active',
      },
      include: {
        split: true,
        customer: {
          select: {
            id: true,
            first_name: true,
            last_name: true,
            legal_name: true,
            document_number: true,
          },
        },
        lines: { include: { taxes: true } },
      },
    });
    if (
      !account ||
      account.split.source_order_id !== orderId ||
      account.split.state !== 'active'
    ) {
      throw new VendixHttpException(
        FinancialSplitErrors.SPLIT_ACCOUNT_NOT_FOUND,
      );
    }
    if (account.role !== 'payable')
      this.reject(
        'Los abonos anteriores ya están pagados y no se vuelven a cobrar.',
      );
    if (['cancelled', 'refunded'].includes(order.state))
      this.reject('La orden ya no admite pagos.');
    return { order, account };
  }

  /** Keep lock ordering aligned with cash-session close: session before order. */
  private async lockOpenCashSession(
    tx: any,
    sessionId: number,
    storeId: number,
  ): Promise<void> {
    const rows =
      await tx.$queryRaw`SELECT id FROM cash_register_sessions WHERE id = ${sessionId} AND store_id = ${storeId} AND status = 'open' FOR UPDATE`;
    if (!rows.length)
      this.reject('La sesión de caja cambió; vuelve a intentar el pago.');
  }

  async pay(orderId: number, accountId: number, dto: SplitAccountPayDto) {
    const { store_id, user_id } = this.context();
    if (!user_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    let amount: Prisma.Decimal;
    try {
      amount = money(dto.amount);
    } catch {
      this.reject('Monto de pago inválido.', 'SPLIT_PAYMENT_AMOUNT');
    }
    if (!amount.isFinite() || amount.lte(0) || amount.decimalPlaces() > 2)
      this.reject('Monto de pago inválido.', 'SPLIT_PAYMENT_AMOUNT');
    if (!dto.idempotency_key?.trim())
      this.reject('La clave de idempotencia es obligatoria.');
    const key = `split:${store_id}:${createHash('sha256').update(dto.idempotency_key).digest('hex')}`;
    if (dto.wompi_payment_method) {
      const fields: Record<string, string[]> = {
        CARD: ['token', 'installments'],
        NEQUI: ['phone_number'],
        PSE: [
          'user_type',
          'user_legal_id_type',
          'user_legal_id',
          'financial_institution_code',
          'payment_description',
        ],
        BANCOLOMBIA_TRANSFER: [],
        BANCOLOMBIA_COLLECT: [],
        BANCOLOMBIA_QR: ['payment_description'],
        DAVIPLATA: [
          'user_legal_id',
          'user_legal_id_type',
          'payment_description',
        ],
        SU_PLUS: ['user_legal_id_type', 'user_legal_id'],
        PCOL: [],
      };
      const allowed = fields[dto.wompi_payment_method.type];
      if (
        !allowed ||
        Object.keys(dto.wompi_payment_method).some(
          (key) => key !== 'type' && !allowed.includes(key),
        )
      ) {
        this.reject(
          'El método Wompi contiene campos que no corresponden a su tipo.',
          'SPLIT_PAYMENT_METHOD',
        );
      }
    }
    const requestHash = createHash('sha256')
      .update(
        JSON.stringify({
          orderId,
          accountId,
          amount: amount.toFixed(2),
          method: dto.store_payment_method_id,
          bank: dto.bank_account_id ?? null,
          reference: dto.payment_reference ?? null,
          received: dto.amount_received ?? null,
          wompi: dto.wompi_payment_method
            ? Object.fromEntries(
                Object.entries(dto.wompi_payment_method).sort(([a], [b]) =>
                  a.localeCompare(b),
                ),
              )
            : null,
          return_url: dto.return_url ?? null,
          cancel_url: dto.cancel_url ?? null,
        }),
      )
      .digest('hex');
    const registerSettings = ((await this.settings.getSettings()) as any)?.pos
      ?.cash_register;
    const cashSession = registerSettings?.enabled
      ? await this.sessions.getActiveSession(user_id)
      : null;
    const reserved = await this.prisma
      .$transaction(async (tx: any) => {
        // The cash close path locks the session before its orders. Preserve
        // that order here to avoid a payment/close deadlock.
        if (cashSession)
          await this.lockOpenCashSession(tx, cashSession.id, store_id);
        const { order, account } = await this.lockedAccount(
          tx,
          orderId,
          accountId,
        );
        const existing = await tx.payments.findFirst({
          where: { financial_idempotency_key: key },
          include: {
            store_payment_method: { include: { system_payment_method: true } },
          },
        });
        if (existing) {
          if (
            existing.order_id !== orderId ||
            existing.financial_account_id !== accountId ||
            existing.store_payment_method_id !== dto.store_payment_method_id ||
            !money(existing.amount).eq(amount) ||
            (existing.bank_account_id ?? null) !==
              (dto.bank_account_id ?? null) ||
            existing.gateway_response?.financial_request?.request_hash !==
              requestHash
          ) {
            this.reject(
              'La clave de pago ya se usó con otra cuenta o importe.',
              'SPLIT_IDEMPOTENCY_CONFLICT',
            );
          }
          return {
            payment: existing,
            created: false,
            manual: isManualMethod(
              existing.store_payment_method?.system_payment_method?.type,
              existing.store_payment_method?.system_payment_method?.provider,
            ),
          };
        }
        // Gate único de caja (`assertSessionForSales`): conserva la posición
        // original — después del replay por idempotencia, que no crea dinero
        // y por tanto no exige sesión.
        await this.sessions.assertSessionForSales(user_id);
        const method = await tx.store_payment_methods.findFirst({
          where: {
            id: dto.store_payment_method_id,
            store_id,
            state: 'enabled',
          },
          include: { system_payment_method: true },
        });
        if (!method?.system_payment_method?.is_active)
          this.reject(
            'El medio de pago no está disponible.',
            'SPLIT_PAYMENT_METHOD',
          );
        const type = method.system_payment_method.type;
        const mode = method.system_payment_method.processing_mode;
        const provider = method.system_payment_method.provider;
        const manual = isManualMethod(type, provider);
        if (!manual && (mode !== 'ONLINE' || type !== 'wompi')) {
          this.reject(
            'Las cuentas admiten efectivo, tarjeta, transferencia o datáfono manual y pasarela Wompi; este medio no está integrado.',
            'SPLIT_PAYMENT_METHOD',
            {
              method_type: type,
              processing_mode: mode,
              provider,
            },
          );
        }
        if (!manual && !dto.wompi_payment_method)
          this.reject(
            'Selecciona un método Wompi válido.',
            'SPLIT_PAYMENT_METHOD',
          );
        if (!manual && !account.customer_id)
          this.reject(
            'Selecciona un cliente registrado para pagar por Wompi.',
            'SPLIT_PAYMENT_METHOD',
          );
        if (
          type === 'cash' &&
          dto.amount_received != null &&
          money(dto.amount_received).lt(amount)
        ) {
          this.reject(
            'El efectivo recibido es menor que el pago.',
            'SPLIT_PAYMENT_AMOUNT',
          );
        }
        if (dto.bank_account_id != null) {
          if (type !== 'bank_transfer')
            this.reject(
              'La cuenta bancaria solo aplica a transferencia.',
              'SPLIT_PAYMENT_METHOD',
            );
          await this.gateway.resolveAndValidateBankAccount(
            dto.bank_account_id,
            store_id,
            tx,
          );
        }
        const payments = await tx.payments.findMany({
          where: { order_id: orderId, state: { in: BUDGETED } },
        });
        const total = (rows: any[]) =>
          rows.reduce((sum, p) => sum.plus(money(p.amount)), money(0));
        const accountBudget = money(account.grand_total)
          .minus(money(account.paid_snapshot))
          .minus(
            total(
              payments.filter((p: any) => p.financial_account_id === accountId),
            ),
          );
        const sourceBudget = money(order.grand_total).minus(total(payments));
        if (amount.gt(accountBudget) || amount.gt(sourceBudget))
          this.reject(
            'El monto excede el saldo disponible de la cuenta.',
            'SPLIT_PAYMENT_AMOUNT',
          );
        // Stock pre-check on the LAST open account of a draft source order:
        // settling it promotes draft -> created and reserves stock, which can
        // fail. Reject BEFORE any money is registered. Intermediate accounts
        // are not validated (another account is still open).
        if (order.state === 'draft') {
          const otherPayables = await tx.order_financial_accounts.findMany({
            where: {
              split_id: account.split_id,
              store_id,
              state: 'active',
              role: 'payable',
              id: { not: accountId },
            },
          });
          const otherStillOpen = otherPayables.some((other: any) =>
            money(other.paid_snapshot)
              .plus(
                total(
                  payments.filter(
                    (p: any) => p.financial_account_id === other.id,
                  ),
                ),
              )
              .lt(money(other.grand_total)),
          );
          if (!otherStillOpen) {
            await this.orderFlow.assertSplitSourceSettleable(
              orderId,
              store_id,
              tx,
            );
          }
        }
        const payment = await tx.payments.create({
          data: {
            order_id: orderId,
            financial_account_id: accountId,
            financial_idempotency_key: key,
            customer_id: account.customer_id,
            amount,
            currency: order.currency,
            state: 'pending',
            store_payment_method_id: method.id,
            collected_by_user_id: user_id ?? null,
            bank_account_id: dto.bank_account_id ?? null,
            transaction_id: `FIN-${randomUUID()}`,
            gateway_response: {
              financial_request: {
                created_by_user_id: user_id,
                authorized_store_id: store_id,
                request_hash: requestHash,
                cash_session_id: cashSession ? cashSession.id : null,
                payment_reference: dto.payment_reference ?? null,
                amount_received: dto.amount_received ?? null,
                wompi_payment_method: dto.wompi_payment_method ?? null,
                return_url: dto.return_url ?? null,
                cancel_url: dto.cancel_url ?? null,
              },
            },
          },
        });
        return { payment, created: true, manual };
      })
      .catch((error: unknown) => {
        if (
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002' &&
          JSON.stringify(error.meta?.target ?? '').includes('idempotency')
        ) {
          this.reject(
            'La clave de pago ya se usó con otra cuenta o importe.',
            'SPLIT_IDEMPOTENCY_CONFLICT',
          );
        }
        throw error;
      });
    if (reserved.manual && reserved.payment.state === 'pending') {
      // This is staff acknowledgement of an off-platform collection, not an
      // invocation of Stripe for a terminal card or a bank API transfer.
      return this.confirm(orderId, accountId, reserved.payment.id, {
        payment_reference: dto.payment_reference,
      });
    }
    if (
      !reserved.manual &&
      reserved.payment.state === 'pending' &&
      !reserved.payment.gateway_reference
    ) {
      // Resume a crash before provider dispatch. A persisted reference means
      // outcome may be uncertain: only provider reconciliation can settle it.
      const dispatchKey = `financial-payment-dispatch:${store_id}:${reserved.payment.id}`;
      const owner = randomUUID();
      if (
        (await this.redis.set(dispatchKey, owner, 'PX', 120_000, 'NX')) === 'OK'
      ) {
        try {
          await this.gateway.processReservedPayment(reserved.payment.id);
        } finally {
          await this.redis.eval(
            "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
            1,
            dispatchKey,
            owner,
          );
        }
      }
    }
    const effectsPending = await this.reconcileAfterRegistered(
      reserved.payment.id,
    );
    return this.response(orderId, reserved.payment.id, effectsPending);
  }

  /**
   * Staff acknowledgement of an off-platform collection. The `sale` cash
   * movement is created in the SAME transaction that moves the payment to
   * `succeeded`, so a payment the cashier sees as approved can never lack its
   * movement (B01/B28). Lock order matches `closeSession`: cash session first,
   * then the source order.
   */
  async confirm(
    orderId: number,
    accountId: number,
    paymentId: number,
    dto: ConfirmSplitAccountPaymentDto,
  ) {
    const { store_id, user_id } = this.context();
    const cashSession = await this.resolveCashSessionForConfirm(
      orderId,
      accountId,
      paymentId,
      store_id,
      user_id,
    );
    const applied = await this.prisma.$transaction(async (tx: any) => {
      if (cashSession)
        await this.lockOpenCashSession(tx, cashSession.id, store_id);
      await this.lockedAccount(tx, orderId, accountId);
      const payment = await tx.payments.findFirst({
        where: {
          id: paymentId,
          order_id: orderId,
          financial_account_id: accountId,
        },
        include: {
          store_payment_method: { include: { system_payment_method: true } },
        },
      });
      if (!payment)
        throw new VendixHttpException(ErrorCodes.SPLIT_ORDER_NOT_FOUND);
      const method = payment.store_payment_method;
      if (
        method?.store_id !== store_id ||
        !isManualMethod(
          method.system_payment_method?.type,
          method.system_payment_method?.provider,
        )
      ) {
        this.reject(
          'Los pagos de pasarela solo se confirman mediante el proveedor.',
          'SPLIT_PAYMENT_METHOD',
        );
      }
      if (RECEIVED.includes(payment.state)) return false;
      if (payment.state !== 'pending')
        this.reject('El pago ya terminó y no puede confirmarse.');
      const claimed = await tx.payments.updateMany({
        where: { id: paymentId, state: 'pending' },
        data: {
          state: 'succeeded',
          paid_at: new Date(),
          updated_at: new Date(),
          gateway_reference: dto.payment_reference ?? null,
          ...(user_id ? { collected_by_user_id: user_id } : {}),
        },
      });
      // Lost the compare-and-set: another confirmation already owns the
      // transition and the movement.
      if (claimed.count !== 1) return false;
      if (cashSession) {
        await this.movements.recordSaleMovement(
          cashSession.id,
          {
            store_id,
            user_id: user_id!,
            amount: Number(payment.amount),
            payment_method: method.system_payment_method.type,
            order_id: orderId,
            payment_id: paymentId,
          },
          tx,
        );
      }
      return true;
    });
    const effectsPending = await this.reconcileAfterRegistered(paymentId);
    return {
      ...(await this.response(orderId, paymentId, effectsPending)),
      // Otro equipo ya lo había confirmado y sacó su ticket.
      ...(applied ? {} : { payment_confirmation_applied: false }),
    };
  }

  /**
   * The cash session that receives the `sale` is the operator's CURRENT open
   * one, never the one frozen when the payment was reserved (it may be closed
   * by now). With the register enabled and a counter method, no open session
   * rejects BEFORE the payment changes state.
   */
  private async resolveCashSessionForConfirm(
    orderId: number,
    accountId: number,
    paymentId: number,
    storeId: number,
    userId: number | undefined,
  ): Promise<{ id: number } | null> {
    const payment = await this.prisma.payments.findFirst({
      where: {
        id: paymentId,
        order_id: orderId,
        financial_account_id: accountId,
        orders: { store_id: storeId },
      },
      include: {
        store_payment_method: { include: { system_payment_method: true } },
      },
    });
    const system = payment?.store_payment_method?.system_payment_method;
    // Unknown, already settled or gateway payments: the transaction decides.
    if (!payment || payment.state !== 'pending' || !system) return null;
    if (!isManualMethod(system.type, system.provider)) return null;
    const registerSettings = ((await this.settings.getSettings()) as any)?.pos
      ?.cash_register;
    if (!registerSettings?.enabled) return null;
    if (!shouldRecordCashMovement(system.type, system.processing_mode))
      return null;
    if (!userId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    const session = await this.sessions.getActiveSession(userId);
    if (!session)
      throw new VendixHttpException(ErrorCodes.CASH_SESSION_REQUIRED_001);
    return { id: session.id };
  }

  /**
   * The money is already registered: a failure closing the effects (e.g. the
   * settle stock promotion) must NOT surface as an HTTP error that invites a
   * second charge. The payment keeps `financial_effects_recorded_at = null`,
   * the response carries `effects_pending: true` and `/split/reconcile` (or the
   * sweep job) retries. Resolves `true` when effects are still pending.
   */
  private async reconcileAfterRegistered(paymentId: number): Promise<boolean> {
    try {
      const closed = await this.reconcilePayment(paymentId);
      if (!closed)
        this.logger.error(
          `[split pay] payment=${paymentId} registered but effects pending: another reconciliation holds the lock`,
        );
      return !closed;
    } catch (err) {
      this.logger.error(
        `[split pay] payment=${paymentId} registered but effects pending: ${(err as Error).message}`,
        (err as Error).stack,
      );
      return true;
    }
  }

  /**
   * Also called by the financial-account webhook bridge after provider commit.
   * The cash movement is NOT created here: `confirm` writes it atomically with
   * the `succeeded` transition. Resolves `false` only when another worker holds
   * the effects lock (effects still pending), `true` otherwise.
   */
  async reconcilePayment(paymentId: number): Promise<boolean> {
    const { store_id, organization_id } = this.context();
    const lockKey = `financial-payment-effects:${store_id}:${paymentId}`;
    const lockOwner = randomUUID();
    if (
      (await this.redis.set(lockKey, lockOwner, 'PX', 120_000, 'NX')) !== 'OK'
    )
      return false;
    try {
      const payment = await this.prisma.payments.findFirst({
        where: {
          id: paymentId,
          financial_account_id: { not: null },
          orders: { store_id },
        },
        include: {
          store_payment_method: { include: { system_payment_method: true } },
        },
      });
      if (!payment || !RECEIVED.includes(payment.state)) return true;
      const method =
        payment.store_payment_method?.system_payment_method?.type ?? 'cash';
      const originalUser = (payment.gateway_response as any)?.financial_request
        ?.created_by_user_id;
      if (!Number.isInteger(originalUser) || originalUser <= 0)
        this.reject('El pago no tiene operador; requiere conciliación.');
      // Attribution must remain the authenticated creator, never whoever
      // happens to retry reconciliation or the unauthenticated webhook actor.
      const actor = await this.prisma.users.findFirst({
        where: { id: originalUser, organization_id },
        select: { id: true },
      });
      if (
        !actor ||
        (payment.gateway_response as any)?.financial_request
          ?.authorized_store_id !== store_id
      ) {
        this.reject(
          'El pago no conserva autorización del operador original para esta tienda.',
        );
      }
      const result = await this.prisma.$transaction(async (tx: any) => {
        const { order, account } = await this.lockedAccount(
          tx,
          payment.order_id,
          payment.financial_account_id!,
        );
        const payments = await tx.payments.findMany({
          where: { order_id: order.id, state: { in: RECEIVED } },
        });
        const paid = payments.reduce(
          (sum: Prisma.Decimal, p: any) => sum.plus(money(p.amount)),
          money(0),
        );
        await tx.orders.updateMany({
          where: { id: order.id, store_id },
          data: {
            total_paid: paid,
            remaining_balance: Prisma.Decimal.max(
              0,
              money(order.grand_total).minus(paid),
            ),
          },
        });
        const fresh = await tx.payments.findFirst({ where: { id: paymentId } });
        return {
          order,
          account,
          fullyPaid: paid.gte(money(order.grand_total)),
          recorded: !!fresh.financial_effects_recorded_at,
        };
      });
      if (result.recorded) return true;
      if (result.fullyPaid) {
        // Table projection and order promotion run OUTSIDE the money
        // transaction: a failure must never roll back the cash movement. Both
        // are attempted; the first error leaves the effects marker null so the
        // sweep retries them.
        let effectsError: unknown = null;
        try {
          await this.tableSessions.projectOrderPaymentToTableSession(
            payment.order_id,
            paymentId,
          );
        } catch (err) {
          effectsError = err;
          this.logger.error(
            `[split reconcile] table projection failed payment=${paymentId}: ${(err as Error).message}`,
          );
        }
        try {
          await this.orderFlow.settleFinancialSplitSource(
            payment.order_id,
            originalUser,
          );
        } catch (err) {
          effectsError ??= err;
          this.logger.error(
            `[split reconcile] order settle failed payment=${paymentId}: ${(err as Error).message}`,
          );
        }
        if (effectsError) throw effectsError;
      }
      // The financial accounting consumer loads this account's immutable
      // snapshot and allocates recognition under its own transaction/lock.
      // These are full account headers, NOT independently rounded payment shares.
      await this.events.emitAsync('payment.received', {
        payment_id: paymentId,
        financial_account_id: payment.financial_account_id,
        store_id,
        organization_id,
        order_id: payment.order_id,
        order_number: result.order.order_number,
        amount: Number(payment.amount),
        currency: payment.currency,
        payment_method: method,
        user_id: originalUser,
        subtotal_amount: Number(result.account.subtotal_amount),
        discount_amount: Number(result.account.discount_amount),
        tax_amount: Number(result.account.tax_amount),
        shipping_amount: Number(result.account.shipping_cost),
        tip_amount: Number(result.account.tip_amount),
        tax_breakdown: buildTaxBreakdown(
          result.account.lines.flatMap((line: any) => line.taxes),
        ),
        ...(result.account.customer
          ? {
              customer: {
                id: result.account.customer.id,
                name:
                  result.account.customer.legal_name ||
                  [
                    result.account.customer.first_name,
                    result.account.customer.last_name,
                  ]
                    .filter(Boolean)
                    .join(' '),
                tax_id: result.account.customer.document_number ?? undefined,
              },
            }
          : {}),
      });
      // The row is the durable pending-effects marker. If emission fails, it
      // remains null and a retry reconciles the same payment, never recharges it.
      await (this.prisma as any).payments.updateMany({
        where: { id: paymentId, financial_effects_recorded_at: null },
        data: { financial_effects_recorded_at: new Date() },
      });
      return true;
    } finally {
      await this.redis.eval(
        "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
        1,
        lockKey,
        lockOwner,
      );
    }
  }

  async reconcileReceivedForOrder(orderId: number): Promise<void> {
    const { store_id } = this.context();
    const payments = await this.prisma.payments.findMany({
      where: {
        order_id: orderId,
        orders: { store_id },
        financial_account_id: { not: null },
        state: { in: ['succeeded', 'captured'] },
        financial_effects_recorded_at: null,
      },
      orderBy: { id: 'asc' },
      select: { id: true },
    });
    for (const payment of payments) await this.reconcilePayment(payment.id);
  }

  private async response(
    orderId: number,
    paymentId: number,
    effectsPending = false,
  ) {
    const payment = await this.prisma.payments.findFirst({
      where: {
        id: paymentId,
        order_id: orderId,
        orders: { store_id: this.context().store_id },
      },
      select: { id: true, amount: true, state: true, gateway_response: true },
    });
    const gatewayResponse = payment?.gateway_response as any;
    return {
      payment: {
        id: payment?.id,
        amount: String(payment?.amount),
        state: payment?.state,
        nextAction: gatewayResponse?.nextAction ?? null,
      },
      split: await this.splitOrders.getSplit(orderId),
      ...(effectsPending ? { effects_pending: true } : {}),
    };
  }
}
