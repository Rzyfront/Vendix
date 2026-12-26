import type { Prisma } from '@prisma/client';
import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { AP_OWED_STATUSES } from './ap-due-window.util';

export interface PendingInstallment {
  id: number;
  scheduled_date: Date;
  /** Lo que falta de la cuota, sin pasar de lo que se debe en su cuenta. */
  pending_amount: number;
}

const cents = (value: unknown) => Math.round(Number(value ?? 0) * 100);

/**
 * Cuotas programadas que todavía se deben. Entre todas las de una cuenta nunca
 * suman más que su saldo: el plan de una compra se copia completo con la primera
 * recepción, aunque solo se deba lo recibido.
 *
 * Qué cuotas se recortan:
 *  - Un pago que no quedó anotado en ninguna cuota ya cubrió las más antiguas.
 *    Con el plan de una compra no aplica: sus pagos siempre se anotan allá.
 *  - El resto del exceso (mercancía sin recibir) se quita de las últimas.
 *
 * `accounts` limita las cuentas, nunca las cuotas de una cuenta: el recorte
 * necesita verlas todas.
 */
export async function pendingInstallments(
  prisma: Pick<StorePrismaService, 'ap_payment_schedules'>,
  accounts: Prisma.accounts_payableWhereInput = {},
): Promise<PendingInstallment[]> {
  const rows = await prisma.ap_payment_schedules.findMany({
    where: { accounts_payable: { ...accounts, status: { in: AP_OWED_STATUSES } } },
    select: {
      id: true,
      scheduled_date: true,
      status: true,
      amount: true,
      paid_amount: true,
      purchase_order_schedule: { select: { id: true } },
      accounts_payable: { select: { id: true, balance: true, paid_amount: true } },
    },
    orderBy: [{ scheduled_date: 'asc' }, { id: 'asc' }],
  });

  const by_account = new Map<number, typeof rows>();
  for (const row of rows) {
    const list = by_account.get(row.accounts_payable.id) ?? [];
    list.push(row);
    by_account.set(row.accounts_payable.id, list);
  }

  const result: PendingInstallment[] = [];
  for (const all of by_account.values()) {
    const account = all[0].accounts_payable;
    const installments = all
      .filter((s) => s.status === 'scheduled')
      .map((s) => ({
        id: s.id,
        scheduled_date: s.scheduled_date,
        pending: Math.max(cents(s.amount) - cents(s.paid_amount), 0),
      }));
    const trim = (list: typeof installments, amount: number) => {
      for (const s of list) {
        const cut = Math.min(s.pending, amount);
        s.pending -= cut;
        amount -= cut;
      }
    };

    const planned = installments.reduce((sum, s) => sum + s.pending, 0);
    const excess = Math.max(planned - Math.max(cents(account.balance), 0), 0);
    const noted = all.reduce(
      (sum, s) => sum + cents(s.status === 'processed' ? s.amount : s.paid_amount),
      0,
    );
    const paid_unnoted = all.some((s) => s.purchase_order_schedule)
      ? 0
      : Math.max(cents(account.paid_amount) - noted, 0);
    const already_paid = Math.min(excess, paid_unnoted);
    trim(installments, already_paid);
    trim([...installments].reverse(), excess - already_paid);

    for (const { id, scheduled_date, pending } of installments) {
      if (pending > 0) result.push({ id, scheduled_date, pending_amount: pending / 100 });
    }
  }
  return result;
}

/** Suma al centavo de lo que falta de unas cuotas. */
export function sumInstallments(installments: PendingInstallment[]): number {
  return installments.reduce((sum, s) => sum + cents(s.pending_amount), 0) / 100;
}
