import { Injectable } from '@nestjs/common';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { CASH_AMOUNTS_PERMISSION, VendixWhatsappNoticeKey } from './vendix-whatsapp-notices';

export interface VendixWhatsappNoticeContent {
  detail: string;
  /** Pantalla que abre «Ver detalle», con sesión. */
  path: string;
}

/**
 * Texto corto de cada aviso. Se arma con los datos y no con el texto de la
 * campana: ese nombra al cliente, y los datos de clientes no van por WhatsApp.
 */
@Injectable()
export class VendixWhatsappContentService {
  constructor(private readonly prisma: GlobalPrismaService) {}

  /** `null` = lo que originó el aviso ya no existe en esta tienda. */
  async build(
    store_id: number,
    notice: VendixWhatsappNoticeKey,
    data: Record<string, unknown>,
    permissions: Set<string>,
  ): Promise<VendixWhatsappNoticeContent | null> {
    switch (notice) {
      case 'new_order': {
        const order = await this.prisma.orders.findFirst({
          where: { id: Number(data.order_id) || 0, store_id },
          select: { id: true, order_number: true, grand_total: true },
        });
        return (
          order && {
            detail: `pedido ${order.order_number} por ${money(order.grand_total)}`,
            path: `/admin/orders/${order.id}`,
          }
        );
      }
      case 'payment_pending': {
        const amount = Number(data.amount);
        return {
          detail: `comprobante de transferencia${amount > 0 ? ` por ${money(amount)}` : ''}${
            data.review_reminder_day ? ' que sigue sin revisar' : ''
          }`,
          path: '/admin/reservations/payment-requests',
        };
      }
      case 'low_stock': {
        const product = await this.prisma.products.findFirst({
          where: { id: Number(data.product_id) || 0, store_id },
          select: { id: true, name: true },
        });
        const quantity = Number(data.quantity) || 0;
        return (
          product && {
            detail: `${quantity === 1 ? 'queda 1 unidad' : `quedan ${number(quantity)} unidades`} de ${product.name}`,
            path: `/admin/inventory/stock/${product.id}`,
          }
        );
      }
      case 'cash_discrepancy': {
        const session = await this.prisma.withoutScope().cash_register_sessions.findFirst({
          where: { id: Number(data.session_id) || 0, store_id },
          select: { register: { select: { name: true } } },
        });
        if (!session) return null;
        const register = session.register?.name ?? 'la caja';
        // Sin `difference`, el cierre fue ciego: el monto no se le muestra a nadie.
        const difference = Number(data.difference);
        const amount =
          Number.isFinite(difference) && difference !== 0 && permissions.has(CASH_AMOUNTS_PERMISSION);
        return {
          detail: amount
            ? `${difference < 0 ? 'faltan' : 'sobran'} ${money(Math.abs(difference))} en ${register}`
            : `${register} no cuadró`,
          path: cashSessionPath(Number(data.session_id)),
        };
      }
    }
  }
}

/** Cajas, con el detalle de esa sesión abierto. */
export function cashSessionPath(session_id: number): string {
  return `/admin/cash-registers?cash_session=${session_id}`;
}

function number(value: number): string {
  return value.toLocaleString('es-CO', { maximumFractionDigits: 2 });
}

function money(value: unknown): string {
  return `$${number(Number(value) || 0)}`;
}
