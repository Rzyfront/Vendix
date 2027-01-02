import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { MovementsService } from '../cash-registers/movements/movements.service';
import { SessionsService } from '../cash-registers/sessions/sessions.service';
import { lockOrderLifecycle } from '../orders/order-flow/order-lifecycle-lock.util';
import { keepsOwingInterest } from '../orders/shared/credit-interest-return.util';
import { isEmptiedOrder } from '../orders/shared/emptied-order.util';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import {
  CREDIT_ONLINE_PENDING_STATES,
  fromCents,
  pendingCreditOnlineCents,
  toCents,
} from '../payments/utils/credit-payment-legs.util';
import { givenBackCents } from '../payments/utils/order-balance-sync.util';
import { ArQueryDto } from './dto/ar-query.dto';
import { RegisterArPaymentInput } from './dto/register-ar-payment.dto';
import { arCustomerSelect, projectArCustomer } from './utils/ar-customer.projection';
import { customerDisplayName } from '../../../common/helpers/customer-display-name.helper';

/** u3-21 — debtor fields the abono's journal entry carries as third party. */
const AR_PAYMENT_CUSTOMER_SELECT = {
  first_name: true,
  last_name: true,
  legal_name: true,
  document_number: true,
} satisfies Prisma.usersSelect;

/**
 * QUI-979 — marca de la fila de `ar_payments` que asienta la cuota inicial de
 * una venta a crédito. Ese dinero ya entró como venta POS: la cartera lo lleva
 * en su historial (abonado / saldo), pero NO es un cobro de cartera, y el KPI
 * "cobrado este mes" del dashboard lo excluye por esta marca.
 */
export const AR_INITIAL_PAYMENT_REFERENCE = 'CREDIT_SALE_INITIAL_PAYMENT';

/**
 * Candado de una CxC: abonos, castigos y el deshacer del importador lo toman
 * antes de leerla, porque la leen sin bloquear la fila.
 */
export const lockArPayments = (tx: Prisma.TransactionClient, ar_id: number) =>
  tx.$executeRawUnsafe('SELECT pg_advisory_xact_lock(hashtext($1))', `ar_payment:${ar_id}`);

@Injectable()
export class AccountsReceivableService {
  private readonly logger = new Logger(AccountsReceivableService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly event_emitter: EventEmitter2,
    private readonly movements: MovementsService,
    private readonly sessions: SessionsService,
  ) {}

  // ─── LIST ──────────────────────────────────────────────────
  async findAll(query: ArQueryDto) {
    const {
      page = 1,
      limit = 20,
      status,
      customer_id,
      search,
      date_from,
      date_to,
      sort_by = 'due_date',
      sort_order = 'asc',
    } = query;

    const where: any = {};

    if (status) where.status = status;
    if (customer_id) where.customer_id = customer_id;

    if (search) {
      where.OR = [
        { document_number: { contains: search, mode: 'insensitive' } },
        {
          customer: {
            first_name: { contains: search, mode: 'insensitive' },
          },
        },
        {
          customer: {
            last_name: { contains: search, mode: 'insensitive' },
          },
        },
        // QUI-1113: clientes jurídicos (razón social) y búsqueda por documento.
        { customer: { legal_name: { contains: search, mode: 'insensitive' } } },
        { customer: { document_number: { contains: search, mode: 'insensitive' } } },
      ];
    }

    if (date_from || date_to) {
      where.due_date = {};
      if (date_from) where.due_date.gte = new Date(date_from);
      if (date_to) where.due_date.lte = new Date(date_to);
    }

    const [raw_data, total] = await Promise.all([
      this.prisma.accounts_receivable.findMany({
        where,
        include: {
          customer: { select: arCustomerSelect() },
          ar_payments: {
            orderBy: { payment_date: 'desc' },
          },
          payment_agreements: {
            where: { state: 'active' },
          },
        },
        skip: (page - 1) * limit,
        take: limit,
        orderBy: { [sort_by]: sort_order },
      }),
      this.prisma.accounts_receivable.count({ where }),
    ]);

    const given_back = await this.givenBack(raw_data.flatMap((r) => r.ar_payments ?? []));
    const data = raw_data.map((r) => ({
      ...r,
      ar_payments: r.ar_payments?.map(given_back),
      customer: projectArCustomer(r.customer),
    }));

    return {
      data,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  // ─── DETAIL ────────────────────────────────────────────────
  async findOne(id: number) {
    const ar = await this.prisma.accounts_receivable.findFirst({
      where: { id },
      include: {
        customer: { select: arCustomerSelect() },
        ar_payments: {
          orderBy: { payment_date: 'desc' },
        },
        payment_agreements: {
          include: {
            agreement_installments: {
              orderBy: { installment_number: 'asc' },
            },
          },
        },
      },
    });

    if (!ar) {
      throw new NotFoundException(`Cuenta por cobrar #${id} no encontrada`);
    }

    let order_installments: any[] = [];
    if (
      ar.source_id &&
      (ar.source_type === 'credit_sale' || ar.source_type === 'order')
    ) {
      order_installments = await this.prisma.order_installments.findMany({
        where: { order_id: ar.source_id },
        orderBy: { installment_number: 'asc' },
      });
    }

    const given_back = await this.givenBack(ar.ar_payments ?? []);
    return {
      ...ar,
      ar_payments: ar.ar_payments?.map(given_back),
      order_installments,
      customer: projectArCustomer(ar.customer),
    };
  }

  /**
   * QUI-1397 — cuánto de cada abono se devolvió sin que volviera el producto. Sin ese
   * dato, la lista de abonos no suma lo pagado de la cuenta.
   */
  private async givenBack(abonos: ReadonlyArray<{ payment_id: number | null }>) {
    const ids = [...new Set(abonos.flatMap((row) => row.payment_id ?? []))];
    const payments = ids.length
      ? await this.prisma.payments.findMany({
          where: { id: { in: ids } },
          select: { id: true, gateway_response: true },
        })
      : [];
    const left = new Map<number, number>(
      payments.map((row: { id: number; gateway_response: unknown }) => [row.id, givenBackCents(row)]),
    );
    return <T extends { payment_id: number | null; amount: unknown }>(abono: T) => {
      const pending = left.get(abono.payment_id ?? 0) ?? 0;
      const cents = Math.min(pending, toCents(abono.amount));
      if (cents <= 0) return abono;
      left.set(abono.payment_id!, pending - cents);
      return { ...abono, given_back_amount: fromCents(cents) };
    };
  }

  // ─── DASHBOARD ─────────────────────────────────────────────
  async getDashboard() {
    const now = new Date();
    const start_of_month = new Date(now.getFullYear(), now.getMonth(), 1);
    const seven_days_ahead = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

    const [total_pending, total_overdue, due_soon, collected_month] =
      await Promise.all([
        this.prisma.accounts_receivable.aggregate({
          where: { status: { in: ['open', 'partial'] } },
          _sum: { balance: true },
          _count: true,
        }),
        this.prisma.accounts_receivable.aggregate({
          where: { status: 'overdue' },
          _sum: { balance: true },
          _count: true,
        }),
        this.prisma.accounts_receivable.aggregate({
          where: {
            status: { in: ['open', 'partial'] },
            due_date: { gte: now, lte: seven_days_ahead },
          },
          _sum: { balance: true },
          _count: true,
        }),
        this.prisma.ar_payments.aggregate({
          where: {
            payment_date: { gte: start_of_month },
            // QUI-979 — la cuota inicial no es un cobro de cartera (ver
            // AR_INITIAL_PAYMENT_REFERENCE). `OR` con `null` explícito: un
            // `NOT reference = X` descartaría también las filas sin referencia.
            OR: [
              { reference: null },
              { reference: { not: AR_INITIAL_PAYMENT_REFERENCE } },
            ],
          },
          _sum: { amount: true },
        }),
      ]);

    return {
      total_pending: {
        amount: Number(total_pending._sum.balance || 0),
        count: total_pending._count,
      },
      total_overdue: {
        amount: Number(total_overdue._sum.balance || 0),
        count: total_overdue._count,
      },
      due_soon: {
        amount: Number(due_soon._sum.balance || 0),
        count: due_soon._count,
      },
      collected_this_month: Number(collected_month._sum.amount || 0),
    };
  }

  // ─── REGISTER PAYMENT ──────────────────────────────────────
  async registerPayment(
    ar_id: number,
    dto: RegisterArPaymentInput,
    user_id: number,
  ) {
    const ar = await this.prisma.accounts_receivable.findFirst({
      where: { id: ar_id },
      // u3-21 — snapshot of the debtor for the abono's journal entry (third
      // party name and NIT on the receivable line).
      include: { customer: { select: AR_PAYMENT_CUSTOMER_SELECT } },
    });

    if (!ar) {
      throw new NotFoundException(`Cuenta por cobrar #${ar_id} no encontrada`);
    }

    // QUI-893 — gate único de caja antes de la tx: un abono manual (sin
    // `payment_id`) es dinero que recibe este usuario, en cualquier método.
    // El abono ligado a un cobro POS ya pasó por el gate de ese cobro.
    if (!dto.payment_id) {
      await this.sessions.assertSessionForSales(user_id);
    }

    const result = await this.prisma.$transaction((tx: Prisma.TransactionClient) =>
      this.registerPaymentInTx(tx, ar, dto, user_id),
    );

    // u3-21 (Q23 = B) — only a manual abono gets its journal entry here, after
    // the commit. With `payment_id` its payment lane already posted it; with
    // `already_received` (a surplus applied to Cartera, QUI-1360) the money had
    // already come in and `credit_surplus.applied` posts it. Never inside
    // `registerPaymentInTx`: the receivable would be credited twice (PERLA-C2).
    if (!dto.payment_id && !dto.already_received) {
      this.emitArPaymentRegistered(ar, result.payment, user_id);
    }

    // A manual abono (no POS payment) that settles a credit sale completes the
    // credit. With `payment_id` the POS lane (`registerCreditPayment`) owns the
    // event, so it is never emitted twice.
    if (
      !dto.payment_id &&
      result.ar.status === 'paid' &&
      ar.source_id &&
      (ar.source_type === 'credit_sale' || ar.source_type === 'order')
    ) {
      await this.emitCreditCompleted(ar.store_id, ar.source_id);
    }

    return result;
  }

  /**
   * Abono dentro de la transacción de quien llama, con todos sus bloqueos y
   * validaciones: cartera, cuotas y orden bajan juntas. No pide caja abierta ni
   * avisa `credit.completed`: eso es de quien llama, después de confirmar.
   */
  async registerPaymentInTx(
    tx: Prisma.TransactionClient,
    ar: { id: number; store_id: number; source_id: number | null; source_type: string | null },
    dto: RegisterArPaymentInput,
    user_id: number,
  ) {
    const ar_id = ar.id;
    // OrderFlow cancellation takes this lock first. Match that order before
    // taking the AR lock, then re-read both records under serialization.
    if (ar.source_id && (ar.source_type === 'credit_sale' || ar.source_type === 'order')) {
      const order = await lockOrderLifecycle(tx, ar.source_id, ar.store_id);
      if (order.state === 'cancelled') {
        throw new BadRequestException('No se puede abonar una orden cancelada');
      }
      // El aviso de un pago ya registrado sí baja la cartera: entró antes.
      // QUI-1398 — devolvió los productos, pero la tienda decidió que siga debiendo los
      // intereses: Cartera es donde los paga.
      const owes_interest =
        order.state === 'refunded' &&
        !dto.payment_id &&
        (await keepsOwingInterest(tx, ar.source_id));
      if (order.state === 'refunded' && !dto.payment_id && !owes_interest) {
        throw new BadRequestException('No se puede abonar una orden reembolsada');
      }
      // QUI-1311 — sin ítems activos la deuda se anula al cancelar la orden. Un
      // abono con `payment_id` ya entró a la orden: Cartera solo lo refleja.
      const order_items = await tx.order_items.findMany({
        where: { order_id: ar.source_id },
        select: { cancelled_at: true, quantity: true, refunded_qty: true },
      });
      if (
        !dto.payment_id &&
        !owes_interest &&
        isEmptiedOrder({ state: order.state, order_items })
      ) {
        throw new VendixHttpException(ErrorCodes.ORD_EMPTIED_NO_ITEMS_001);
      }
      // QUI-1287: el aviso del cobro llega después de guardarlo. Si en ese
      // momento ya lo anularon, no puede bajar la cartera.
      if (dto.payment_id) {
        const source = await tx.payments.findFirst({
          where: { id: dto.payment_id, order_id: ar.source_id },
          select: { state: true },
        });
        if (source?.state === 'cancelled') {
          throw new BadRequestException('El pago ya fue anulado');
        }
      }
    }

    await lockArPayments(tx, ar_id);

    const currentAr = await tx.accounts_receivable.findFirst({
      where: { id: ar_id, store_id: ar.store_id },
    });
    if (!currentAr) {
      throw new NotFoundException(`Cuenta por cobrar #${ar_id} no encontrada`);
    }
    // Antes que el saldo: una cancelada queda en 0 y lo que falla es su estado.
    if (currentAr.status === 'cancelled') {
      throw new ConflictException(
        'No se puede registrar un pago en una cuenta cancelada: no tiene saldo por cobrar',
      );
    }
    const current_balance = Number(currentAr.balance);
    if (dto.amount > current_balance) {
      throw new BadRequestException(
        `El monto del pago ($${dto.amount}) excede el saldo pendiente ($${current_balance})`,
      );
    }
    if (['paid', 'written_off'].includes(currentAr.status)) {
      throw new BadRequestException(
        `No se puede registrar un pago en una cuenta con estado "${currentAr.status}"`,
      );
    }

    // QUI-1287: un abono en línea por confirmar ya tiene apartado su monto.
    if (
      !dto.payment_id &&
      currentAr.source_id &&
      (currentAr.source_type === 'credit_sale' || currentAr.source_type === 'order')
    ) {
      const pending = pendingCreditOnlineCents(
        await tx.payments.findMany({
          where: {
            order_id: currentAr.source_id,
            state: { in: [...CREDIT_ONLINE_PENDING_STATES] },
          },
          select: { state: true, amount: true, gateway_response: true },
        }),
      );
      if (pending > 0 && toCents(dto.amount) > toCents(current_balance) - pending) {
        throw new BadRequestException(
          `Hay un pago en línea por confirmar de $${fromCents(pending).toLocaleString('es-CO', { maximumFractionDigits: 2 })}: el abono supera el saldo disponible.`,
        );
      }
    }

    // 1. Create ar_payment record
    const payment = await tx.ar_payments.create({
      data: {
        accounts_receivable_id: ar_id,
        payment_id: dto.payment_id || null,
        amount: dto.amount,
        payment_date: new Date(),
        payment_method: dto.payment_method || null,
        reference: dto.reference || null,
        notes: dto.notes || null,
        created_by: user_id,
      },
    });

    // B04: un abono en efectivo sin `payment_id` no pasó por el POS (que ya
    // dejó su `sale`): entra al cajón de quien lo recibe, en esta misma tx.
    if (!dto.payment_id && !dto.already_received) {
      await this.movements.recordModuleCashMovement(tx, {
        store_id: ar.store_id,
        user_id,
        direction: 'in',
        amount: dto.amount,
        payment_method: dto.payment_method,
        source_type: 'ar_payment',
        source_id: payment.id,
        reference: `Abono CxC #${ar_id}`,
        notes: dto.reference || undefined,
      });
    }

    // 2. Calculate new balance
    const new_paid = Number(currentAr.paid_amount) + dto.amount;
    const new_balance = Number(currentAr.original_amount) - new_paid - Number(currentAr.cancelled_amount);
    const new_status = new_balance <= 0 ? 'paid' : 'partial';

    // 3. Find next pending installment due date if installments exist
    let nextDueDate: Date | undefined;
    if (
      currentAr.source_id &&
      (currentAr.source_type === 'credit_sale' || currentAr.source_type === 'order')
    ) {
      if (!dto.payment_id) {
        let rem = dto.amount;
        const pendingInsts = await tx.order_installments.findMany({
          where: {
            order_id: currentAr.source_id,
            state: { in: ['pending', 'partial', 'overdue'] },
          },
          orderBy: { installment_number: 'asc' },
        });
        for (const inst of pendingInsts) {
          if (rem <= 0.01) break;
          const payable = Math.min(rem, Number(inst.remaining_balance));
          const newPaid = Number(inst.amount_paid) + payable;
          const newBal = Number(inst.remaining_balance) - payable;
          await tx.order_installments.update({
            where: { id: inst.id },
            data: {
              amount_paid: Math.round(newPaid * 100) / 100,
              remaining_balance: Math.round(Math.max(newBal, 0) * 100) / 100,
              state:
                newBal <= 0.01
                  ? 'paid'
                  : inst.state === 'overdue'
                    ? 'overdue'
                    : 'partial',
              paid_at: newBal <= 0.01 ? new Date() : null,
            },
          });
          rem -= payable;
        }
        // QUI-979: el abono de CxC también mueve el ledger de la orden
        // (`total_paid`/`remaining_balance`). Antes solo lo hacían la
        // venta y los abonos de caja (`registerCreditPayment`): tras un
        // abono fraccionado desde CxC, el POS validaba contra un saldo
        // viejo (permitía sobrepagar) y el tiquete imprimía ese saldo
        // viejo. Misma condición que las cuotas: con `payment_id` el
        // carril POS ya escribió la orden y no se duplica. (Este bloque ya
        // vive dentro del chequeo `source credit_sale/order` de arriba.)
        const linked = await tx.orders.findFirst({
          where: { id: currentAr.source_id, store_id: ar.store_id },
          select: { total_paid: true, remaining_balance: true },
        });
        if (linked) {
          await tx.orders.update({
            where: { id: currentAr.source_id },
            data: {
              total_paid:
                Math.round((Number(linked.total_paid) + dto.amount) * 100) /
                100,
              remaining_balance: Math.max(
                Math.round(
                  (Number(linked.remaining_balance) - dto.amount) * 100,
                ) / 100,
                0,
              ),
            },
          });
        }
      }

      const nextOrderInst = await tx.order_installments.findFirst({
        where: {
          order_id: currentAr.source_id,
          state: { in: ['pending', 'partial', 'overdue'] },
        },
        orderBy: { installment_number: 'asc' },
      });
      if (nextOrderInst) {
        nextDueDate = nextOrderInst.due_date;
      }
    }

    const nextAgreementInst = await tx.agreement_installments.findFirst({
      where: {
        payment_agreement: { accounts_receivable_id: ar_id },
        state: { not: 'paid' },
      },
      orderBy: { installment_number: 'asc' },
    });
    if (nextAgreementInst) {
      nextDueDate = nextAgreementInst.due_date;
    }

    // 4. Update AR
    const updated_ar = await tx.accounts_receivable.update({
      where: { id: ar_id, store_id: ar.store_id },
      data: {
        paid_amount: new_paid,
        balance: Math.max(new_balance, 0),
        status: new_status,
        last_payment_date: new Date(),
        ...(nextDueDate ? { due_date: nextDueDate } : {}),
      },
    });

    return { payment, ar: updated_ar };
  }

  /**
   * `ar.payment_registered` after the commit (same pattern as
   * `ap.payment_registered`). The accounting listener posts DR cash/bank /
   * CR receivable. Never throws: the abono is already saved.
   */
  private emitArPaymentRegistered(
    ar: {
      id: number;
      store_id: number;
      organization_id: number;
      customer_id: number;
      source_type: string;
      source_id: number | null;
      document_number: string | null;
      customer?: Prisma.usersGetPayload<{ select: typeof AR_PAYMENT_CUSTOMER_SELECT }> | null;
    },
    payment: {
      id: number;
      amount: Prisma.Decimal | number;
      payment_method: string | null;
      payment_date: Date;
    },
    user_id: number,
  ): void {
    try {
      this.event_emitter.emit('ar.payment_registered', {
        ar_id: ar.id,
        ar_payment_id: payment.id,
        organization_id: ar.organization_id,
        store_id: ar.store_id,
        customer_id: ar.customer_id,
        // Same snapshot shape as `ar.written_off` / `credit_sale.created`: the
        // engine never looks the third party up, it writes what the event carries.
        customer: {
          id: ar.customer_id,
          name: customerDisplayName(ar.customer) || undefined,
          tax_id: ar.customer?.document_number?.trim() || undefined,
        },
        amount: Number(payment.amount),
        payment_method: payment.payment_method,
        payment_date: payment.payment_date,
        source_type: ar.source_type,
        source_id: ar.source_id,
        document_number: ar.document_number,
        user_id,
      });
    } catch (error) {
      this.logger.warn(
        `ar.payment_registered not emitted for AR #${ar.id} payment #${payment.id}: ${(error as Error).message}`,
      );
    }
  }

  /** `credit.completed` for a credit sale paid in full from Cuentas por Cobrar. Never throws. */
  async emitCreditCompleted(store_id: number, order_id: number): Promise<void> {
    try {
      const order = await this.prisma.orders.findFirst({
        where: { id: order_id, store_id },
        select: { order_number: true, customer_id: true },
      });
      this.event_emitter.emit('credit.completed', {
        store_id,
        credit_id: order_id,
        credit_number: order?.order_number ?? null,
        customer_id: order?.customer_id ?? null,
        order_id,
      });
    } catch (error) {
      this.logger.warn(`credit.completed not emitted for order ${order_id}: ${(error as Error).message}`);
    }
  }

  // ─── WRITE OFF ─────────────────────────────────────────────
  /**
   * `reason` (opcional, aditivo · FV4): el motivo queda en las notas de la
   * cuenta y en el evento. La pantalla no lo envía y su nota no cambia.
   */
  async writeOff(ar_id: number, user_id: number, reason?: string) {
    const ar = await this.prisma.accounts_receivable.findFirst({
      where: { id: ar_id },
    });

    if (!ar) {
      throw new NotFoundException(`Cuenta por cobrar #${ar_id} no encontrada`);
    }

    // QUI-1287: un abono o una condonación pueden llegar al mismo tiempo. Mismos
    // bloqueos que `registerPayment`: se castiga el saldo releído, una sola vez.
    const { updated, written_off_balance } = await this.prisma.$transaction(
      async (tx: Prisma.TransactionClient) => {
        if (ar.source_id && (ar.source_type === 'credit_sale' || ar.source_type === 'order')) {
          await lockOrderLifecycle(tx, ar.source_id, ar.store_id);
        }
        await lockArPayments(tx, ar_id);
        const current = await tx.accounts_receivable.findFirst({
          where: { id: ar_id, store_id: ar.store_id },
        });
        if (!current) {
          throw new NotFoundException(`Cuenta por cobrar #${ar_id} no encontrada`);
        }
        if (current.status === 'paid') {
          throw new BadRequestException(
            'No se puede castigar una cuenta ya pagada',
          );
        }
        if (current.status === 'written_off') {
          throw new BadRequestException('Esta cuenta ya fue castigada');
        }
        // QUI-1361 — castigada, «Reactivar» ya no le devolvería la deuda.
        if (current.status === 'cancelled') {
          throw new ConflictException(
            'No se puede castigar una cuenta cancelada: no tiene saldo por cobrar',
          );
        }
        const row = await tx.accounts_receivable.update({
          where: { id: ar_id },
          data: {
            status: 'written_off',
            notes:
              `${current.notes || ''}\n[Castigada por usuario #${user_id} el ${new Date().toISOString()}]${reason?.trim() ? ` Motivo: ${reason.trim()}` : ''}`.trim(),
          },
        });
        return { updated: row, written_off_balance: Number(current.balance) };
      },
    );

    // Emit event for auto-entry (accounting)
    this.event_emitter.emit('ar.written_off', {
      ar_id: ar.id,
      store_id: ar.store_id,
      organization_id: ar.organization_id,
      customer_id: ar.customer_id,
      amount: written_off_balance,
      document_number: ar.document_number,
      user_id,
      ...(reason?.trim() ? { reason: reason.trim() } : {}),
    });

    return updated;
  }

  // ─── CREATE FROM EVENT ─────────────────────────────────────
  /** Async credit-sale writer; cancellation and creation share the order lock. */
  async createCreditSaleFromEvent(data: {
    order_id: number;
    total_amount: number;
    store_id?: number;
    due_date?: Date;
  }) {
    if (!data.order_id) return null;
    // The event is not tenant authority. Resolve the order through the scoped
    // service before passing its store id to the raw lifecycle lock.
    const scopedOrder = await this.prisma.orders.findFirst({
      where: { id: data.order_id, ...(data.store_id ? { store_id: data.store_id } : {}) },
      select: { id: true, store_id: true },
    });
    // QUI-540: estos `null` eran silenciosos y escondieron el bug del emit
    // pre-commit (el listener no veía la orden sin commitear). Con warn el
    // soporte puede pivotar del reporte vacío al motivo exacto.
    if (!scopedOrder) {
      this.logger.warn(
        `Skipping AR for credit_sale order #${data.order_id}: order not visible (rolled back, wrong store, or emitted before commit)`,
      );
      return null;
    }

    return this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      const locked = await lockOrderLifecycle(tx, scopedOrder.id, scopedOrder.store_id);
      if (locked.state === 'cancelled') {
        this.logger.debug(
          `Skipping AR for credit_sale order #${scopedOrder.id}: order cancelled before the lock`,
        );
        return null;
      }

      const order = await tx.orders.findFirst({
        where: { id: scopedOrder.id, store_id: scopedOrder.store_id },
        select: {
          customer_id: true,
          order_number: true,
          grand_total: true,
          total_paid: true,
          remaining_balance: true,
          total_with_interest: true,
          stores: { select: { organization_id: true } },
        },
      });
      if (!order?.customer_id || !order.stores?.organization_id) {
        this.logger.warn(
          `Skipping AR for credit_sale order #${scopedOrder.id}: missing customer (${order?.customer_id ?? 'null'}) or organization (${order?.stores?.organization_id ?? 'null'})`,
        );
        return null;
      }

      // No unique index exists for AR source identity. The order lock makes
      // this check + insert idempotent against concurrent event deliveries.
      const existing = await tx.accounts_receivable.findFirst({
        where: {
          store_id: scopedOrder.store_id,
          source_id: scopedOrder.id,
          source_type: { in: ['credit_sale', 'order'] },
        },
      });
      if (existing) return existing;

      const firstInstallment = data.due_date ? null : await tx.order_installments.findFirst({
        where: { order_id: scopedOrder.id },
        orderBy: { installment_number: 'asc' },
        select: { due_date: true },
      });
      // QUI-979: la CxC nace de la obligación REAL, no del grand_total
      // crudo. Invariante para TODO emisor (POS, check-out de hotel,
      // facturación one-shot): `original_amount = paid_amount + balance`.
      // La cuota inicial sale SOLO de los pagos marcados con
      // `metadata.is_initial_credit_payment` (los escribe el POS); un anticipo
      // de folio u otro pago `succeeded` sin marca ya está descontado del
      // `remaining_balance` y NO es parte de la CxC (si no, abonar el saldo
      // la cerraría con deuda viva). En el POS
      // `inicial + remaining_balance = total_with_interest`.
      const succeeded = await tx.payments.findMany({
        where: { order_id: scopedOrder.id, state: 'succeeded' },
        select: {
          id: true,
          amount: true,
          paid_at: true,
          gateway_response: true,
          store_payment_method: {
            select: {
              display_name: true,
              system_payment_method: { select: { display_name: true } },
            },
          },
        },
        orderBy: { id: 'asc' },
      });
      const isInitial = (row: (typeof succeeded)[number]): boolean => {
        const gateway = row.gateway_response;
        if (!gateway || typeof gateway !== 'object' || Array.isArray(gateway)) {
          return false;
        }
        const metadata = (gateway as Prisma.JsonObject).metadata;
        return (
          !!metadata &&
          typeof metadata === 'object' &&
          !Array.isArray(metadata) &&
          (metadata as Prisma.JsonObject).is_initial_credit_payment === true
        );
      };
      const round2 = (n: number) => Math.round(n * 100) / 100;
      const initialRows = succeeded.filter(isInitial);
      const initialPaid = round2(
        initialRows.reduce((sum, row) => sum + Number(row.amount), 0),
      );
      const openingBalance = Math.max(
        Number(order.remaining_balance ?? data.total_amount ?? order.grand_total ?? 0),
        0,
      );
      const obligation = round2(initialPaid + openingBalance);
      const created = await tx.accounts_receivable.create({
        data: {
          store_id: scopedOrder.store_id,
          organization_id: order.stores.organization_id,
          customer_id: order.customer_id,
          source_type: 'credit_sale',
          source_id: scopedOrder.id,
          document_number: order.order_number,
          original_amount: obligation,
          paid_amount: initialPaid,
          balance: openingBalance,
          currency: 'COP',
          issue_date: new Date(),
          due_date: data.due_date ?? firstInstallment?.due_date ?? new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
          status: 'open',
          days_overdue: 0,
        },
      });
      // La cuota inicial también deja su rastro en el historial (`paid_amount`
      // sin fila huérfana): una fila por pago marcado, enlazada al pago POS
      // (`payment_id`) para que el historial del tiquete no la duplique (ese
      // carril excluye las filas con `payment_id` del tramo CxC).
      for (const row of initialRows) {
        const method =
          row.store_payment_method?.display_name?.trim() ||
          row.store_payment_method?.system_payment_method?.display_name?.trim() ||
          'Cuota inicial';
        await tx.ar_payments.create({
          data: {
            accounts_receivable_id: created.id,
            payment_id: row.id,
            amount: Number(row.amount),
            payment_date: row.paid_at ?? new Date(),
            payment_method: method,
            reference: AR_INITIAL_PAYMENT_REFERENCE,
            notes: 'Cuota inicial de la venta a crédito',
          },
        });
      }
      return created;
    });
  }

  async createFromEvent(data: {
    customer_id: number;
    source_type: string;
    source_id: number;
    document_number?: string;
    original_amount: number;
    currency?: string;
    /** Fecha del documento; sin ella, hoy. */
    issue_date?: Date;
    due_date?: Date;
    notes?: string;
    organization_id: number;
    store_id: number;
  }, tx?: Prisma.TransactionClient) {
    const due_date =
      data.due_date || new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

    // Con `tx` el alcance lo ponen los ids que trae `data`.
    return (tx ?? this.prisma).accounts_receivable.create({
      data: {
        store_id: data.store_id,
        organization_id: data.organization_id,
        customer_id: data.customer_id,
        source_type: data.source_type,
        source_id: data.source_id,
        document_number: data.document_number || null,
        original_amount: data.original_amount,
        paid_amount: 0,
        balance: data.original_amount,
        currency: data.currency || 'COP',
        issue_date: data.issue_date ?? new Date(),
        due_date,
        status: 'open',
        days_overdue: 0,
        notes: data.notes || null,
      },
    });
  }
}
