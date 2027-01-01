import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { ScheduleApPaymentDto } from '../dto/schedule-ap-payment.dto';
import { AP_OWED_STATUSES, apDueWindow } from '../utils/ap-due-window.util';
import { pendingInstallments } from '../utils/ap-pending-installments.util';
import { withPurchaseOrderNumber } from '../utils/ap-source-number.util';
import { refreshInstallmentDueDate } from '../utils/ap-due-date.util';
import { lockPurchaseOrderRow } from '../../orders/purchase-orders/purchase-order-row-lock';

@Injectable()
export class ApSchedulingService {
  constructor(private readonly prisma: StorePrismaService) {}

  // ─── SCHEDULE PAYMENT ──────────────────────────────────────
  async schedulePayment(ap_id: number, dto: ScheduleApPaymentDto) {
    const ap = await this.prisma.accounts_payable.findFirst({
      where: { id: ap_id },
    });

    if (!ap) {
      throw new NotFoundException(`Cuenta por pagar #${ap_id} no encontrada`);
    }

    if (['paid', 'written_off', 'cancelled'].includes(ap.status)) {
      throw new BadRequestException(
        `No se puede programar un pago en una cuenta con estado "${ap.status}"`,
      );
    }

    if (dto.amount > Number(ap.balance)) {
      throw new BadRequestException(
        `El monto programado ($${dto.amount}) excede el saldo pendiente ($${Number(ap.balance)})`,
      );
    }

    return this.prisma.$transaction(async (tx) => {
      // La toca para turnarse con quien la cancele al mismo tiempo (deshacer una importación).
      const { count } = await tx.accounts_payable.updateMany({
        where: {
          id: ap_id,
          organization_id: ap.organization_id,
          status: { notIn: ['paid', 'written_off', 'cancelled'] },
        },
        data: { updated_at: new Date() },
      });
      if (count === 0) {
        throw new BadRequestException(
          'La cuenta cambió mientras programabas el pago: vuelve a abrirla',
        );
      }
      return tx.ap_payment_schedules.create({
        data: {
          accounts_payable_id: ap_id,
          scheduled_date: new Date(dto.scheduled_date),
          amount: dto.amount,
          status: 'scheduled',
        },
      });
    });
  }

  // ─── GET SCHEDULED PAYMENTS ────────────────────────────────
  async getScheduledPayments(query: {
    page?: number;
    limit?: number;
    status?: string;
  }) {
    const { page = 1, limit = 20, status } = query;

    const where: any = {};
    if (status) where.status = status;

    const [data, total] = await Promise.all([
      this.prisma.ap_payment_schedules.findMany({
        where,
        include: {
          accounts_payable: {
            select: {
              id: true,
              document_number: true,
              balance: true,
              supplier_id: true,
              supplier: {
                select: { id: true, name: true },
              },
            },
          },
        },
        skip: (page - 1) * limit,
        take: limit,
        orderBy: { scheduled_date: 'asc' },
      }),
      this.prisma.ap_payment_schedules.count({ where }),
    ]);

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

  // ─── CANCEL SCHEDULE ───────────────────────────────────────
  async cancelSchedule(schedule_id: number) {
    const schedule = await this.prisma.ap_payment_schedules.findFirst({
      where: { id: schedule_id },
      include: { purchase_order_schedule: { select: { purchase_order_id: true } } },
    });

    if (!schedule) {
      throw new NotFoundException(
        `Pago programado #${schedule_id} no encontrado`,
      );
    }

    if (schedule.status !== 'scheduled') {
      throw new BadRequestException(
        `Solo se pueden cancelar pagos con estado "scheduled", estado actual: "${schedule.status}"`,
      );
    }

    const order_id = schedule.purchase_order_schedule?.purchase_order_id;
    if (!order_id) {
      return this.prisma.ap_payment_schedules.update({
        where: { id: schedule_id },
        data: { status: 'cancelled' },
      });
    }
    // QUI-1453 — era una cuota de la compra: la cuenta ya no vence con ella.
    return this.prisma.$transaction(async (tx) => {
      const due_terms = await lockPurchaseOrderRow(tx, order_id);
      // Se repite la condición: entretanto un pago pudo saldarla.
      const { count } = await tx.ap_payment_schedules.updateMany({
        where: { id: schedule_id, status: 'scheduled' },
        data: { status: 'cancelled' },
      });
      if (count === 0) {
        throw new BadRequestException(
          'Este pago programado cambió mientras lo cancelabas. Actualiza la cuenta para ver su estado.',
        );
      }
      await refreshInstallmentDueDate(tx, schedule.accounts_payable_id, due_terms);
      return tx.ap_payment_schedules.findUniqueOrThrow({ where: { id: schedule_id } });
    });
  }

  // ─── UPCOMING SCHEDULES ────────────────────────────────────
  async getUpcomingSchedules(days: number = 7) {
    // Una cuota que ya no se debe (`pendingInstallments`) no es un vencimiento.
    const pending = new Map(
      (await pendingInstallments(this.prisma)).map((s) => [s.id, s.pending_amount]),
    );
    const found = await this.prisma.ap_payment_schedules.findMany({
      where: {
        status: 'scheduled',
        scheduled_date: await apDueWindow(this.prisma, days),
        accounts_payable: { status: { in: AP_OWED_STATUSES } },
      },
      include: {
        accounts_payable: {
          select: {
            id: true,
            organization_id: true,
            source_type: true,
            source_id: true,
            document_number: true,
            balance: true,
            priority: true,
            supplier_id: true,
            supplier: {
              select: { id: true, name: true },
            },
          },
        },
      },
      orderBy: { scheduled_date: 'asc' },
    });
    const schedules = found.filter((s) => pending.has(s.id));

    const accounts = await withPurchaseOrderNumber<
      (typeof schedules)[number]['accounts_payable']
    >(
      this.prisma,
      schedules.map((s) => s.accounts_payable),
    );
    return schedules.map((s, i) => ({
      ...s,
      pending_amount: pending.get(s.id) as number,
      accounts_payable: accounts[i],
    }));
  }
}
