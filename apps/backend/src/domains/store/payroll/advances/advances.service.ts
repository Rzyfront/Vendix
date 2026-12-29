import { Injectable, Logger } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import { storeVisibilityWhere } from '../../../../common/helpers/store-visibility.helper';
import {
  CreateAdvanceDto,
  ApproveAdvanceDto,
  CancelAdvanceDto,
  QueryAdvanceDto,
  RegisterAdvancePaymentDto,
} from './dto';
import { AdvanceMoneyOriginDto } from './dto/advance-money-origin.dto';
import { validateAdvanceTransition } from './utils/advance-state-machine';
import { ExpenseFlowService } from '../../expenses/expense-flow/expense-flow.service';
import { MovementsService } from '../../cash-registers/movements/movements.service';
import {
  AutoEntryService,
  type EmployeeAdvanceMoneyEvent,
  type EmployeeAdvanceStep,
} from '../../accounting/auto-entries/auto-entry.service';

/** `cash_register_movements.source_type` del dinero de un anticipo en la caja. */
const ADVANCE_CASH_SOURCE = 'employee_advance';
const ADVANCE_PAYMENT_CASH_SOURCE = 'employee_advance_payment';

/** Lo propio de cada paso; el resto del aviso sale del anticipo. */
type AdvanceMoneyStep = Pick<
  EmployeeAdvanceMoneyEvent,
  | 'amount'
  | 'payment_id'
  | 'payment_date'
  | 'payment_source'
  | 'bank_account_id'
  | 'occurred_at'
>;

/** De dónde sale (o a dónde vuelve) el dinero, ya validado. */
interface ResolvedMoneyOrigin {
  payment_source: string | null;
  bank_account_id: number | null;
  cash_session_id: number | null;
}

const ADVANCE_INCLUDE = {
  employee: {
    select: {
      id: true,
      first_name: true,
      last_name: true,
      employee_code: true,
    },
  },
  approved_by_user: {
    select: { id: true, first_name: true, last_name: true },
  },
  advance_payments: {
    orderBy: { created_at: 'desc' as const },
  },
  advance_installments: {
    orderBy: { installment_number: 'asc' as const },
  },
};

@Injectable()
export class AdvancesService {
  private readonly logger = new Logger(AdvancesService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly event_emitter: EventEmitter2,
    private readonly expense_flow: ExpenseFlowService,
    private readonly movements: MovementsService,
    private readonly module_ref: ModuleRef,
  ) {}

  private getContext() {
    const context = RequestContextService.getContext();
    if (!context) {
      throw new Error('No request context found');
    }
    return context;
  }

  /**
   * F1-R6: `employee_advances` no pasa por el filtro global de
   * `StorePrismaService`; en peticiones de tienda solo se ven los adelantos de
   * empleados asignados a la tienda. Organización: sin filtro.
   */
  private visibilityWhere(): Record<string, unknown> {
    const context = this.getContext();
    return storeVisibilityWhere('employee_advances', {
      fiscal_scope: null,
      store_id:
        context.app_type === 'ORG_ADMIN' ? null : (context.store_id ?? null),
    });
  }

  private round(value: number): number {
    return Math.round(value * 100) / 100;
  }

  private calculateDueDate(
    start: Date,
    frequency: string,
    period: number,
  ): Date {
    const date = new Date(start);
    switch (frequency) {
      case 'weekly':
        date.setDate(date.getDate() + 7 * period);
        break;
      case 'biweekly':
        date.setDate(date.getDate() + 15 * period);
        break;
      case 'monthly':
      default:
        date.setMonth(date.getMonth() + period);
        break;
    }
    return date;
  }

  private async generateInstallmentSchedule(
    tx: any,
    advance_id: number,
    amount_approved: number,
    installments: number,
    frequency: string,
    start_date: Date,
  ): Promise<void> {
    const installment_value = this.round(amount_approved / installments);

    const data: {
      advance_id: number;
      installment_number: number;
      amount: Prisma.Decimal;
      due_date: Date;
      status: string;
    }[] = [];
    for (let i = 0; i < installments; i++) {
      const due_date = this.calculateDueDate(start_date, frequency, i + 1);
      const amount =
        i === installments - 1
          ? this.round(amount_approved - installment_value * (installments - 1))
          : installment_value;

      data.push({
        advance_id,
        installment_number: i + 1,
        amount: new Prisma.Decimal(amount),
        due_date,
        status: 'pending' as any,
      });
    }

    await tx.employee_advance_installments.createMany({ data });
  }

  private async markOverdueInstallments(): Promise<void> {
    const today = new Date();
    today.setUTCHours(0, 0, 0, 0);
    await this.prisma.employee_advance_installments.updateMany({
      where: {
        due_date: { lt: today },
        status: 'pending',
      },
      data: {
        status: 'overdue',
        updated_at: new Date(),
      },
    });
  }

  // ─── MONEY (QUI-1399) ────────────────────────────────

  /** Cajas abiertas y cuentas bancarias: las mismas que para pagar un gasto. */
  paymentSources() {
    return this.expense_flow.paymentSources();
  }

  private async resolveMoneyOrigin(
    dto: AdvanceMoneyOriginDto,
  ): Promise<ResolvedMoneyOrigin> {
    const payment_source = dto.payment_source ?? null;
    return {
      payment_source,
      bank_account_id:
        payment_source === 'bank'
          ? await this.expense_flow.resolveBankAccount(dto.bank_account_id)
          : null,
      cash_session_id:
        payment_source === 'cash'
          ? await this.expense_flow.resolveCashSession(dto.cash_session_id)
          : null,
    };
  }

  /**
   * Entrada o salida en la caja abierta, en la misma transacción. No emite
   * `cash_register.movement`: el asiento es el del propio anticipo.
   */
  private async recordCashMovement(
    tx: Prisma.TransactionClient,
    session_id: number | null,
    movement: {
      direction: 'in' | 'out';
      amount: number;
      source_type: string;
      source_id: number;
      advance_number: string;
      label: string;
    },
  ): Promise<void> {
    if (!session_id) return;
    const context = this.getContext();
    await this.movements.recordModuleCashMovement(tx, {
      store_id: context.store_id!,
      user_id: context.user_id!,
      direction: movement.direction,
      amount: movement.amount,
      payment_method: 'cash',
      source_type: movement.source_type,
      source_id: movement.source_id,
      session_id,
      reference: movement.advance_number,
      notes: `${movement.label} ${movement.advance_number}`,
    });
  }

  /**
   * La salida de caja de la entrega; `null` si no salió de una caja. Se busca en
   * todas las tiendas: el empleado puede trabajar en varias.
   */
  private deliveryCashOut(advance_id: number) {
    return this.prisma.withoutScope().cash_register_movements.findFirst({
      where: {
        source_type: ADVANCE_CASH_SOURCE,
        source_id: advance_id,
        type: 'cash_out',
      },
      select: {
        session_id: true,
        store_id: true,
        store: { select: { name: true } },
      },
    });
  }

  /**
   * Cambia el anticipo solo si nadie lo cambió desde que se leyó: un doble clic
   * no entrega, cobra ni cancela dos veces.
   */
  private async updateIfUnchanged(
    tx: Prisma.TransactionClient,
    advance: { id: number; status: string; amount_pending: Prisma.Decimal },
    data: Prisma.employee_advancesUncheckedUpdateManyInput,
  ): Promise<void> {
    const { count } = await tx.employee_advances.updateMany({
      where: {
        id: advance.id,
        status: advance.status as any,
        amount_pending: advance.amount_pending,
      },
      data,
    });
    if (count === 0) {
      throw new VendixHttpException(ErrorCodes.ADV_CHANGED_001);
    }
  }

  /**
   * Bloquea los anticipos hasta el final de la transacción. Lo que se lea
   * después ya incluye el pago o la cancelación que se cruzó.
   */
  private async lockAdvances(
    tx: Prisma.TransactionClient,
    where: Prisma.Sql,
  ): Promise<void> {
    await tx.$executeRaw(
      Prisma.sql`SELECT id FROM employee_advances WHERE ${where} ORDER BY id FOR UPDATE`,
    );
  }

  /**
   * Avisa antes de mover el dinero si el paso no se puede asentar: el mes está
   * cerrado, o el efectivo entraría a la caja de una tienda con otros libros. Si
   * la contabilidad no responde, el paso sigue y su asiento queda en la bandeja,
   * como cualquier otro fallo contable.
   */
  private async assertBookable(
    step: EmployeeAdvanceStep,
    advance_id: number,
    date: string | Date,
    payment_source?: string | null,
  ): Promise<void> {
    const context = this.getContext();
    let block: 'closed_period' | 'other_store' | null = null;
    try {
      block = await this.accounting().employeeAdvanceBlock(step, {
        advance_id,
        date,
        payment_source,
        organization_id: context.organization_id!,
        store_id: context.store_id,
      });
    } catch (error) {
      this.logger.error(
        `Could not check the accounting books of advance #${advance_id} (${step}): ${(error as Error).message}`,
      );
    }
    if (block === 'other_store') {
      throw new VendixHttpException(ErrorCodes.ADV_PAYMENT_OTHER_STORE_001);
    }
    if (block === 'closed_period') {
      throw new VendixHttpException(
        ErrorCodes.FISCAL_PERIOD_CLOSED,
        step === 'payment'
          ? 'El mes de esa fecha ya está cerrado en contabilidad. Usa una fecha de un mes abierto o reabre el periodo.'
          : `El mes actual ya está cerrado en contabilidad. Reabre el periodo para ${step === 'delivered' ? 'aprobar' : 'cancelar'} este adelanto.`,
      );
    }
  }

  /** `ModuleRef` perezoso: Nómina no importa el módulo de Contabilidad. */
  private accounting(): AutoEntryService {
    return this.module_ref.get(AutoEntryService, { strict: false });
  }

  /** Libros donde va ese paso: su fila se aparta al mover el dinero. */
  private async stepBooks(
    step: EmployeeAdvanceStep,
    advance_id: number,
  ): Promise<{ store_id?: number } | null> {
    const { organization_id, store_id } = this.getContext();
    try {
      return await this.accounting().employeeAdvanceBooks(step, {
        advance_id,
        organization_id: organization_id!,
        store_id,
      });
    } catch (error) {
      this.logger.error(
        `Could not reserve the accounting entry (${step}) of advance #${advance_id}: ${(error as Error).message}`,
      );
      return null;
    }
  }

  /**
   * El saldo que la persona veía al pagar. Si el pago anterior sí entró pero la
   * respuesta se perdió, repetirlo se rechaza en vez de cobrar dos veces.
   */
  private assertPendingSeen(
    advance: { amount_pending: Prisma.Decimal },
    expected_pending?: number,
  ): void {
    if (
      expected_pending !== undefined &&
      this.round(expected_pending) !== this.round(Number(advance.amount_pending))
    ) {
      throw new VendixHttpException(ErrorCodes.ADV_CHANGED_001);
    }
  }

  private async moneyEvent(
    advance: { id: number; advance_number: string; employee_id: number },
    event: AdvanceMoneyStep,
  ): Promise<EmployeeAdvanceMoneyEvent> {
    const context = this.getContext();
    // Sin el nombre el asiento igual sirve: no se pierde el aviso por él.
    const employee = await this.prisma.employees
      .findFirst({
        where: { id: advance.employee_id },
        select: { first_name: true, last_name: true, document_number: true },
      })
      .catch(() => null);
    return {
      ...event,
      advance_id: advance.id,
      advance_number: advance.advance_number,
      organization_id: context.organization_id!,
      store_id: context.store_id,
      user_id: context.user_id,
      employee: {
        id: advance.employee_id,
        name: employee
          ? `${employee.first_name} ${employee.last_name}`.trim()
          : undefined,
        tax_id: employee?.document_number ?? undefined,
      },
    };
  }

  /**
   * Avisa a la contabilidad y espera a que registre: así cancelar justo después
   * de entregar ya encuentra el asiento. Un fallo contable queda en su bandeja y
   * no deshace la operación.
   */
  private async notifyAccounting(
    step: EmployeeAdvanceStep,
    event: EmployeeAdvanceMoneyEvent,
  ): Promise<void> {
    try {
      await this.event_emitter.emitAsync(`employee_advance.${step}`, event);
    } catch (error) {
      this.logger.error(
        `Could not notify accounting of ${step} for advance #${event.advance_id}: ${(error as Error).message}`,
      );
    }
  }

  // ─── CRUD ────────────────────────────────────────────

  async create(dto: CreateAdvanceDto) {
    const context = this.getContext();

    // Validate employee exists and is active
    const employee = await this.prisma.employees.findFirst({
      where: { id: dto.employee_id, status: 'active' },
    });
    if (!employee) {
      throw new VendixHttpException(ErrorCodes.ADV_VALIDATE_001);
    }

    // Generate advance_number: ADV-{YEAR}-{PADDED_SEQ}
    const year = new Date().getFullYear();
    const count = await this.prisma.employee_advances.count({
      where: { organization_id: context.organization_id },
    });
    const advance_number = `ADV-${year}-${String(count + 1).padStart(5, '0')}`;

    const advance = await this.prisma.employee_advances.create({
      data: {
        organization_id: context.organization_id,
        employee_id: dto.employee_id,
        advance_number,
        amount_requested: new Prisma.Decimal(dto.amount_requested),
        amount_approved: new Prisma.Decimal(0),
        amount_paid: new Prisma.Decimal(0),
        amount_pending: new Prisma.Decimal(dto.amount_requested),
        installments: dto.installments,
        installment_value: new Prisma.Decimal(0),
        frequency: (dto.frequency || 'monthly') as any,
        status: 'pending',
        advance_date: new Date(dto.advance_date),
        reason: dto.reason || null,
      },
      include: ADVANCE_INCLUDE,
    });

    this.logger.log(
      `Advance ${advance_number} created for employee #${dto.employee_id}`,
    );
    return advance;
  }

  async findAll(query: QueryAdvanceDto) {
    await this.markOverdueInstallments();

    const {
      page = 1,
      limit = 10,
      search,
      sort_by = 'created_at',
      sort_order = 'desc',
      status,
      employee_id,
      date_from,
      date_to,
    } = query;

    const skip = (page - 1) * limit;

    const where: Prisma.employee_advancesWhereInput = {
      ...this.visibilityWhere(),
      ...(search && {
        OR: [
          {
            advance_number: { contains: search, mode: 'insensitive' as const },
          },
          {
            employee: {
              first_name: { contains: search, mode: 'insensitive' as const },
            },
          },
          {
            employee: {
              last_name: { contains: search, mode: 'insensitive' as const },
            },
          },
        ],
      }),
      ...(status && { status: status as any }),
      ...(employee_id && { employee_id }),
      ...(date_from && { created_at: { gte: new Date(date_from) } }),
      ...(date_to && {
        created_at: { lte: new Date(date_to + 'T23:59:59.999Z') },
      }),
    };

    const [data, total] = await Promise.all([
      this.prisma.employee_advances.findMany({
        where,
        skip,
        take: limit,
        orderBy: { [sort_by]: sort_order },
        include: ADVANCE_INCLUDE,
      }),
      this.prisma.employee_advances.count({ where }),
    ]);

    return {
      data,
      meta: {
        total,
        page,
        limit,
        total_pages: Math.ceil(total / limit),
      },
    };
  }

  async findOne(id: number) {
    await this.markOverdueInstallments();

    const advance = await this.prisma.employee_advances.findFirst({
      where: { id, ...this.visibilityWhere() },
      include: ADVANCE_INCLUDE,
    });

    if (!advance) {
      throw new VendixHttpException(ErrorCodes.ADV_FIND_001);
    }

    // Solo lo que se puede cancelar: el aviso dice a dónde vuelve el dinero.
    if (!['approved', 'repaying'].includes(advance.status)) return advance;
    return {
      ...advance,
      delivered_from_cash: (await this.deliveryCashOut(id)) !== null,
    };
  }

  // ─── STATE TRANSITIONS ───────────────────────────────

  async approve(id: number, dto: Partial<ApproveAdvanceDto>) {
    const context = this.getContext();
    const advance = await this.findOne(id);

    if (!validateAdvanceTransition(advance.status, 'approved')) {
      throw new VendixHttpException(ErrorCodes.ADV_STATUS_001);
    }

    const amount_approved =
      dto.amount_approved || Number(advance.amount_requested);
    const installments = dto.installments || advance.installments;
    const installment_value = this.round(amount_approved / installments);
    const now = new Date();
    await this.assertBookable('delivered', id, now);
    const origin = await this.resolveMoneyOrigin(dto);
    const event = await this.moneyEvent(advance, {
      amount: amount_approved,
      payment_source: origin.payment_source,
      bank_account_id: origin.bank_account_id,
      occurred_at: now,
    });
    const books = await this.stepBooks('delivered', id);

    await this.prisma.$transaction(async (tx: any) => {
      await this.updateIfUnchanged(tx, advance, {
        status: 'approved',
        amount_approved: new Prisma.Decimal(amount_approved),
        amount_pending: new Prisma.Decimal(amount_approved),
        installments,
        installment_value: new Prisma.Decimal(installment_value),
        approved_by_user_id: context.user_id || null,
        approved_at: now,
        notes: dto.notes || advance.notes,
      });

      await this.recordCashMovement(tx, origin.cash_session_id, {
        direction: 'out',
        amount: amount_approved,
        source_type: ADVANCE_CASH_SOURCE,
        source_id: id,
        advance_number: advance.advance_number,
        label: 'Entrega de anticipo',
      });

      await this.generateInstallmentSchedule(
        tx,
        id,
        amount_approved,
        installments,
        advance.frequency,
        new Date(advance.advance_date),
      );
      // Desde que se confirma, un pago o una cancelación ya ven esta entrega.
      if (books) {
        await this.accounting().reserveEmployeeAdvance('delivered', event, books, tx);
      }
    });

    this.logger.log(
      `Advance #${id} approved for ${amount_approved} with ${installments} installments`,
    );
    await this.notifyAccounting('delivered', event);
    return this.findOne(id);
  }

  async reject(id: number) {
    const advance = await this.findOne(id);

    if (!validateAdvanceTransition(advance.status, 'rejected')) {
      throw new VendixHttpException(ErrorCodes.ADV_STATUS_001);
    }

    // Si alguien lo aprobó mientras tanto, el dinero ya salió: no se rechaza.
    await this.prisma.$transaction((tx: any) =>
      this.updateIfUnchanged(tx, advance, { status: 'rejected' }),
    );

    this.logger.log(`Advance #${id} rejected`);
    return this.findOne(id);
  }

  async cancel(id: number, dto?: CancelAdvanceDto) {
    const advance = await this.findOne(id);

    if (!validateAdvanceTransition(advance.status, 'cancelled')) {
      throw new VendixHttpException(ErrorCodes.ADV_STATUS_001);
    }
    // Ya se canceló y una nómina anulada le devolvió su descuento: esa parte se
    // recibe como pago, porque la cancelación solo se registra una vez. Sin
    // cancelar, lo pagado más lo pendiente siempre suma lo aprobado; las cuotas
    // solas no bastan: pudo no quedar ninguna por cancelar.
    const accounted = this.round(
      Number(advance.amount_paid) + Number(advance.amount_pending),
    );
    if (
      accounted < Number(advance.amount_approved) ||
      advance.advance_installments?.some(({ status }) => status === 'cancelled')
    ) {
      throw new VendixHttpException(ErrorCodes.ADV_ALREADY_CANCELLED_001);
    }

    const delivered = advance.status !== 'pending';
    const outstanding = Number(advance.amount_pending);
    const returns_money = delivered && outstanding > 0;
    const now = new Date();
    if (returns_money) await this.assertBookable('cancelled', id, now);
    // El dinero vuelve a la caja de la que salió si sigue abierta, o a la que la
    // persona tenga abierta. Sin salida de caja no hay nada que devolverle.
    const cash_out = delivered ? await this.deliveryCashOut(id) : null;
    if (cash_out && cash_out.store_id !== this.getContext().store_id) {
      throw new VendixHttpException(
        ErrorCodes.ADV_CANCEL_OTHER_STORE_001,
        `El dinero de este adelanto salió de la caja de «${cash_out.store.name}». Cancélalo desde esa tienda para que vuelva a su caja.`,
      );
    }
    const cash_session_id = cash_out
      ? await this.expense_flow.resolveCashSession(
          dto?.cash_session_id,
          cash_out.session_id,
        )
      : null;
    const event = returns_money
      ? await this.moneyEvent(advance, { amount: outstanding, occurred_at: now })
      : null;
    const books = event ? await this.stepBooks('cancelled', id) : null;

    await this.prisma.$transaction(async (tx: any) => {
      await this.updateIfUnchanged(tx, advance, {
        status: 'cancelled',
        // Lo entregado vuelve completo: el empleado ya no debe nada.
        ...(delivered && { amount_pending: new Prisma.Decimal(0) }),
      });
      await this.recordCashMovement(tx, cash_session_id, {
        direction: 'in',
        amount: outstanding,
        source_type: ADVANCE_CASH_SOURCE,
        source_id: id,
        advance_number: advance.advance_number,
        label: 'Cancelación de anticipo',
      });

      await tx.employee_advance_installments.updateMany({
        where: {
          advance_id: id,
          status: { in: ['pending', 'overdue'] },
        },
        data: {
          status: 'cancelled',
          updated_at: new Date(),
        },
      });
      if (event && books) {
        await this.accounting().reserveEmployeeAdvance('cancelled', event, books, tx);
      }
    });

    this.logger.log(`Advance #${id} cancelled`);
    if (event) await this.notifyAccounting('cancelled', event);
    return this.findOne(id);
  }

  // ─── PAYMENTS ────────────────────────────────────────

  async registerManualPayment(id: number, dto: RegisterAdvancePaymentDto) {
    const advance = await this.findOne(id);
    this.assertPendingSeen(advance, dto.expected_pending);

    // Validate amount does not exceed pending
    const current_pending = Number(advance.amount_pending);
    if (dto.amount > current_pending) {
      throw new VendixHttpException(ErrorCodes.ADV_PAYMENT_001);
    }

    // Must be in approved or repaying state
    if (!['approved', 'repaying'].includes(advance.status)) {
      throw new VendixHttpException(ErrorCodes.ADV_STATUS_001);
    }
    await this.assertBookable('payment', id, dto.payment_date, dto.payment_source);

    const new_amount_paid = this.round(
      Number(advance.amount_paid) + dto.amount,
    );
    const new_amount_pending = this.round(current_pending - dto.amount);
    const new_status = new_amount_pending <= 0 ? 'paid' : 'repaying';
    const origin = await this.resolveMoneyOrigin(dto);

    const unpaid_event = await this.moneyEvent(advance, {
      amount: dto.amount,
      payment_date: dto.payment_date,
      payment_source: origin.payment_source,
      bank_account_id: origin.bank_account_id,
    });
    const books = await this.stepBooks('payment', id);

    const event = await this.prisma.$transaction(async (tx: any) => {
      // Update advance balances
      await this.updateIfUnchanged(tx, advance, {
        amount_paid: new Prisma.Decimal(new_amount_paid),
        amount_pending: new Prisma.Decimal(new_amount_pending),
        status: new_status as any,
        ...(new_status === 'paid' && { completed_at: new Date() }),
      });

      // Create payment record
      const payment = await tx.employee_advance_payments.create({
        data: {
          advance_id: id,
          amount: new Prisma.Decimal(dto.amount),
          payment_date: new Date(dto.payment_date),
          payment_type: 'manual',
          notes: dto.notes || null,
        },
      });

      await this.recordCashMovement(tx, origin.cash_session_id, {
        direction: 'in',
        amount: dto.amount,
        source_type: ADVANCE_PAYMENT_CASH_SOURCE,
        source_id: payment.id,
        advance_number: advance.advance_number,
        label: 'Pago de anticipo',
      });

      // Mark next pending installment as paid
      const installment_where: any = {
        advance_id: id,
        status: { in: ['pending', 'overdue'] },
      };
      if (dto.installment_id) {
        installment_where.id = dto.installment_id;
      }

      const target_installment =
        await tx.employee_advance_installments.findFirst({
          where: installment_where,
          orderBy: { installment_number: 'asc' },
        });

      if (target_installment) {
        await tx.employee_advance_installments.update({
          where: { id: target_installment.id },
          data: {
            status: 'paid',
            paid_at: new Date(),
            payment_id: payment.id,
            updated_at: new Date(),
          },
        });
      }
      const paid_event = { ...unpaid_event, payment_id: payment.id as number };
      if (books) {
        await this.accounting().reserveEmployeeAdvance('payment', paid_event, books, tx);
      }
      return paid_event;
    });

    this.logger.log(
      `Manual payment of ${dto.amount} registered for advance #${id}. Status: ${new_status}`,
    );
    await this.notifyAccounting('payment', event);
    return this.findOne(id);
  }

  // ─── PAYROLL INTEGRATION ─────────────────────────────

  /**
   * Calculate total deduction for an employee's active advances.
   * Called by PayrollCalculationService to get the installment amount.
   */
  async calculateDeductionForPayroll(employee_id: number): Promise<number> {
    const advances = await this.prisma.employee_advances.findMany({
      where: {
        employee_id,
        status: { in: ['approved', 'repaying'] },
      },
      select: {
        id: true,
        installment_value: true,
        amount_pending: true,
        advance_installments: {
          where: { status: { in: ['pending', 'overdue'] } },
          orderBy: { installment_number: 'asc' },
          take: 1,
          select: { amount: true },
        },
      },
    });

    let total = 0;
    for (const advance of advances) {
      const next_installment = advance.advance_installments[0];
      const installment_amount = next_installment
        ? Number(next_installment.amount)
        : Number(advance.installment_value);
      const deduction = Math.min(
        installment_amount,
        Number(advance.amount_pending),
      );
      total += deduction;
    }

    return this.round(total);
  }

  /**
   * Give back every advance deduction that a payroll run applied (N-08).
   * Used when a run is cancelled or recalculated: the paid amounts return to
   * the advance balance, its installments go back to pending and the
   * deduction payments are removed (they point at items that are replaced).
   * Idempotent: a run without deductions is a no-op.
   */
  async revertDeductionsForRun(payroll_run_id: number): Promise<void> {
    const payments = await this.prisma.employee_advance_payments.findMany({
      where: {
        payment_type: 'payroll_deduction',
        payroll_item: { payroll_run_id },
      },
      orderBy: { id: 'desc' },
    });

    if (payments.length === 0) return;

    await this.prisma.$transaction(async (tx: any) => {
      const advance_ids = payments.map(({ advance_id }) => advance_id);
      await this.lockAdvances(tx, Prisma.sql`id IN (${Prisma.join(advance_ids)})`);
      for (const payment of payments) {
        const advance = await tx.employee_advances.findFirst({
          where: { id: payment.advance_id },
        });
        if (!advance) continue;

        const amount = Number(payment.amount);
        const new_amount_paid = Math.max(
          this.round(Number(advance.amount_paid) - amount),
          0,
        );
        const new_amount_pending = this.round(
          Number(advance.amount_pending) + amount,
        );

        await tx.employee_advance_installments.updateMany({
          where: { payment_id: payment.id },
          data: {
            status: 'pending',
            paid_at: null,
            payment_id: null,
            payroll_item_id: null,
            updated_at: new Date(),
          },
        });

        await tx.employee_advances.update({
          where: { id: advance.id },
          data: {
            amount_paid: new Prisma.Decimal(new_amount_paid),
            amount_pending: new Prisma.Decimal(new_amount_pending),
            status: new_amount_paid > 0 ? 'repaying' : 'approved',
            completed_at: null,
          },
        });

        await tx.employee_advance_payments.delete({
          where: { id: payment.id },
        });
      }
    });

    this.logger.log(
      `Reverted ${payments.length} advance deduction(s) of payroll run #${payroll_run_id}`,
    );
  }

  /**
   * Apply a payroll deduction to an employee's active advances (FIFO order).
   * Called after payroll items are created. Returns what was really deducted:
   * less than `amount` when the advance was paid or cancelled meanwhile.
   */
  async applyPayrollDeduction(
    employee_id: number,
    payroll_item_id: number,
    amount: number,
  ): Promise<number> {
    if (amount <= 0) return 0;

    let remaining = amount;

    await this.prisma.$transaction(async (tx: any) => {
      await this.lockAdvances(tx, Prisma.sql`employee_id = ${employee_id}`);
      const advances = await tx.employee_advances.findMany({
        where: {
          employee_id,
          status: { in: ['approved', 'repaying'] },
        },
        orderBy: { advance_date: 'asc' },
      });

      for (const advance of advances) {
        if (remaining <= 0) break;

        const pending = Number(advance.amount_pending);
        const payment_amount = this.round(Math.min(remaining, pending));
        remaining = this.round(remaining - payment_amount);

        const new_amount_paid = this.round(
          Number(advance.amount_paid) + payment_amount,
        );
        const new_amount_pending = this.round(pending - payment_amount);
        const new_status = new_amount_pending <= 0 ? 'paid' : 'repaying';

        const payment_record = await tx.employee_advance_payments.create({
          data: {
            advance_id: advance.id,
            payroll_item_id,
            amount: new Prisma.Decimal(payment_amount),
            payment_date: new Date(),
            payment_type: 'payroll_deduction',
            notes: `Payroll deduction - item #${payroll_item_id}`,
          },
        });

        await tx.employee_advances.update({
          where: { id: advance.id },
          data: {
            amount_paid: new Prisma.Decimal(new_amount_paid),
            amount_pending: new Prisma.Decimal(new_amount_pending),
            status: new_status as any,
            ...(new_status === 'paid' && { completed_at: new Date() }),
          },
        });

        // Mark installment(s) as paid
        let deduction_remaining = payment_amount;
        while (deduction_remaining > 0) {
          const next_installment =
            await tx.employee_advance_installments.findFirst({
              where: {
                advance_id: advance.id,
                status: { in: ['pending', 'overdue'] },
              },
              orderBy: { installment_number: 'asc' },
            });

          if (!next_installment) break;

          await tx.employee_advance_installments.update({
            where: { id: next_installment.id },
            data: {
              status: 'paid',
              paid_at: new Date(),
              payment_id: payment_record.id,
              payroll_item_id,
              updated_at: new Date(),
            },
          });

          deduction_remaining = this.round(
            deduction_remaining - Number(next_installment.amount),
          );
        }

        this.logger.log(
          `Payroll deduction of ${payment_amount} applied to advance #${advance.id}. ` +
            `New pending: ${new_amount_pending}. Status: ${new_status}`,
        );
      }
    });
    return this.round(amount - remaining);
  }

  async payInstallment(
    advance_id: number,
    installment_id: number,
    dto: RegisterAdvancePaymentDto,
  ) {
    const advance = await this.findOne(advance_id);
    this.assertPendingSeen(advance, dto.expected_pending);

    if (!['approved', 'repaying'].includes(advance.status)) {
      throw new VendixHttpException(ErrorCodes.ADV_STATUS_001);
    }

    const installment =
      await this.prisma.employee_advance_installments.findFirst({
        where: { id: installment_id, advance_id },
      });

    if (!installment) {
      throw new VendixHttpException(ErrorCodes.ADV_INSTALLMENT_001);
    }

    if (installment.status === 'paid') {
      throw new VendixHttpException(ErrorCodes.ADV_INSTALLMENT_002);
    }
    if (installment.status === 'cancelled') {
      throw new VendixHttpException(ErrorCodes.ADV_INSTALLMENT_003);
    }

    const payment_amount = dto.amount || Number(installment.amount);
    const current_pending = Number(advance.amount_pending);

    if (payment_amount > current_pending) {
      throw new VendixHttpException(ErrorCodes.ADV_PAYMENT_001);
    }
    await this.assertBookable(
      'payment',
      advance_id,
      dto.payment_date,
      dto.payment_source,
    );

    const new_amount_paid = this.round(
      Number(advance.amount_paid) + payment_amount,
    );
    const new_amount_pending = this.round(current_pending - payment_amount);
    const new_status = new_amount_pending <= 0 ? 'paid' : 'repaying';
    const origin = await this.resolveMoneyOrigin(dto);

    const unpaid_event = await this.moneyEvent(advance, {
      amount: payment_amount,
      payment_date: dto.payment_date,
      payment_source: origin.payment_source,
      bank_account_id: origin.bank_account_id,
    });
    const books = await this.stepBooks('payment', advance_id);

    const event = await this.prisma.$transaction(async (tx: any) => {
      await this.updateIfUnchanged(tx, advance, {
        amount_paid: new Prisma.Decimal(new_amount_paid),
        amount_pending: new Prisma.Decimal(new_amount_pending),
        status: new_status as any,
        ...(new_status === 'paid' && { completed_at: new Date() }),
      });

      const payment = await tx.employee_advance_payments.create({
        data: {
          advance_id,
          amount: new Prisma.Decimal(payment_amount),
          payment_date: new Date(dto.payment_date),
          payment_type: 'manual',
          notes: dto.notes || null,
        },
      });

      await this.recordCashMovement(tx, origin.cash_session_id, {
        direction: 'in',
        amount: payment_amount,
        source_type: ADVANCE_PAYMENT_CASH_SOURCE,
        source_id: payment.id,
        advance_number: advance.advance_number,
        label: 'Pago de anticipo',
      });

      await tx.employee_advance_installments.update({
        where: { id: installment_id },
        data: {
          status: 'paid',
          paid_at: new Date(),
          payment_id: payment.id,
          updated_at: new Date(),
        },
      });
      const paid_event = { ...unpaid_event, payment_id: payment.id as number };
      if (books) {
        await this.accounting().reserveEmployeeAdvance('payment', paid_event, books, tx);
      }
      return paid_event;
    });

    this.logger.log(
      `Installment #${installment_id} paid for advance #${advance_id}`,
    );
    await this.notifyAccounting('payment', event);
    return this.findOne(advance_id);
  }

  // ─── STATS ───────────────────────────────────────────

  async getStats() {
    const [
      total_active,
      total_pending_approval,
      active_advances,
      month_payments,
    ] = await Promise.all([
      this.prisma.employee_advances.count({
        where: {
          ...this.visibilityWhere(),
          status: { in: ['approved', 'repaying'] },
        },
      }),
      this.prisma.employee_advances.count({
        where: { ...this.visibilityWhere(), status: 'pending' },
      }),
      this.prisma.employee_advances.findMany({
        where: {
          ...this.visibilityWhere(),
          status: { in: ['approved', 'repaying'] },
        },
        select: { amount_pending: true },
      }),
      this.prisma.employee_advance_payments.findMany({
        where: {
          created_at: {
            gte: new Date(new Date().getFullYear(), new Date().getMonth(), 1),
          },
        },
        select: { amount: true },
      }),
    ]);

    const total_amount_pending = active_advances.reduce(
      (sum, a) => sum + Number(a.amount_pending),
      0,
    );
    const total_deducted_this_month = month_payments.reduce(
      (sum, p) => sum + Number(p.amount),
      0,
    );

    return {
      total_active,
      total_pending_approval,
      total_amount_pending: this.round(total_amount_pending),
      total_deducted_this_month: this.round(total_deducted_this_month),
    };
  }

  async getEmployeeAdvanceSummary(employee_id: number) {
    const advances = await this.prisma.employee_advances.findMany({
      where: {
        ...this.visibilityWhere(),
        employee_id,
        status: { in: ['approved', 'repaying'] },
      },
      select: { amount_pending: true, installment_value: true },
    });

    const total_pending = advances.reduce(
      (sum, a) => sum + Number(a.amount_pending),
      0,
    );
    const monthly_deduction = advances.reduce(
      (sum, a) =>
        sum + Math.min(Number(a.installment_value), Number(a.amount_pending)),
      0,
    );

    return {
      active_advances: advances.length,
      total_pending: this.round(total_pending),
      monthly_deduction: this.round(monthly_deduction),
    };
  }
}
