import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Optional,
} from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../common/context/request-context.service';
import { withPurchaseOrderNumber } from './utils/ap-source-number.util';
import { apDueWindow } from './utils/ap-due-window.util';
import {
  dueAfterDays,
  linkPoSchedulesToAp,
  PurchaseDueTerms,
  refreshInstallmentDueDate,
} from './utils/ap-due-date.util';
import {
  findOrderPayable,
  orderPaymentStatus,
  writtenOffForOrder,
} from './utils/ap-order-payable.util';
import { PURCHASE_DISCOUNT_METHODS } from './utils/ap-purchase-discount.util';
import { pendingInstallments, sumInstallments } from './utils/ap-pending-installments.util';
import { ApQueryDto } from './dto/ap-query.dto';
import { RegisterApPaymentDto } from './dto/register-ap-payment.dto';
import { recordTriggerEvent } from '../workflows/engine/workflow-trigger.outbox';
import {
  consumeApproval,
  enforceApproval,
  operationIsGoverned,
} from '../workflows/gates/approval-gate';
import { lockPurchaseOrderRow } from '../orders/purchase-orders/purchase-order-row-lock';
import {
  applyPaymentToPoSchedulesInTx,
  PO_SCHEDULE_PENDING_STATUSES,
  syncApSchedulesFromPoInTx,
} from '../orders/purchase-orders/purchase-order-schedule-payment';
import { toCents } from '../orders/purchase-orders/purchase-order-schedule-allocation';
import {
  LateWithholdingService,
  LatePaymentDeduction,
} from '../withholding-tax/late-withholding.service';

@Injectable()
export class AccountsPayableService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly event_emitter: EventEmitter2,
    // R9 · DT-76 — el pago de la CxP de una compra también descuenta su
    // retención tardía. Opcional por los specs que construyen con `new`.
    @Optional()
    private readonly lateWithholding?: LateWithholdingService,
  ) {}

  // ─── LIST ──────────────────────────────────────────────────
  async findAll(query: ApQueryDto) {
    const {
      page = 1,
      limit = 20,
      status,
      supplier_id,
      priority,
      search,
      date_from,
      date_to,
      sort_by = 'due_date',
      sort_order = 'asc',
    } = query;

    const where: any = {};

    if (status) where.status = status;
    if (supplier_id) where.supplier_id = supplier_id;
    if (priority) where.priority = priority;

    if (search) {
      where.OR = [
        { document_number: { contains: search, mode: 'insensitive' } },
        {
          supplier: {
            name: { contains: search, mode: 'insensitive' },
          },
        },
      ];
      // La lista muestra el número de la orden cuando la cuenta no guarda uno:
      // también se debe poder buscar por él.
      const organization_id = RequestContextService.getOrganizationId();
      if (organization_id) {
        const orders = await this.prisma.withoutScope().purchase_orders.findMany({
          where: {
            organization_id,
            order_number: { contains: search, mode: 'insensitive' },
          },
          select: { id: true },
          orderBy: { id: 'desc' },
          take: 1000,
        });
        if (orders.length > 0) {
          where.OR.push({
            source_type: 'purchase_order',
            source_id: { in: orders.map((o) => o.id) },
          });
        }
      }
    }

    if (date_from || date_to) {
      where.due_date = {};
      if (date_from) where.due_date.gte = new Date(date_from);
      if (date_to) where.due_date.lte = new Date(date_to);
    }

    const [rows, total] = await Promise.all([
      this.prisma.accounts_payable.findMany({
        where,
        include: {
          supplier: {
            select: { id: true, name: true, tax_id: true, phone: true },
          },
          ap_payments: {
            orderBy: { payment_date: 'desc' },
          },
          ap_payment_schedules: {
            where: { status: 'scheduled' },
            orderBy: { scheduled_date: 'asc' },
          },
        },
        skip: (page - 1) * limit,
        take: limit,
        orderBy: { [sort_by]: sort_order },
      }),
      this.prisma.accounts_payable.count({ where }),
    ]);

    return {
      data: await withPurchaseOrderNumber<(typeof rows)[number]>(this.prisma, rows),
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
    const ap = await this.prisma.accounts_payable.findFirst({
      where: { id },
      include: {
        supplier: {
          select: {
            id: true,
            name: true,
            tax_id: true,
            email: true,
            phone: true,
            bank_name: true,
            bank_account_number: true,
            bank_account_type: true,
          },
        },
        ap_payments: {
          orderBy: { payment_date: 'desc' },
        },
        ap_payment_schedules: {
          orderBy: { scheduled_date: 'asc' },
        },
      },
    });

    if (!ap) {
      throw new NotFoundException(`Cuenta por pagar #${id} no encontrada`);
    }

    const [with_number] = await withPurchaseOrderNumber<typeof ap>(this.prisma, [ap]);
    const pending = new Map(
      (await pendingInstallments(this.prisma, { id })).map((s) => [s.id, s.pending_amount]),
    );
    return {
      ...with_number,
      ap_payment_schedules: with_number.ap_payment_schedules.map((s) => ({
        ...s,
        pending_amount: pending.get(s.id) ?? 0,
      })),
    };
  }

  // ─── DASHBOARD ─────────────────────────────────────────────
  async getDashboard() {
    const now = new Date();
    const start_of_month = new Date(now.getFullYear(), now.getMonth(), 1);

    // Mismo plazo que «Próximos vencimientos» (`getUpcomingSchedules`).
    const next_seven_days = await apDueWindow(this.prisma, 7);

    const [
      total_pending,
      total_overdue,
      scheduled,
      paid_month,
      due_accounts,
    ] = await Promise.all([
      this.prisma.accounts_payable.aggregate({
        where: { status: { in: ['open', 'partial'] } },
        _sum: { balance: true },
        _count: true,
      }),
      this.prisma.accounts_payable.aggregate({
        where: { status: 'overdue' },
        _sum: { balance: true },
        _count: true,
      }),
      pendingInstallments(this.prisma),
      this.prisma.ap_payments.aggregate({
        where: {
          payment_date: { gte: start_of_month },
          // Descuentos de un documento soporte: no salió dinero.
          payment_method: { notIn: [...PURCHASE_DISCOUNT_METHODS] },
        },
        _sum: { amount: true },
      }),
      // Una cuenta con cuotas programadas vence por sus cuotas; las demás,
      // por su propia fecha. Así ningún saldo se cuenta dos veces.
      this.prisma.accounts_payable.aggregate({
        where: {
          status: { in: ['open', 'partial'] },
          due_date: next_seven_days,
          ap_payment_schedules: { none: { status: 'scheduled' } },
        },
        _sum: { balance: true },
        _count: true,
      }),
    ]);
    const due_schedules = scheduled.filter(
      (s) =>
        s.scheduled_date >= next_seven_days.gte &&
        s.scheduled_date <= next_seven_days.lte,
    );

    return {
      total_pending: {
        amount: Number(total_pending._sum.balance || 0),
        count: total_pending._count,
      },
      total_overdue: {
        amount: Number(total_overdue._sum.balance || 0),
        count: total_overdue._count,
      },
      total_scheduled: {
        // QUI-714 — lo programado es lo que falta: se descuentan los abonos.
        amount: sumInstallments(scheduled),
        count: scheduled.length,
      },
      due_soon: {
        amount:
          Number(due_accounts._sum.balance || 0) + sumInstallments(due_schedules),
        count: due_accounts._count + due_schedules.length,
      },
      paid_this_month: Number(paid_month._sum.amount || 0),
    };
  }

  // ─── REGISTER PAYMENT ──────────────────────────────────────
  private assertPayable(
    ap: { balance: unknown; status: string },
    amount: number,
  ): void {
    // Antes que el saldo: una cancelada queda en 0 y lo que falla es su estado.
    if (ap.status === 'cancelled') {
      throw new ConflictException(
        'No se puede registrar un pago en una cuenta cancelada: no tiene saldo por pagar',
      );
    }
    const current_balance = Number(ap.balance);
    if (amount > current_balance) {
      throw new BadRequestException(
        `El monto del pago ($${amount}) excede el saldo pendiente ($${current_balance})`,
      );
    }
    if (ap.status === 'paid' || ap.status === 'written_off') {
      throw new BadRequestException(
        `No se puede registrar un pago en una cuenta con estado "${ap.status}"`,
      );
    }
  }

  /** Bloquea la cuenta hasta el fin de la transacción y devuelve sus valores vigentes. */
  async lockPayable(tx: Prisma.TransactionClient, ap_id: number) {
    const [current] = await tx.$queryRaw<
      Array<{
        original_amount: Prisma.Decimal;
        paid_amount: Prisma.Decimal;
        balance: Prisma.Decimal;
        status: string;
        notes: string | null;
      }>
    >`
      SELECT original_amount, paid_amount, balance, status, notes
      FROM accounts_payable
      WHERE id = ${ap_id}
      FOR NO KEY UPDATE`;
    if (!current) {
      throw new NotFoundException(`Cuenta por pagar #${ap_id} no encontrada`);
    }
    return current;
  }

  async registerPayment(
    ap_id: number,
    dto: RegisterApPaymentDto,
    user_id: number,
  ) {
    const ap = await this.prisma.accounts_payable.findFirst({
      where: { id: ap_id },
    });

    if (!ap) {
      throw new NotFoundException(`Cuenta por pagar #${ap_id} no encontrada`);
    }

    this.assertPayable(ap, dto.amount);

    // Flujos P1.3: a governed supplier payment is not registered until its
    // request is approved; then it runs once, as the requester, with this
    // same DTO (`registerPayablePayment` of the gate processor).
    const gate = (await operationIsGoverned(this.prisma, 'supplier_payment.register'))
      ? await enforceApproval(this.prisma, {
          operation: 'supplier_payment.register',
          entity_type: 'accounts_payable',
          entity_id: ap_id,
          amount: Number(dto.amount),
          context: {
            payable_id: ap_id,
            supplier_id: ap.supplier_id,
            amount: dto.amount,
            payment_method: dto.payment_method,
          },
          request: { method: 'registerPayablePayment', args: [ap_id, dto] },
        })
      : ({ status: 'free' } as const);

    // Se asigna dentro del callback de la transacción: el `as` evita que TS
    // lo estreche a `null` después.
    let lateDeduction = null as LatePaymentDeduction | null;
    const result = await this.prisma.$transaction(async (tx) => {
      await consumeApproval(tx, gate);
      // QUI-714 — una CxP que nace de una OC bloquea primero la orden, igual
      // que el pago desde la OC y la recepción: mismo orden de bloqueo
      // (orden → CxP) en los tres caminos, sin abrazo mortal entre ellos.
      const due_terms =
        ap.source_type === 'purchase_order' && ap.source_id != null
          ? await lockPurchaseOrderRow(tx, ap.source_id)
          : undefined;
      // QUI-1382 — el saldo se vuelve a leer con la fila bloqueada: una nota de
      // ajuste u otro pago pudo bajarlo después de la primera lectura.
      const current = await this.lockPayable(tx, ap_id);
      this.assertPayable(current, dto.amount);

      // 1. Create ap_payment record
      const payment = await tx.ap_payments.create({
        data: {
          accounts_payable_id: ap_id,
          amount: dto.amount,
          payment_date: new Date(),
          payment_method: dto.payment_method,
          reference: dto.reference || null,
          bank_export_ref: dto.bank_export_ref || null,
          notes: dto.notes || null,
          created_by: user_id,
        },
      });

      // 2. Calculate new balance
      const new_paid = Number(current.paid_amount) + dto.amount;
      const new_balance = Number(current.original_amount) - new_paid;
      const new_status = new_balance <= 0 ? 'paid' : 'partial';

      // 3. Update AP
      let updated_ap = await tx.accounts_payable.update({
        where: { id: ap_id },
        data: {
          paid_amount: new_paid,
          balance: Math.max(new_balance, 0),
          status: new_status,
        },
      });

      // 4. FASE 3 — PUENTE AP→OC: si la CxP origen es una OC, espejar el
      // pago a purchase_order_payments (source='ap_bridge') y re-disparar
      // recalculatePaymentStatus para que `payment_status` de la OC avance.
      // El espejo es CONTABLEMENTE SILENCIOSO (solo este handler emite
      // ap.payment_registered → una sola fila de caja).
      if (ap.source_type === 'purchase_order' && ap.source_id != null) {
        const mirror = await this.mirrorApPaymentToPo(
          {
            ap_payment_id: payment.id,
            purchase_order_id: ap.source_id,
            amount: dto.amount,
            payment_date: payment.payment_date,
            payment_method: dto.payment_method,
            reference: dto.reference,
            notes: dto.notes,
            user_id,
          },
          tx,
        );

        // QUI-1087 (D12) — el pago desde CxP se aplica a la cuota pendiente
        // más antigua del plan de la OC y el sobrante sigue con la siguiente
        // (mismo reparto que el pago desde la OC sin cuota elegida). Queda el
        // vínculo pago ↔ cuota sobre el espejo de la OC, y la cuota de CxP
        // dice lo mismo que la de la OC. Va después del bloqueo de la orden.
        const touchedSchedules = await applyPaymentToPoSchedulesInTx(
          tx,
          ap.source_id,
          mirror.purchase_order_payment_id,
          Number(dto.amount),
          [],
        );
        if (touchedSchedules.length > 0) {
          await syncApSchedulesFromPoInTx(tx, ap_id, touchedSchedules);
        }
        // QUI-1453 — pagada la cuota, la cuenta vence con la que sigue.
        const moved = await refreshInstallmentDueDate(tx, ap_id, due_terms);
        if (moved) updated_ap = { ...updated_ap, ...moved };

        // R9 · DT-76 — misma regla que el pago desde la OC: la retención
        // pendiente de la compra (o una diferida del proveedor) se descuenta
        // de este pago. Cancela `dto.amount`; sale de caja el neto.
        if (this.lateWithholding) {
          lateDeduction = await this.lateWithholding.applyOnPaymentInTx(tx, {
            organization_id: ap.organization_id,
            purchase_order_id: ap.source_id,
            supplier_id: ap.supplier_id,
            payment_id: mirror.purchase_order_payment_id,
            payment_amount: Number(dto.amount),
          });
          if (lateDeduction.withholding_amount > 0) {
            await tx.purchase_order_payments.update({
              where: { id: mirror.purchase_order_payment_id },
              data: { withholding_amount: lateDeduction.withholding_amount },
            });
          }
        }

        await this.refreshOrderPaymentStatusInTx(tx, ap.source_id);
      }

      // Flujos P1.1: payable.payment_registered in the same transaction
      await recordTriggerEvent(tx, 'payable.payment_registered', {
        store_id: ap.store_id,
        payable_id: ap_id,
        payment_id: payment.id,
        supplier_id: ap.supplier_id,
        amount: payment.amount,
        status: updated_ap.status,
      });

      return { payment, ap: updated_ap };
    });

    if (
      this.lateWithholding &&
      lateDeduction &&
      LateWithholdingService.touched(lateDeduction) &&
      ap.source_id != null
    ) {
      await this.lateWithholding.auditPaymentDeduction(lateDeduction, {
        purchase_order_id: ap.source_id,
        payment_id: result.payment.id,
      });
    }

    // 5. Emit event for accounting entry
    this.event_emitter.emit('ap.payment_registered', {
      ap_id: ap.id,
      ap_payment_id: result.payment.id,
      organization_id: ap.organization_id,
      store_id: ap.store_id,
      supplier_id: ap.supplier_id,
      amount: dto.amount,
      payment_method: dto.payment_method,
      document_number: ap.document_number,
      user_id,
      ...(lateDeduction?.lines.length
        ? { withholding_breakdown: lateDeduction.lines }
        : {}),
    });

    return {
      ...result,
      withholding_amount: lateDeduction?.withholding_amount ?? 0,
    };
  }

  /** Vuelve a guardar el estado de pago de la compra. Corre con la orden bloqueada. */
  private async refreshOrderPaymentStatusInTx(
    tx: Prisma.TransactionClient,
    purchase_order_id: number,
  ): Promise<void> {
    const payment_status = await orderPaymentStatus(tx, purchase_order_id);
    if (!payment_status) return;
    await tx.purchase_orders.update({
      where: { id: purchase_order_id },
      data: { payment_status },
    });
  }

  // ─── WRITE OFF ─────────────────────────────────────────────
  async writeOff(ap_id: number, user_id: number) {
    const ap = await this.prisma.accounts_payable.findFirst({
      where: { id: ap_id },
    });

    if (!ap) {
      throw new NotFoundException(`Cuenta por pagar #${ap_id} no encontrada`);
    }

    // QUI-1382 — el saldo se lee con la fila bloqueada: se castiga lo que de
    // verdad queda, aunque entre un pago o una nota de ajuste al mismo tiempo.
    const order_id = ap.source_type === 'purchase_order' ? ap.source_id : null;
    const { updated, amount } = await this.prisma.$transaction(async (tx) => {
      // La orden primero, como en los pagos y la recepción.
      if (order_id != null) await lockPurchaseOrderRow(tx, order_id);
      const current = await this.lockPayable(tx, ap_id);
      if (current.status === 'paid') {
        throw new BadRequestException(
          'No se puede castigar una cuenta ya pagada',
        );
      }
      if (current.status === 'written_off') {
        throw new BadRequestException('Esta cuenta ya fue castigada');
      }
      if (current.status === 'cancelled') {
        throw new ConflictException(
          'No se puede castigar una cuenta cancelada: no tiene saldo por pagar',
        );
      }
      const updated = await tx.accounts_payable.update({
        where: { id: ap_id },
        data: {
          status: 'written_off',
          notes:
            `${current.notes || ''}\n[Castigada por usuario #${user_id} el ${new Date().toISOString()}]`.trim(),
        },
      });
      // Si lo demás ya estaba pagado, la compra no debe nada más.
      if (order_id != null) await this.refreshOrderPaymentStatusInTx(tx, order_id);
      return { amount: Number(current.balance), updated };
    });

    // Emit event for accounting entry
    this.event_emitter.emit('ap.written_off', {
      ap_id: ap.id,
      organization_id: ap.organization_id,
      store_id: ap.store_id,
      supplier_id: ap.supplier_id,
      amount,
      document_number: ap.document_number,
      user_id,
    });

    return updated;
  }

  // ─── CREATE FROM EVENT ─────────────────────────────────────
  async createFromEvent(data: {
    supplier_id: number;
    source_type: string;
    source_id?: number;
    document_number?: string;
    original_amount: number;
    currency?: string;
    /** Fecha del documento; sin ella, hoy. */
    issue_date?: Date;
    due_date?: Date;
    priority?: string;
    notes?: string;
    organization_id: number;
    store_id?: number;
  }, tx?: Prisma.TransactionClient) {
    const due_date = data.due_date || dueAfterDays(new Date());

    // Con `tx` el alcance lo ponen los ids que trae `data`.
    return (tx ?? this.prisma).accounts_payable.create({
      data: {
        organization_id: data.organization_id,
        store_id: data.store_id || null,
        supplier_id: data.supplier_id,
        source_type: data.source_type,
        source_id: data.source_id || null,
        document_number: data.document_number || null,
        original_amount: data.original_amount,
        paid_amount: 0,
        balance: data.original_amount,
        currency: data.currency || 'COP',
        issue_date: data.issue_date ?? new Date(),
        due_date,
        status: 'open',
        days_overdue: 0,
        priority: data.priority || 'normal',
        notes: data.notes || null,
      },
    });
  }

  // ─── UPSERT PAYABLE FOR OC RECEPTION (Fase 2) ─────────────
  // A single OC may be received in N partial batches. The OLD createFromEvent
  // spawned a fresh `accounts_payable` per reception, creating duplicate CxP
  // rows for the same supplier × same OC. This method guarantees ONE active CxP
  // per (source_type='purchase_order', source_id=poId) — written-off ones do not
  // count: what arrives after a write-off is new debt (QUI-1421) — and the DB
  // enforces it (`accounts_payable_po_active_source_unique`). Increments the gross on
  // each subsequent reception (never decreasing `original_amount` or
  // `balance` below what has already been paid), and is idempotent per
  // reception via `ap_reception_links.reception_id @unique`.
  //
  // `grossReceptionShare` is the BRUTO (= neto + vat_deductible, for O-48)
  // or the NETO alone (for O-49 where VAT is non-deductible and already
  // capitalized at cost). Per `vendix-tax-typing`: purchases post only the
  // scalar `vat_deductible`; no `tax_breakdown` is built here.
  async upsertPayableForReception(data: {
    supplier_id: number;
    source_id: number; // purchase_order_id
    reception_id: number;
    gross_reception_share: number; // gross amount contributed by THIS reception
    /**
     * Solo en la recepción que cierra la orden: lo que se debe por toda ella.
     * Esa recepción aporta el resto contra lo ya cargado, haya o no asientos.
     */
    order_payable_total?: number;
    document_number?: string;
    currency?: string;
    organization_id: number;
    store_id?: number;
  }) {
    return this.prisma.$transaction(async (tx) => {
      // QUI-714 — bloqueo de la orden ANTES de leer nada: un pago de la OC que
      // llegue a la vez espera a que el plan quede materializado (o la
      // materialización espera al pago) y no se pisa el `paid_amount` ni el
      // estado de las cuotas. Mismo orden de bloqueo que `registerPayment`.
      const order = data.source_id
        ? await lockPurchaseOrderRow(tx, data.source_id)
        : undefined;
      // 1. Idempotency: if this reception is already linked to a CxP, return it.
      const existing_link = await tx.ap_reception_links.findUnique({
        where: { reception_id: data.reception_id },
        include: { accounts_payable: true },
      });
      if (existing_link) {
        return existing_link.accounts_payable;
      }

      // 2. Find or create the single active CxP for this (OC, supplier).
      const found = await findOrderPayable(tx, data.source_id);
      // Se lee con la fila bloqueada: la tarea de mora no bloquea la orden.
      const current = found && {
        id: found.id,
        ...(await this.lockPayable(tx, found.id)),
      };

      const contribution = await this.receptionContribution(tx, data, current?.id);
      // Una cuenta castigada no recibe pagos: lo que llega después del castigo
      // es deuda nueva y nace en su propia cuenta.
      const ap =
        current?.status === 'written_off' && contribution > 0 ? null : current;

      let result_ap: { id: number; original_amount: any; balance: any };
      if (!ap) {
        result_ap = await tx.accounts_payable.create({
          data: {
            organization_id: data.organization_id,
            store_id: data.store_id ?? null,
            supplier_id: data.supplier_id,
            source_type: 'purchase_order',
            source_id: data.source_id,
            document_number: data.document_number ?? null,
            original_amount: contribution,
            paid_amount: 0,
            balance: contribution,
            currency: data.currency ?? 'COP',
            issue_date: new Date(),
            // QUI-1421 — vence el día escogido en la compra, leído ahora y no
            // en el aviso: el plan pudo cambiar después de recibir. Es una
            // fecha a medianoche UTC; pasarla a hora local correría el día.
            // Sin fecha, 30 días; si es a cuotas, su regla la ajusta abajo.
            due_date: order?.payment_due_date ?? dueAfterDays(new Date()),
            status: 'open',
            days_overdue: 0,
            priority: 'normal',
            notes: null,
          },
        });
        // QUI-647 — materializar el calendario acordado al crear la ORDEN.
        //
        // Las cuotas se pactaron con el proveedor antes de que existiera esta
        // CxP: la CxP nace acá, con la recepción. Hasta este momento vivían en
        // `purchase_order_payment_schedules`, que es su puente. Ahora pasan al
        // motor real (`ap_payment_schedules`) y se marcan, para que una segunda
        // recepción de la misma orden no las duplique.
        //
        // Va DENTRO de la misma transacción que crea la CxP a propósito: una
        // CxP con calendario a medias es peor que una sin calendario, porque
        // parece configurada.
        //
        // QUI-714 — una cuota con abono ('partial') también se debe: se copia
        // con lo abonado y conserva su estado. Cada cuota de la OC queda
        // enlazada a la suya en CxP (`ap_payment_schedule_id`) para que sus
        // pagos marquen ambas (D3). Una fila por cuota (no createMany) porque
        // el enlace necesita el id creado; un plan tiene pocas cuotas.
        if (data.source_id) {
          if (current) {
            await this.releaseSchedulesFromWrittenOff(data.source_id, current.id, tx);
          }
          await this.materializePoSchedules(data.source_id, result_ap.id, tx);
        }

        // FASE 3 — Backfill anticipos: si la OC ya tenía pagos del modal PO
        // ANTES de esta primera recepción (pagos anticipados reales a 133005),
        // espejarlos a ap_payments (source='advance_backfill') para que el
        // paid_amount/balance arranque consistente. Los espejos NO emiten
        // ap.payment_registered (no hay doble caja contable).
        const seeded = await this.backfillAdvancePayments(
          {
            purchase_order_id: data.source_id,
            accounts_payable_id: result_ap.id,
          },
          tx,
        );
        if (seeded > 0) {
          const seededAgg = await tx.ap_payments.aggregate({
            where: {
              accounts_payable_id: result_ap.id,
              source: 'advance_backfill',
            },
            _sum: { amount: true },
          });
          const seededPaid = Number(seededAgg._sum.amount || 0);
          result_ap = await tx.accounts_payable.update({
            where: { id: result_ap.id },
            data: {
              paid_amount: seededPaid,
              balance: Math.max(Number(result_ap.original_amount) - seededPaid, 0),
              // Un pago copiado antes a una cuenta castigada no abona a esta.
              status:
                seededPaid >= Number(result_ap.original_amount)
                  ? 'paid'
                  : seededPaid > 0
                    ? 'partial'
                    : 'open',
            },
          });
        }
      } else {
        // 3. Increment gross / balance. Si ya se había pagado más de lo recibido
        // (la orden se pagó completa antes de la última recepción), ese
        // excedente cubre primero lo que entra ahora: el saldo estaba en 0 y
        // sumarle la recepción cobraría otra vez algo ya pagado.
        const cents = (n: number) => Math.round(n * 100) / 100;
        const paid = Number(ap.paid_amount);
        const prepaid = Math.max(paid - Number(ap.original_amount), 0);
        const newBalance = Math.max(
          cents(Number(ap.balance) + contribution - prepaid),
          0,
        );
        let status = ap.status;
        if (Number(ap.balance) <= 0) status = paid > 0 ? 'partial' : 'open';
        if (ap.status === 'written_off') status = ap.status;
        else if (newBalance <= 0 && paid > 0) status = 'paid';
        result_ap = await tx.accounts_payable.update({
          where: { id: ap.id },
          data: {
            original_amount: cents(Number(ap.original_amount) + contribution),
            balance: newBalance,
            status,
          },
        });
      }

      // 4. Link this reception to the CxP (UNIQUE on reception_id → safe).
      await tx.ap_reception_links.create({
        data: {
          accounts_payable_id: result_ap.id,
          reception_id: data.reception_id,
          gross_amount: contribution,
        },
      });
      // QUI-1453 — con las cuotas ya copiadas, la fecha que dice su regla.
      await refreshInstallmentDueDate(tx, result_ap.id, order);

      return result_ap;
    });
  }

  /** Copia a la cuenta por pagar las cuotas de la compra que aún no están en ella. */
  private async materializePoSchedules(
    purchase_order_id: number,
    accounts_payable_id: number,
    tx: any,
  ): Promise<void> {
    const planned = await tx.purchase_order_payment_schedules.findMany({
      where: {
        purchase_order_id,
        status: { in: ['planned', 'partial'] },
        ap_payment_schedule_id: null,
      },
      orderBy: [{ scheduled_date: 'asc' }, { id: 'asc' }],
    });
    for (const p of planned as Array<{
      id: number;
      scheduled_date: Date;
      amount: unknown;
      paid_amount: unknown;
      status: string;
    }>) {
      const apSchedule = await tx.ap_payment_schedules.create({
        data: {
          accounts_payable_id,
          scheduled_date: p.scheduled_date,
          amount: p.amount as never,
          paid_amount: (p.paid_amount ?? 0) as never,
          status: 'scheduled',
        },
      });
      await tx.purchase_order_payment_schedules.update({
        where: { id: p.id },
        data: {
          ap_payment_schedule_id: apSchedule.id,
          materialized_at: new Date(),
          ...(p.status === 'planned' ? { status: 'materialized' } : {}),
        },
      });
    }
  }

  /**
   * QUI-1421 — la cuenta de la compra se castigó y lo que llega después nace en
   * otra: suelta las cuotas pendientes para que se copien a la nueva.
   *
   * Lo castigado era lo recibido primero, así que cubre las cuotas más antiguas:
   * las que quedan cubiertas enteras pasan a `written_off` y no se cobran otra
   * vez. Una cubierta a medias se suelta completa; Cartera nunca muestra más
   * cuotas que el saldo de la cuenta.
   */
  private async releaseSchedulesFromWrittenOff(
    purchase_order_id: number,
    written_off_payable_id: number,
    tx: any,
  ): Promise<void> {
    await this.cancelPoSchedulesInAp(purchase_order_id, written_off_payable_id, tx);
    const schedules: Array<{
      id: number;
      amount: unknown;
      paid_amount: unknown;
      status: string;
    }> = await tx.purchase_order_payment_schedules.findMany({
      where: {
        purchase_order_id,
        status: { in: [...PO_SCHEDULE_PENDING_STATUSES, 'written_off'] },
      },
      orderBy: [{ scheduled_date: 'asc' }, { id: 'asc' }],
      select: { id: true, amount: true, paid_amount: true, status: true },
    });
    const pending = (s: { amount: unknown; paid_amount: unknown }) =>
      toCents(Number(s.amount)) - toCents(Number(s.paid_amount ?? 0));

    // Un castigo anterior ya pudo cubrir algunas cuotas.
    let forgiven = toCents(await writtenOffForOrder(tx, purchase_order_id));
    for (const s of schedules) {
      if (s.status === 'written_off') forgiven -= pending(s);
    }
    let covered = true;
    for (const s of schedules) {
      if (s.status === 'written_off') continue;
      covered = covered && pending(s) <= forgiven;
      if (covered) forgiven -= pending(s);
      await tx.purchase_order_payment_schedules.update({
        where: { id: s.id },
        data: covered
          ? { status: 'written_off' }
          : {
              ap_payment_schedule_id: null,
              status: s.status === 'partial' ? 'partial' : 'planned',
            },
      });
    }
  }

  /**
   * QUI-1421 — cancela en Cartera las cuotas que vinieron del plan anterior de
   * la compra. Las que alguien programó a mano en la cuenta no se tocan.
   */
  async cancelPoSchedulesInAp(
    purchase_order_id: number,
    accounts_payable_id: number,
    tx: any,
  ): Promise<void> {
    await linkPoSchedulesToAp(tx, purchase_order_id, accounts_payable_id);
    await tx.ap_payment_schedules.updateMany({
      where: { status: 'scheduled', purchase_order_schedule: { purchase_order_id } },
      data: { status: 'cancelled' },
    });
  }

  /**
   * QUI-1421 — lleva a una cuenta que ya existe el plan que se acaba de
   * configurar en la compra: sus cuotas y su vencimiento. Corre en la
   * transacción de `configurePaymentPlan`, con la orden y la cuenta bloqueadas.
   */
  async applyPoPlanToAp(
    params: {
      accounts_payable_id: number;
      purchase_order_id: number;
      /** Fecha escogida en el plan nuevo, a medianoche UTC. */
      due_date: Date | null;
      /** El plan anterior tenía fecha escogida. */
      had_due_date: boolean;
      /** QUI-1453 — la regla que guarda la compra. */
      due_terms?: PurchaseDueTerms;
      /** Hoy en la tienda, a medianoche UTC. */
      today: Date;
    },
    tx: any,
  ): Promise<void> {
    await this.materializePoSchedules(
      params.purchase_order_id,
      params.accounts_payable_id,
      tx,
    );
    // Sin fecha antes ni ahora, el vencimiento no cambia.
    // Con una regla guardada sí: el plan anterior pudo ser a cuotas.
    const has_rule = !!params.due_terms?.payment_due_rule;
    if (!params.due_date && !params.had_due_date && !has_rule) return;
    const ap = await tx.accounts_payable.findUnique({
      where: { id: params.accounts_payable_id },
      select: { issue_date: true, status: true, paid_amount: true },
    });
    // Se quitó la fecha escogida: vuelve a los 30 días de siempre.
    const due_date = params.due_date ?? dueAfterDays(ap.issue_date);
    await tx.accounts_payable.update({
      where: { id: params.accounts_payable_id },
      data: {
        due_date,
        ...(ap.status === 'overdue' && due_date >= params.today
          ? {
              status: Number(ap.paid_amount) > 0 ? 'partial' : 'open',
              days_overdue: 0,
            }
          : {}),
      },
    });
    if (has_rule) {
      await refreshInstallmentDueDate(tx, params.accounts_payable_id, {
        ...params.due_terms,
        payment_due_date: params.due_date,
      });
    }
  }

  /**
   * Cuánto suma esta recepción a la deuda de la orden. Corre con la orden
   * bloqueada, así que lo cargado no cambia mientras se calcula.
   *
   * Lo ya cargado sale de las cuentas y no de `ap_reception_links`: las órdenes
   * recibidas antes de que existieran esos vínculos (jul-2026) no los tienen, y
   * podían tener una cuenta por cada recepción.
   *
   * La que cierra la orden completa el total; si la de una recepción anterior
   * llega DESPUÉS (los avisos no garantizan orden), ya está incluida y suma 0.
   */
  private async receptionContribution(
    tx: any,
    data: {
      source_id: number;
      reception_id: number;
      gross_reception_share: number;
      order_payable_total?: number;
    },
    ap_id?: number,
  ): Promise<number> {
    if (data.order_payable_total != null) {
      const charged = await tx.accounts_payable.aggregate({
        where: { source_type: 'purchase_order', source_id: data.source_id },
        _sum: { original_amount: true },
      });
      const remaining =
        Number(data.order_payable_total) -
        Number(charged._sum.original_amount ?? 0);
      return Math.max(Math.round(remaining * 100) / 100, 0);
    }

    if (ap_id) {
      const closing = await tx.purchase_order_receptions.findFirst({
        where: {
          purchase_order_id: data.source_id,
          purchase_order: { status: 'received' },
        },
        orderBy: { id: 'desc' },
        select: { id: true, ap_reception_link: { select: { id: true } } },
      });
      if (closing?.ap_reception_link && closing.id !== data.reception_id) {
        return 0;
      }
    }
    return Math.max(Number(data.gross_reception_share), 0);
  }

  // ════════════════════════════════════════════════════════════════
  // FASE 3 — PUENTE BIDIRECCIONAL AP↔OC (anti-doble-posteo de caja)
  // ════════════════════════════════════════════════════════════════
  //
  // Cada pago económico genera UNA sola fila de caja contable (su
  // dominio de ORIGEN postea). La fila espejo en el dominio VICTIMA es
  // CONTABLEMENTE SILENCIOSA: no emite `purchase_order.payment` ni
  // `ap.payment_registered` (solo el origen emite). El `source` enum
  // distingue: `po_modal` / `ap_ui` (origen, contable) vs
  // `po_bridge` / `ap_bridge` / `advance_backfill` (espejo, inerte).
  //
  // Los índices UNIQUE PARCIALES sobre las columnas de enlace en
  // purchase_order_payments.ap_payment_id y ap_payments.purchase_order_payment_id
  // garantizan idempotencia al nivel de BD.

  /** Espeja un pago del modal OC hacia la CxP (baja balance). Silencioso. */
  async mirrorPoPaymentToAp(params: {
    purchase_order_payment_id: number;
    accounts_payable_id: number;
    amount: number;
    payment_date: Date;
    payment_method: string;
    reference?: string;
    notes?: string;
    user_id?: number;
  }, parent_tx?: any): Promise<{ ap_payment_id: number }> {
    const run = async (tx: any) => {
      // Idempotencia por el unique parcial sobre ap_payments.purchase_order_payment_id.
      const existing = await tx.ap_payments.findFirst({
        where: { purchase_order_payment_id: params.purchase_order_payment_id },
        select: { id: true },
      });
      if (existing) return { ap_payment_id: existing.id };

      const ap_payment = await tx.ap_payments.create({
        data: {
          accounts_payable_id: params.accounts_payable_id,
          amount: params.amount,
          payment_date: params.payment_date,
          payment_method: params.payment_method,
          reference: params.reference ?? null,
          notes: params.notes ?? null,
          created_by: params.user_id ?? null,
          purchase_order_payment_id: params.purchase_order_payment_id,
          source: 'po_bridge',
        },
      });
      return { ap_payment_id: ap_payment.id };
    };
    if (parent_tx) return run(parent_tx);
    return this.prisma.$transaction(run);
  }

  /** Espeja un pago desde CxP hacia la OC (avanza payment_status). Silencioso.
   *  Retorna el purchase_order_payment_id creado para que el caller pueda
   *  re-disparar el recalcPaymentStatus desde el lado PO. */
  async mirrorApPaymentToPo(params: {
    ap_payment_id: number;
    purchase_order_id: number;
    amount: number;
    payment_date: Date;
    payment_method: string;
    reference?: string;
    notes?: string;
    user_id?: number;
  }, parent_tx?: any): Promise<{ purchase_order_payment_id: number }> {
    const run = async (tx: any) => {
      // Idempotencia por el unique parcial sobre purchase_order_payments.ap_payment_id.
      const existing = await tx.purchase_order_payments.findFirst({
        where: { ap_payment_id: params.ap_payment_id },
        select: { id: true },
      });
      if (existing) return { purchase_order_payment_id: existing.id };

      const po_payment = await tx.purchase_order_payments.create({
        data: {
          purchase_order_id: params.purchase_order_id,
          amount: params.amount,
          payment_date: params.payment_date,
          payment_method: params.payment_method,
          reference: params.reference ?? null,
          notes: params.notes ?? null,
          created_by_user_id: params.user_id ?? null,
          ap_payment_id: params.ap_payment_id,
          source: 'ap_bridge',
        },
      });
      return { purchase_order_payment_id: po_payment.id };
    };
    if (parent_tx) return run(parent_tx);
    return this.prisma.$transaction(run);
  }

  /**
   * Backfill de ANTICIPOS: cuando una OC se recibe por primera vez y existe
   * una CxP, todos los purchase_order_payments previos sin `ap_payment_id`
   * (pagos ANTICIPADOS hechos por el modal OC antes de la primera recepción)
   * se espejan como `ap_payments` con `source='advance_backfill'`. Esto
   * siembra `paid_amount`/`balance` de la CxP hasta igualar lo ya cobrado
   * al proveedor (los anticipos son reales — no se pueden perder al crear
   * el pasivo).
   *
   * No emite `ap.payment_registered` (sería doble-posteo de caja). El
   * `accounts_payable.balance` simplemente arranca en
   * `original_amount − sum(espejos)`.
   *
   * Idempotente: corre en `upsertPayableForReception` cuando se crea la CxP,
   * y los unique parciales evitan duplicar espejos si vuelve a correr.
   */
  async backfillAdvancePayments(params: {
    purchase_order_id: number;
    accounts_payable_id: number;
  }, parent_tx?: any): Promise<number> {
    const run = async (tx: any) => {
      const orphans = await tx.purchase_order_payments.findMany({
        where: {
          purchase_order_id: params.purchase_order_id,
          ap_payment_id: null,
        },
        select: {
          id: true,
          amount: true,
          payment_date: true,
          payment_method: true,
          reference: true,
          notes: true,
          created_by_user_id: true,
        },
      });

      let seeded = 0;
      for (const o of orphans) {
        // 1. Fila espejo en ap_payments. El índice único de
        // `purchase_order_payment_id` es parcial y Prisma no lo conoce: un
        // `upsert` por esa columna falla y la CxP no llegaba a crearse.
        const mirror =
          (await tx.ap_payments.findFirst({
            where: { purchase_order_payment_id: o.id },
            select: { id: true },
          })) ??
          (await tx.ap_payments.create({
            data: {
              accounts_payable_id: params.accounts_payable_id,
              amount: o.amount,
              payment_date: o.payment_date,
              payment_method: o.payment_method,
              reference: o.reference,
              notes: o.notes,
              created_by: o.created_by_user_id,
              purchase_order_payment_id: o.id,
              source: 'advance_backfill',
            },
          }));
        // 2. Enlazar el lado PO con el id del espejo (unique parcial garantiza
        // que no se duplica). Si ya estaba enlazado, el set es no-op.
        await tx.purchase_order_payments.update({
          where: { id: o.id },
          data: { ap_payment_id: mirror.id },
        });
        seeded += 1;
      }
      return seeded;
    };
    if (parent_tx) return run(parent_tx);
    return this.prisma.$transaction(run);
  }
}
