import { Injectable, inject } from '@angular/core';

import { TenantFacade } from '../../../../core/store/tenant/tenant.facade';
import { CurrencyFormatService } from '../../../../shared/pipes/currency';
import { ToastService } from '../../../../shared/components/toast/toast.service';
import { sumGrossSubtotal } from '../utils/gross-subtotal.util';
import { parseVariantAttributes } from '../../../../shared/utils/variant-attributes.util';

/**
 * «Color: Azul, Talla: S» (como el resumen del invitado); vacío si la
 * variante no trae atributos.
 */
function variantLabel(raw: unknown): string {
  return parseVariantAttributes(raw)
    .map((a) => {
      const name = a.name ? a.name.charAt(0).toUpperCase() + a.name.slice(1) : '';
      return name ? `${name}: ${a.value}` : a.value;
    })
    .join(', ');
}

/** Lo que el mensaje necesita de la orden ya creada (respuesta del backend). */
export interface WhatsappOrderSummary {
  order_number: string;
  total: number;
  subtotal?: number;
  tax_amount?: number;
  discount_amount?: number;
  shipping_cost?: number;
  subtotal_gross?: number;
  items?: Array<{
    name: string;
    variant_sku: string | null;
    /** Atributos de la variante (JSON o texto); van en vez del SKU. */
    variant_attributes?: string | null;
    /** Nombres de las adiciones cobradas (el precio de la línea ya las suma). */
    addons?: string[];
    quantity: number;
    total_price: number;
    unit_price_gross?: number;
    total_price_gross?: number;
    cancelled_at?: string | null;
  }>;
}

export interface WhatsappOrderMessageOptions {
  /** Nombre del comprador para el saludo; vacío = saludo genérico. */
  customerName?: string;
  contactName?: string;
  contactPhone?: string;
  /** Dirección suelta, cuando no viene ya en `deliveryLines`. */
  address?: { line1: string; line2?: string; city: string; state: string };
  /** Entrega, dirección y reservas, una por línea. */
  deliveryLines?: string[];
  /** Forma de pago y su estado («Transferencia (pendiente)»). */
  payment?: string;
  /** Rescate sin tarifa: el envío lo define la tienda y el total va sin él. */
  pendingShipping?: boolean;
}

/**
 * Mensaje con el que el cliente llega al WhatsApp de la tienda cuando su
 * pedido YA está creado (QUI-1543). Se arma desde la orden del servidor (lo
 * realmente comprado), nunca desde el carrito. El «Pitch recomendado» de la
 * tienda (`ecommerce.checkout.whatsapp_pitch`) NUNCA va en el mensaje
 * (decisión de Rafael): siempre el saludo del cliente.
 */
@Injectable({ providedIn: 'root' })
export class WhatsappOrderMessageService {
  private readonly tenantFacade = inject(TenantFacade);
  private readonly currency = inject(CurrencyFormatService);
  private readonly toast = inject(ToastService);

  /** La tienda eligió «Enviar al cliente a WhatsApp al terminar» y tiene número. */
  enabled(): boolean {
    return (
      !!this.tenantFacade.getCurrentDomainConfig()?.customConfig?.ecommerce
        ?.checkout?.whatsapp_checkout && !!this.storePhone()
    );
  }

  /** Enlace al chat de la tienda con el pedido escrito; '' sin número. */
  chatUrl(order: WhatsappOrderSummary, opts: WhatsappOrderMessageOptions = {}): string {
    const phone = this.storePhone();
    return phone
      ? `https://wa.me/${phone}?text=${encodeURIComponent(this.buildText(order, opts))}`
      : '';
  }

  /** En la misma pestaña: ningún navegador lo bloquea y «atrás» vuelve al pedido. */
  open(url: string): void {
    window.location.assign(url);
  }

  /** Número de la tienda (solo dígitos); vacío si no hay. */
  storePhone(): string {
    const config = this.tenantFacade.getCurrentDomainConfig();
    return (
      config?.customConfig?.ecommerce?.checkout?.whatsapp_number || ''
    ).replace(/\D/g, '');
  }

  buildText(
    order: WhatsappOrderSummary,
    opts: WhatsappOrderMessageOptions = {},
  ): string {
    const config = this.tenantFacade.getCurrentDomainConfig();
    const storeName =
      config?.customConfig?.branding?.name || config?.store_name || 'la tienda';
    const fmt = (v: number) => this.currency.format(v);
    // Variante por sus atributos («Color: Azul»); el SKU solo si no hay
    // atributos. Las adiciones van debajo de la línea («+ Extra queso»),
    // como en el detalle del admin.
    const itemLines = (order.items ?? [])
      .map((i) => {
        const variant = variantLabel(i.variant_attributes) || i.variant_sku;
        const addons = (i.addons ?? [])
          .filter((a) => !!a?.trim())
          .map((a) => `\n      + ${a.trim()}`)
          .join('');
        return `  - ${i.name}${variant ? ' (' + variant + ')' : ''} x${i.quantity} — ${fmt(Number(i.total_price_gross ?? i.total_price))}${addons}`;
      })
      .join('\n');
    // Subtotal con impuesto incluido (lo que vio el cliente). Nunca neto.
    const grossSubtotal =
      order.subtotal_gross != null
        ? Number(order.subtotal_gross)
        : order.items?.length
          ? sumGrossSubtotal(order.items)
          : Number(order.subtotal ?? 0) + Number(order.tax_amount ?? 0);
    const shippingCost = Number(order.shipping_cost ?? 0);
    const discountAmount = Number(order.discount_amount ?? 0);
    const pending = !!opts.pendingShipping;
    const customerName = opts.customerName?.trim() ?? '';
    const header = customerName
      ? `Hola, soy *${customerName}*! Ya hice mi pedido en *${storeName}* 🛒`
      : `Hola! Ya hice mi pedido en *${storeName}* 🛒`;
    // Productos + envío − descuento = Total.
    const blocks = [
      [header],
      [`*Pedido:* ${order.order_number}`],
      itemLines ? [`*Productos:*\n${itemLines}`] : [],
      [
        opts.contactName ? `*Cliente:* ${opts.contactName}` : '',
        opts.contactPhone ? `*Teléfono:* ${opts.contactPhone}` : '',
        ...(opts.deliveryLines ?? []),
        opts.address
          ? `*Dirección:* ${[
              opts.address.line1,
              opts.address.line2,
              opts.address.city,
              opts.address.state,
            ]
              .filter(Boolean)
              .join(', ')}`
          : '',
      ],
      [
        pending ? '*Envío:* por definir con la tienda' : '',
        pending ? `*Subtotal:* ${fmt(grossSubtotal)}` : '',
        !pending && shippingCost > 0 ? `*Envío:* ${fmt(shippingCost)}` : '',
        discountAmount > 0 ? `*Descuento:* -${fmt(discountAmount)}` : '',
      ],
      [
        opts.payment ? `*Forma de pago:* ${opts.payment}` : '',
        `${pending ? '*Total (sin envío):*' : '*Total:*'} ${fmt(Number(order.total))}`,
      ],
      ['Quedo pendiente de la confirmación. ¡Gracias!'],
    ];
    return blocks
      .map((lines) => lines.filter(Boolean).join('\n'))
      .filter(Boolean)
      .join('\n\n');
  }

  /**
   * Copia el pedido y abre el WhatsApp de la tienda con ese texto. La orden
   * YA existe: si la tienda no tiene número o el navegador bloquea la
   * ventana, se avisa (con botón «Abrir WhatsApp») y la venta no se pierde.
   */
  send(order: WhatsappOrderSummary, opts: WhatsappOrderMessageOptions = {}): void {
    const phone = this.storePhone();
    if (!phone) {
      this.toast.warning(
        'La tienda no tiene un WhatsApp configurado. Tu pedido quedó registrado.',
        'Pedido creado',
      );
      return;
    }
    const text = this.buildText(order, opts);
    const url = `https://wa.me/${phone}?text=${encodeURIComponent(text)}`;
    // Copia best-effort ANTES de abrir la pestaña (necesita la página con
    // foco): sin Clipboard API el `execCommand` ya corrió síncrono al volver
    // de `writeClipboard`. Si falla, WhatsApp se abre igual: el texto va en
    // `?text=`.
    this.writeClipboard(text).then(
      () =>
        this.toast.success(
          'Si WhatsApp no lo muestra escrito, pégalo en el chat.',
          'Pedido copiado',
        ),
      () => undefined,
    );
    const popup = window.open(url, '_blank');
    if (!popup) {
      this.toast.warning(
        'Tu pedido quedó registrado. Tu navegador bloqueó la ventana de WhatsApp.',
        {
          title: 'Pedido creado',
          action: {
            label: 'Abrir WhatsApp',
            // Click del comprador = gesto válido: el navegador ya no bloquea.
            onClick: () => {
              window.open(url, '_blank');
            },
          },
        },
      );
    }
  }

  /**
   * Copia texto al portapapeles, best-effort: con Clipboard API (contexto
   * seguro) se intenta y, si la niega, `execCommand('copy')`; sin ella (o en
   * contexto no seguro) `execCommand('copy')` corre SÍNCRONO, así queda hecho
   * antes de un `window.open` posterior. Rechaza solo si todo falla.
   */
  writeClipboard(text: string): Promise<void> {
    const legacyCopy = (): void => {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      try {
        ta.select();
        if (!document.execCommand('copy')) throw new Error('copy failed');
      } finally {
        document.body.removeChild(ta);
      }
    };
    if (window.isSecureContext !== false && navigator.clipboard?.writeText) {
      return navigator.clipboard.writeText(text).catch(() => legacyCopy());
    }
    try {
      legacyCopy();
      return Promise.resolve();
    } catch (err) {
      return Promise.reject(err);
    }
  }
}
