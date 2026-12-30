import type { PrismaClient } from '@prisma/client';
import { isLoyaltyOpen, readLoyaltySwitches } from '../settings/loyalty-settings.service';

type Db = Pick<
  PrismaClient,
  | 'platform_settings'
  | 'store_loyalty_settings'
  | 'loyalty_evaluations'
  | 'loyalty_program_versions'
  | 'loyalty_ledger'
  | 'loyalty_rewards'
>;

interface TicketReward {
  reward_type: string;
  reward_value: unknown;
  product_name: string | null;
  expires_at: Date | null;
}

const money = (value: unknown): string => `$${Number(value ?? 0).toLocaleString('es-CO')}`;

function rewardText({ reward_type, reward_value, product_name, expires_at }: TicketReward, tz: string): string {
  const what =
    reward_type === 'percent'
      ? `${Number(reward_value)} % de descuento`
      : reward_type === 'fixed'
        ? `${money(reward_value)} de descuento`
        : reward_type === 'store_credit'
          ? `${money(reward_value)} de saldo a favor`
          : `${product_name ?? 'Producto'} gratis`;
  if (!expires_at) return what;
  const day = expires_at.toLocaleDateString('es-CO', { day: 'numeric', month: 'long', timeZone: tz });
  return `${what}, hasta el ${day}`;
}

/**
 * «Tarjeta de fidelidad: 8 de 8. Ganaste: Hamburguesa gratis, hasta el 28 de enero», como
 * quedó con esa venta. `null` si no tiene tarjeta, falta calcularla o la función está apagada.
 * Con la orden a nombre de otro (o de nadie) tampoco sale: el enlace no se ha confirmado y
 * el papel mostraría el avance del dueño del celular.
 */
export async function loyaltyTicketText(
  db: Db,
  order: { id: number; store_id: number; customer_id: number | null },
  tz: string,
): Promise<string | null> {
  if (order.customer_id == null) return null;
  const source = { source_type: 'order', source_id: order.id };
  const sale = await db.loyalty_evaluations.findUnique({
    where: { source_type_source_id: source },
    select: {
      reason_code: true,
      version: true,
      account: {
        select: {
          id: true, customer_id: true, program_id: true, status: true, stamps_balance: true,
          cycle_version: { select: { stamps_required: true } },
        },
      },
    },
  });
  const account = sale?.account;
  if (!account || account.customer_id !== order.customer_id || account.status !== 'active') return null;
  if (sale.reason_code === 'not_paid' || sale.reason_code === 'sale_void') return null;
  if (!isLoyaltyOpen(await readLoyaltySwitches(db, order.store_id))) return null;

  const [version, rewards, last] = await Promise.all([
    sale.version > 0
      ? db.loyalty_program_versions.findUnique({
          where: { program_id_version: { program_id: account.program_id, version: sale.version } },
          select: { stamps_required: true },
        })
      : null,
    db.loyalty_rewards.findMany({
      where: {
        account_id: account.id,
        earned_source_type: 'order',
        earned_source_id: order.id,
        status: { not: 'voided' },
      },
      orderBy: { id: 'asc' },
      select: { reward_type: true, reward_value: true, product_name: true, expires_at: true },
    }),
    db.loyalty_ledger.findFirst({
      where: { account_id: account.id, ...source },
      orderBy: { id: 'desc' },
      select: { id: true },
    }),
  ]);
  const required = (version ?? account.cycle_version).stamps_required;
  if (rewards.length) {
    const won = rewards.map((reward) => rewardText(reward, tz)).join(' · ');
    return `Tarjeta de fidelidad: ${required} de ${required}. Ganaste: ${won}`;
  }
  // Al reimprimir, el avance que tenía con esa compra y no el de hoy.
  const balance = last
    ? ((
        await db.loyalty_ledger.aggregate({
          where: { account_id: account.id, id: { lte: last.id } },
          _sum: { stamps: true },
        })
      )._sum.stamps ?? 0)
    : account.stamps_balance;
  return `Tarjeta de fidelidad: ${Math.min(Math.max(balance, 0), required)} de ${required}`;
}
