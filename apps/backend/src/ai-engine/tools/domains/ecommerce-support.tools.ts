import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { RegisteredTool } from '../interfaces/tool.interface';
import { CartService } from '../../../domains/ecommerce/cart/cart.service';
import { CartSummaryDto } from '../../../domains/ecommerce/cart/dto/cart.dto';
import { CheckoutService } from '../../../domains/ecommerce/checkout/checkout.service';
import { CouponPreviewDto } from '../../../domains/ecommerce/checkout/dto/checkout.dto';
import { describeToolError } from '../tool-error-guide';

export interface EcommerceSupportToolDeps {
  cartService: CartService;
  checkoutService: CheckoutService;
}

const SHIPPING_TYPES = [
  'pickup',
  'own_fleet',
  'carrier',
  'custom',
  'third_party_provider',
] as const;

function toValidatedDto<T extends object>(
  DtoClass: new () => T,
  plain: Record<string, unknown>,
): { ok: true; dto: T } | { ok: false; message: string } {
  const dto = plainToInstance(DtoClass, plain, {
    enableImplicitConversion: true,
  });
  const errors = validateSync(dto, {
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  if (!errors.length) return { ok: true, dto };
  const details = errors
    .flatMap((entry) => Object.values(entry.constraints ?? {}))
    .join('; ');
  return {
    ok: false,
    message: `Los datos no pasaron la validación: ${details || 'revisa los campos enviados'}.`,
  };
}

/**
 * O-44 / O-45 — Soporte ecommerce buyer-side, solo diagnóstico merchant (P2).
 *
 * El merchant pregunta "¿por qué no cierra la venta?": estas dos lecturas
 * cotizan un carrito ajeno y listan las opciones de checkout SIN tocar
 * carritos persistidos ni crear órdenes. `items` es un snapshot que dicta el
 * comprador (o que el merchant copia del reclamo): con líneas, `getCartSummary`
 * cotiza sobre el DTO y nunca lee el carrito en sesión — por eso `items` es
 * obligatorio aquí, para no cotizar por accidente el carrito propio del
 * merchant autenticado.
 */
export function createEcommerceSupportTools(
  deps: EcommerceSupportToolDeps,
): RegisteredTool[] {
  const { cartService, checkoutService } = deps;

  return [
    // ─── O-44: get_cart_summary (READ) ─────────────────────────────────
    {
      name: 'get_cart_summary',
      version: '1',
      domain: 'ecommerce-support',
      readOnly: true,
      description:
        'Calcula cuánto pagaría un comprador de la tienda en línea por las líneas de su carrito: subtotal, descuentos automáticos de promociones y cuánto le falta para el siguiente tramo. Úsala para «¿por qué no le aplicó el descuento a este cliente?». No la uses para ver métodos de entrega y pago o probar un cupón (get_checkout_options). Requiere items con las líneas del carrito del comprador; sin ellas cotizarías tu propio carrito. No toca ningún carrito guardado ni crea órdenes. Devuelve subtotal, descuento, total a pagar y promociones aplicadas; los productos que no existen se omiten del cálculo sin aviso.',
      parameters: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            description:
              'Líneas del carrito del comprador: product_id, quantity y product_variant_id o price_tier_id opcionales.',
            items: {
              type: 'object',
              properties: {
                product_id: { type: 'number' },
                product_variant_id: { type: 'number' },
                quantity: { type: 'number' },
                price_tier_id: { type: 'number' },
              },
              required: ['product_id', 'quantity'],
            },
          },
        },
        required: ['items'],
      },
      requiredPermissions: ['store:ecommerce:read'],
      handler: async (args, context) => {
        if (!context.store_id && !context.organization_id) {
          return JSON.stringify({
            error:
              'Sin tienda ni organización en contexto: el carrito solo se puede revisar dentro de una tienda.',
            next_step: 'La persona debe entrar a la tienda y pedirlo desde ahí.',
          });
        }

        const rawItems = Array.isArray(args.items) ? args.items : [];
        if (!rawItems.length) {
          return JSON.stringify({
            error:
              'items vacío: pasa las líneas del carrito del comprador (product_id y quantity por línea).',
            next_step:
              'Pídele al comprador qué lleva en el carrito o cópialo del reclamo.',
          });
        }

        const checked = toValidatedDto(CartSummaryDto, {
          items: rawItems.map((line: any) => ({
            product_id: Number(line?.product_id),
            ...(line?.product_variant_id !== undefined &&
            line?.product_variant_id !== null
              ? { product_variant_id: Number(line.product_variant_id) }
              : {}),
            quantity: Number(line?.quantity),
            ...(line?.price_tier_id !== undefined &&
            line?.price_tier_id !== null
              ? { price_tier_id: Number(line.price_tier_id) }
              : {}),
          })),
        });
        if (!checked.ok) {
          return JSON.stringify({
            error: checked.message,
            next_step:
              'Cada línea necesita product_id (entero ≥1) y quantity (entero ≥1).',
          });
        }

        try {
          const summary = await cartService.getCartSummary(checked.dto.items);
          return JSON.stringify({
            resumen: `${summary.item_count} línea(s): subtotal $${summary.subtotal}, descuento promo $${summary.promotion_discount}, a pagar $${summary.promotional_subtotal}`,
            subtotal: summary.subtotal,
            descuento_promocional: summary.promotion_discount,
            subtotal_promocional: summary.promotional_subtotal,
            lineas: summary.item_count,
            promociones_aplicadas: summary.applied_promotions,
            progreso_tiers: summary.tier_progress,
            nota: 'Diagnóstico merchant sobre un snapshot: no tocó ningún carrito persistido. Precios CON impuesto, igual que la vista del carrito.',
          });
        } catch (error) {
          const info = describeToolError(error);
          return JSON.stringify({
            error: `No se pudo cotizar el carrito: ${info.message}`,
            next_step:
              'Verifica que los productos existan y estén activos para ecommerce.',
          });
        }
      },
    },

    // ─── O-45: get_checkout_options (READ) ─────────────────────────────
    {
      name: 'get_checkout_options',
      version: '1',
      domain: 'ecommerce-support',
      readOnly: true,
      description:
        'Muestra lo que un comprador vería al pagar en la tienda en línea: métodos de entrega activos, métodos de pago habilitados y, si das un cupón, si aplica a esas líneas. Úsala para «¿por qué no le sale pago contra entrega?» o «¿le sirve este cupón?». No la uses para calcular el total del carrito (get_cart_summary) ni para crear un cupón (create_coupon). Requiere, para probar un cupón, las líneas del comprador con productos activos y vendibles en línea. No crea órdenes ni pagos. Devuelve las opciones de entrega y pago y el resultado del cupón.',
      parameters: {
        type: 'object',
        properties: {
          shipping_type: {
            type: 'string',
            enum: SHIPPING_TYPES,
            description:
              'Filtra los métodos de pago como los vería el comprador con ese envío (pickup, recoger en tienda, excluye contra-entrega). Sin él, lista todos los habilitados.',
          },
          coupon_code: {
            type: 'string',
            description:
              'Cupón a validar (opcional; exige coupon_items).',
          },
          coupon_items: {
            type: 'array',
            description:
              'Líneas del comprador para validar el cupón: product_id, quantity y product_variant_id opcional.',
            items: {
              type: 'object',
              properties: {
                product_id: { type: 'number' },
                product_variant_id: { type: 'number' },
                quantity: { type: 'number' },
              },
              required: ['product_id', 'quantity'],
            },
          },
        },
      },
      requiredPermissions: ['store:ecommerce:read'],
      handler: async (args, context) => {
        if (!context.store_id && !context.organization_id) {
          return JSON.stringify({
            error:
              'Sin tienda ni organización en contexto: las opciones de pago solo se pueden ver dentro de una tienda.',
            next_step: 'La persona debe entrar a la tienda y pedirlo desde ahí.',
          });
        }

        const couponCode =
          args.coupon_code !== undefined && args.coupon_code !== null
            ? String(args.coupon_code).trim()
            : '';
        const couponItems = Array.isArray(args.coupon_items)
          ? args.coupon_items
          : [];
        if (couponCode && !couponItems.length) {
          return JSON.stringify({
            error:
              'coupon_code sin coupon_items: para validar un cupón pasa las líneas del carrito del comprador.',
            next_step:
              'Repite con coupon_items (product_id + quantity por línea) o sin coupon_code.',
          });
        }

        let couponDto: CouponPreviewDto | null = null;
        if (couponCode) {
          const checked = toValidatedDto(CouponPreviewDto, {
            coupon_code: couponCode,
            items: couponItems.map((line: any) => ({
              product_id: Number(line?.product_id),
              ...(line?.product_variant_id !== undefined &&
              line?.product_variant_id !== null
                ? { product_variant_id: Number(line.product_variant_id) }
                : {}),
              quantity: Number(line?.quantity),
            })),
          });
          if (!checked.ok) {
            return JSON.stringify({
              error: checked.message,
              next_step:
                'Cada línea necesita product_id (entero ≥1) y quantity (entero ≥1).',
            });
          }
          couponDto = checked.dto;
        }

        try {
          const [deliveryOptions, paymentMethods, coupon] = await Promise.all([
            checkoutService.getDeliveryOptions(),
            checkoutService.getPaymentMethods(
              args.shipping_type !== undefined
                ? String(args.shipping_type)
                : undefined,
            ),
            couponDto
              ? checkoutService.previewCouponDiscount(couponDto)
              : Promise.resolve(null),
          ]);

          return JSON.stringify({
            opciones_entrega: deliveryOptions,
            metodos_pago: paymentMethods,
            ...(coupon ? { cupon: coupon } : {}),
            nota: 'Diagnóstico merchant: lista opciones sin crear órdenes ni pagos.',
          });
        } catch (error) {
          const info = describeToolError(error);
          return JSON.stringify({
            error: `No se pudieron leer las opciones de checkout: ${info.message}`,
            next_step:
              'Verifica con list_products que los productos del cupón estén activos y a la venta en línea, y que la tienda tenga métodos de entrega y pago activos.',
          });
        }
      },
    },
  ];
}
