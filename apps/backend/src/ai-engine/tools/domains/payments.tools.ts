import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { RegisteredTool, ToolPreview } from '../interfaces/tool.interface';
import { readBack } from './read-back';
import type { ChargeTicketRef } from '../../../domains/store/payment-validation/contracts/payment-check.contract';
import { PaymentsService } from '../../../domains/store/payments/payments.service';
import { StorePaymentMethodsService } from '../../../domains/store/payments/services/store-payment-methods.service';
import {
  CreateOrderPaymentDto,
  CreatePaymentDto,
  RefundPaymentDto,
} from '../../../domains/store/payments/dto/create-payment.dto';
import {
  ORDER_EFFECTS,
  type OrderEffect,
} from '../../../domains/store/orders/shared/returned-money.util';
import { SessionsService } from '../../../domains/store/cash-registers/sessions/sessions.service';
import {
  describeToolError,
  toolFailure,
  toolNextStep,
} from '../tool-error-guide';
import { findCashSessionBlock } from './tool-write-helpers';

export interface PaymentToolDeps {
  paymentsService: PaymentsService;
  storePaymentMethodsService: StorePaymentMethodsService;
  sessionsService: Pick<SessionsService, 'assertSessionForSales'>;
}

function toolError(
  message: string,
  nextStep?: string,
  code?: string,
): string {
  return JSON.stringify({
    error: message,
    ...(nextStep ? { next_step: nextStep } : {}),
    ...(code ? { code } : {}),
  });
}

function previewError(
  target: string,
  message: string,
  domain = 'payments',
): ToolPreview {
  return { status: 'error', target, changes: [], message, domain };
}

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

/** La respuesta cruda de la pasarela no viaja al modelo. */
function withoutGatewayData(value: any): any {
  if (!value || typeof value !== 'object') return value;
  const { gatewayResponse, gateway_response, ...rest } = value;
  return rest;
}

const EFFECT_LABEL: Record<OrderEffect, string> = {
  owed: 'El cliente lo sigue debiendo',
  discount: 'Queda como descuento',
};

const readOrderEffect = (value: unknown): OrderEffect | null =>
  ORDER_EFFECTS.find((effect) => effect === value) ?? null;

/** QUI-1397 — qué pasa con el pedido lo decide la persona: sin respuesta, se le pregunta. */
function orderEffectProblem(
  effects: NonNullable<Awaited<ReturnType<PaymentsService['getRefundOrderEffects']>>>,
  effect: OrderEffect | null,
): string | null {
  if (effect === 'discount') return effects.discount_blocked_reason;
  if (effect) return null;
  const after = (key: OrderEffect) =>
    `«${EFFECT_LABEL[key]}» (total $${effects[key].total}, pagado $${effects[key].paid}, saldo $${effects[key].balance})`;
  return `Falta que el usuario elija qué pasa con el pedido. Pregúntale: ${after('owed')} o ${after('discount')}. No elijas por él.`;
}

function toPositiveInt(value: unknown): number | null {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) return null;
  return parsed;
}

/**
 * O-30..O-32 — POS y pagos P0 (paso 6 del lote O).
 *
 * Cobro directo vía `PaymentsService`: no depende de una UI abierta, a
 * diferencia de `ui_pos_checkout`. El read O-31 (`get_payment_status`) es la
 * cadena de validación obligatoria de los writes: el agente consulta el estado
 * del pago antes de proponer crearlo (verifica el medio) o reembolsarlo
 * (verifica cobertura y estado).
 *
 * `refund_payment` es reembolso de un PAGO (por `transaction_id`), distinto de
 * `refund_order` (reembolso de una ORDEN): operan sobre agregados diferentes y
 * no son intercambiables.
 *
 * Los métodos del servicio exigen el `user` del request (validan pertenencia a
 * la tienda); la tool lo reconstruye desde el contexto del turno.
 */
export function createPaymentTools(deps: PaymentToolDeps): RegisteredTool[] {
  const { paymentsService, storePaymentMethodsService, sessionsService } = deps;

  const buildUser = (context: Record<string, any>) => ({
    id: context.user_id,
    store_id: context.store_id,
    organization_id: context.organization_id,
    roles: context.roles ?? [],
  });

  const requireStore = (context: Record<string, any>) =>
    context.store_id
      ? null
      : JSON.stringify({
          error:
            'Sin tienda en contexto: los pagos están acotados por tienda.',
          next_step: 'Entra a la tienda desde tu sesión y pídelo desde ahí.',
        });

  /**
   * El servicio responde sin error aunque el medio rechace el cobro o lo deje
   * por confirmar: solo es «cobrado» si el estado lo dice.
   */
  async function describeCharge(
    result: any,
    context: Record<string, any>,
    text: { done: string; pending: string; onFailure: string },
    orderId?: number,
  ): Promise<{ error: string } | Record<string, unknown>> {
    const charge = result?.data ?? result;
    const status = charge?.status;
    if (charge?.success === false || status === 'failed' || status === 'cancelled') {
      return {
        error: toolError(
          `El cobro no entró${charge?.message ? `: ${charge.message}` : '.'}`,
          text.onFailure,
        ),
      };
    }
    // Para que el panel saque el ticket: solo con el pago releído.
    let ticket: ChargeTicketRef | undefined;
    const waiting = status === 'pending' || status === 'authorized';
    const check = await readBack(
      async () =>
        charge?.transactionId
          ? paymentsService.getSavedPayment(charge.transactionId, buildUser(context))
          : null,
      (saved) => {
        // Solo se sigue lo que aprueba la pasarela. Una transferencia o un contra entrega
        // también quedan pendientes, pero su ticket lo saca quien los verifica.
        const online = waiting && (saved.method_type === 'wompi' || saved.method_type === 'wallet');
        const transfer = waiting && saved.method_type === 'bank_transfer';
        ticket = {
          order_id: saved.order_id,
          payment_id: saved.id,
          ...(online && { pending: true as const }),
          ...(transfer && { awaiting_transfer: true as const }),
        };
        return {
          estado: saved.state,
          monto: saved.amount,
          order_id: saved.order_id,
          orden: saved.order_number,
        };
      },
      'get_order',
    );
    // No se pudo releer: el panel revisa la orden y solo imprime si quedó pagada.
    if (!ticket && orderId) {
      ticket = {
        order_id: orderId,
        ...(charge?.paymentId && { payment_id: Number(charge.paymentId) }),
        ...(waiting && { awaiting_transfer: true as const }),
      };
    }
    return {
      resumen: waiting ? text.pending : text.done,
      resultado: withoutGatewayData(charge),
      ...(ticket && { ticket_cobro: ticket }),
      ...check,
    };
  }

  async function resolveMethodName(
    storePaymentMethodId: number,
  ): Promise<string | null> {
    try {
      const method =
        await storePaymentMethodsService.findOne(storePaymentMethodId);
      return (
        method?.system_payment_method?.name ??
        method?.system_payment_method?.type ??
        method?.name ??
        null
      );
    } catch {
      return null;
    }
  }

  return [
    // ─── O-31: get_payment_status (READ) ───────────────────────────────
    {
      name: 'get_payment_status',
      version: '1',
      domain: 'payments',
      readOnly: true,
      description:
        'Consulta un pago: estado, monto, fecha y si se puede devolver. Úsala para «¿entró el pago?» y siempre antes de cobrar de nuevo o devolver dinero. No la uses para el estado de una orden (get_order) ni para cobrar (create_pos_payment). Requiere el número de transacción del pago, no el número de la orden. Devuelve estado, monto, número de transacción, fecha de pago y si es reembolsable.',
      parameters: {
        type: 'object',
        properties: {
          payment_id: {
            type: 'string',
            description:
              'Número de transacción del pago (transaction_id), no el número de la orden.',
          },
        },
        required: ['payment_id'],
      },
      requiredPermissions: ['store:pos:access'],
      handler: async (args, context) => {
        const missing = requireStore(context);
        if (missing) return missing;

        const paymentId = String(args.payment_id ?? '').trim();
        if (!paymentId) {
          return JSON.stringify({
            error: 'payment_id vacío.',
            next_step:
              'Pide a la persona el número de transacción del pago; no es el payment_id de get_order.',
          });
        }

        try {
          const result = await paymentsService.getPaymentStatus(
            paymentId,
            buildUser(context),
          );
          const status = result?.data ?? {};
          return JSON.stringify({
            payment_id: paymentId,
            estado: status.status ?? 'unknown',
            monto: status.amount ?? null,
            transaction_id: status.transactionId ?? paymentId,
            pagado_en: status.paidAt ?? null,
            reembolsable: !['refunded', 'failed'].includes(status.status),
          });
        } catch (error) {
          const info = describeToolError(error);
          return JSON.stringify({
            error: `No se pudo leer el pago ${paymentId}: ${info.message}`,
            next_step:
              'Verifica el transaction_id: es el ID de transacción del pago, no el número de orden.',
          });
        }
      },
    },

    // ─── O-30: create_pos_payment (WRITE) ──────────────────────────────
    {
      name: 'create_pos_payment',
      version: '1',
      domain: 'payments',
      description:
        'Cobra en la caja: una orden ya creada, o crea la venta y la cobra de una vez. Úsala para «cobra la orden 340 en efectivo» o «véndele 2 cafés a Ana y cóbralos». No la uses para el pago de una orden que no es venta de caja (pay_order) ni para una cotización (create_quotation). Requiere medio de pago habilitado; si la tienda usa caja, tu propia sesión de caja abierta; no cobra cuentas de hotel (se pagan desde Hotelería). existing_order pide order_id y monto (no puede pasar del saldo); new_order pide items, correo y nombre del cliente, y bloquea sin existencias. Antes mira get_payment_status si ya hubo un intento. Devuelve el resultado del cobro y su estado real; si queda pendiente, el dinero aún no está confirmado. Ejemplo: {"mode":"existing_order","order_id":340,"amount":45000,"store_payment_method_id":2}',
      parameters: {
        type: 'object',
        properties: {
          mode: {
            type: 'string',
            enum: ['existing_order', 'new_order'],
            description:
              'existing_order: cobra una orden existente. new_order: crea la orden desde items y la cobra.',
          },
          order_id: {
            type: 'number',
            description: 'Número interno de la orden (requerido en existing_order).',
          },
          amount: {
            type: 'number',
            description: 'Monto a cobrar (mayor que cero).',
          },
          currency: {
            type: 'string',
            description: 'Moneda de tres letras (por defecto COP).',
          },
          store_payment_method_id: {
            type: 'number',
            description: 'Medio de pago de la tienda (sale de list_payment_methods).',
          },
          items: {
            type: 'array',
            description:
              'Items de la venta (requerido en new_order): product_id, product_name, quantity, unit_price y total_price.',
            items: {
              type: 'object',
              properties: {
                product_id: { type: 'number' },
                product_variant_id: { type: 'number' },
                product_name: { type: 'string' },
                quantity: { type: 'number' },
                unit_price: { type: 'number' },
                total_price: { type: 'number' },
              },
              required: [
                'product_id',
                'product_name',
                'quantity',
                'unit_price',
                'total_price',
              ],
            },
          },
          customer_email: {
            type: 'string',
            description: 'Correo del cliente (requerido en new_order). Si ya es cliente, sale de find_customer con detail.',
          },
          customer_name: {
            type: 'string',
            description: 'Nombre del cliente (requerido en new_order).',
          },
          customer_phone: {
            type: 'string',
            description: 'Teléfono del cliente (opcional, new_order).',
          },
        },
        required: ['mode', 'amount', 'store_payment_method_id'],
      },
      requiredPermissions: ['store:pos:access'],
      requiresConfirmation: true,
      irreversible: true,
      preview: async (args, context) => {
        const missing = requireStore(context);
        if (missing) {
          return previewError(
            'Cobro POS',
            'Sin tienda en contexto: los pagos están acotados por tienda.',
          );
        }

        const mode = String(args.mode ?? '');
        if (!['existing_order', 'new_order'].includes(mode)) {
          return previewError(
            'Cobro POS',
            `mode "${mode}" inválido. Usa existing_order o new_order.`,
          );
        }

        const amount = Number(args.amount);
        if (!Number.isFinite(amount) || amount <= 0) {
          return previewError(
            'Cobro POS',
            'amount debe ser un número mayor que cero.',
          );
        }

        const methodId = toPositiveInt(args.store_payment_method_id);
        if (!methodId) {
          return previewError(
            'Cobro POS',
            'store_payment_method_id inválido. Revisa los medios en Configuración, Métodos de pago.',
          );
        }

        try {
          const methodName = await resolveMethodName(methodId);
          if (!methodName) {
            return previewError(
              'Cobro POS',
              `El medio de pago ${methodId} no existe o no está habilitado en esta tienda. Revisa los medios en Configuración, Métodos de pago.`,
            );
          }

          const cashBlock = await findCashSessionBlock(
            sessionsService,
            context.user_id,
          );
          if (cashBlock) {
            return {
              ...previewError(`Cobro POS vía ${methodName}`, cashBlock.message),
              errorCode: cashBlock.errorCode,
            };
          }

          if (mode === 'existing_order') {
            const orderId = toPositiveInt(args.order_id);
            if (!orderId) {
              return previewError(
                'Cobro POS',
                'existing_order exige order_id. Búscalo con find_order.',
              );
            }
            return {
              status: 'warning',
              target: `Cobro $${amount} — orden #${orderId} vía ${methodName}`,
              changes: [
                {
                  field: 'order',
                  label: 'Orden',
                  from: null,
                  to: `#${orderId}`,
                },
                {
                  field: 'amount',
                  label: 'Monto',
                  from: null,
                  to: `$${amount} ${String(args.currency ?? 'COP')}`,
                },
                {
                  field: 'method',
                  label: 'Medio',
                  from: null,
                  to: methodName,
                },
              ],
              message:
                'El servidor valida el monto contra el saldo de la orden (compuerta anti-sobrepago) y bloquea sin stock salvo sobreventa explícita.',
              domain: 'payments',
            };
          }

          const items = Array.isArray(args.items) ? args.items : [];
          if (!items.length) {
            return previewError(
              'Cobro POS',
              'new_order exige al menos un item en items.',
            );
          }
          if (!args.customer_email || !args.customer_name) {
            return previewError(
              'Cobro POS',
              'new_order exige customer_email y customer_name.',
            );
          }
          const detail = items
            .map(
              (line: any) =>
                `${line?.product_name ?? `#${line?.product_id}`} x${line?.quantity ?? '?'}`,
            )
            .join('; ');
          return {
            status: 'warning',
            target: `Cobro $${amount} — nueva orden para ${String(args.customer_name)} vía ${methodName}`,
            changes: [
              {
                field: 'customer',
                label: 'Cliente',
                from: null,
                to: `${String(args.customer_name)} <${String(args.customer_email)}>`,
              },
              {
                field: 'items',
                label: 'Items',
                from: null,
                to: detail,
              },
              {
                field: 'amount',
                label: 'Monto',
                from: null,
                to: `$${amount} ${String(args.currency ?? 'COP')}`,
              },
              {
                field: 'method',
                label: 'Medio',
                from: null,
                to: methodName,
              },
            ],
            message:
              'Crea la orden y la cobra en el mismo acto. El servidor valida stock antes de cobrar.',
            domain: 'payments',
          };
        } catch (error) {
          const info = describeToolError(error);
          return previewError('Cobro POS', info.message);
        }
      },
      handler: async (args, context) => {
        const missing = requireStore(context);
        if (missing) return missing;

        const mode = String(args.mode ?? '');
        const storeId = Number(context.store_id);

        try {
          // Re-verificación común: el medio sigue habilitado en la tienda.
          const methodId = toPositiveInt(args.store_payment_method_id);
          if (!methodId) {
            return toolError(
              'store_payment_method_id inválido.',
              'Revisa los medios en Configuración, Métodos de pago.',
            );
          }
          const methodName = await resolveMethodName(methodId);
          if (!methodName) {
            return toolError(
              `El medio de pago ${methodId} ya no está habilitado en esta tienda.`,
              'Revisa los medios en Configuración, Métodos de pago.',
            );
          }

          if (mode === 'existing_order') {
            const orderId = toPositiveInt(args.order_id);
            if (!orderId) {
              return toolError(
                'existing_order exige order_id.',
                'Búscalo con find_order.',
              );
            }
            const checked = toValidatedDto(CreatePaymentDto, {
              orderId,
              amount: Number(args.amount),
              currency: String(args.currency ?? 'COP'),
              storePaymentMethodId: methodId,
              storeId,
            });
            if (!checked.ok) return toolError(checked.message);
            const result = await paymentsService.processPayment(
              checked.dto,
              buildUser(context),
            );
            const answer = await describeCharge(result, context, {
              done: `Cobro de $${args.amount} aplicado a la orden #${orderId} vía ${methodName}`,
              pending: `Cobro de $${args.amount} registrado en la orden #${orderId} vía ${methodName}, PENDIENTE: el dinero todavía no está confirmado`,
              onFailure: 'La orden sigue sin ese cobro. Revisa el medio de pago antes de reintentar.',
            }, orderId);
            if (typeof answer.error === 'string') return answer.error;
            return JSON.stringify({ order_id: orderId, medio: methodName, ...answer });
          }

          if (mode === 'new_order') {
            const items = Array.isArray(args.items) ? args.items : [];
            if (
              !items.length ||
              !args.customer_email ||
              !args.customer_name
            ) {
              return toolError(
                'new_order exige items, customer_email y customer_name.',
              );
            }
            const checked = toValidatedDto(CreateOrderPaymentDto, {
              // El gateway IGNORA este campo en with-order: la orden se crea
              // desde los datos (createOrderFromPaymentData) y su id real
              // reemplaza al enviado. Viaja 0 porque el DTO lo exige.
              orderId: 0,
              amount: Number(args.amount),
              currency: String(args.currency ?? 'COP'),
              storePaymentMethodId: methodId,
              storeId,
              customerEmail: String(args.customer_email),
              customerName: String(args.customer_name),
              ...(args.customer_phone
                ? { customerPhone: String(args.customer_phone) }
                : {}),
              items: items.map((line: any) => ({
                productId: Number(line.product_id),
                ...(line.product_variant_id !== undefined
                  ? {
                      productVariantId: Number(line.product_variant_id),
                    }
                  : {}),
                productName: String(line.product_name),
                quantity: Number(line.quantity),
                unitPrice: Number(line.unit_price),
                totalPrice: Number(line.total_price),
              })),
            });
            if (!checked.ok) return toolError(checked.message);
            const result = await paymentsService.processPaymentWithOrder(
              checked.dto,
              buildUser(context),
              { createdByAgent: true },
            );
            const answer = await describeCharge(result, context, {
              done: `Orden creada y cobrada: $${args.amount} a ${String(args.customer_name)} vía ${methodName}`,
              pending: `Orden creada para ${String(args.customer_name)} por $${args.amount} vía ${methodName}, con el cobro PENDIENTE: el dinero todavía no está confirmado`,
              onFailure:
                'La orden sí quedó creada, sin pagar: no la crees otra vez. Búscala y cóbrala con existing_order.',
            });
            if (typeof answer.error === 'string') return answer.error;
            return JSON.stringify({ medio: methodName, ...answer });
          }

          return toolError(
            `mode "${mode}" inválido. Usa existing_order o new_order.`,
          );
        } catch (error) {
          const info = describeToolError(error);
          // A code says "nothing was applied". Not after a system failure, nor
          // when new_order may have created the order before the payment was
          // refused (PAY_*, or the cash session closed in between: that code
          // comes out both before and after the order is saved). Vex checks
          // instead of charging again.
          const refused = toolFailure(error, 'payments').error_code;
          const cashClosed = refused === 'CASH_SESSION_REQUIRED_001';
          const orderMayExist =
            mode === 'new_order' &&
            (cashClosed || !!refused?.startsWith('PAY_'));
          return toolError(
            info.message,
            (orderMayExist && cashClosed
              ? 'La orden pudo quedar creada sin pagar: búscala con find_order antes de repetir nada. Pregunta «Necesitas abrir caja. ¿La abro con qué base?» y ábrela con open_cash_session. Si la orden existe, cóbrala con existing_order y no la crees otra vez; si no existe, propón la venta de nuevo.'
              : toolNextStep(info.code)) ??
              'Verifica con get_order el saldo de la orden, las existencias y que el medio siga habilitado antes de volver a cobrar.',
            orderMayExist ? undefined : refused,
          );
        }
      },
    },

    // ─── O-32: refund_payment (WRITE) ──────────────────────────────────
    {
      name: 'refund_payment',
      version: '1',
      domain: 'payments',
      description:
        'Devuelve el dinero de un pago hecho por pasarela (Wompi, Stripe o PayPal), total o parcial. Úsala para «devuélvele el pago en línea». No la uses para pagos de mostrador (efectivo, transferencia o tarjeta manual) ni con billetera, que se devuelven con preview_refund y refund_order, ni para anular la orden completa (refund_order). Antes pregunta qué pasa con el pedido y manda la respuesta en order_effect: nunca la elijas tú. Requiere un pago de pasarela que no esté devuelto ni fallido; míralo antes con get_payment_status. Si se devuelve todo como descuento, la orden queda «Reembolsada»; en los demás casos su estado no cambia. Devuelve el resultado; si la pasarela no confirma queda en proceso y no se pide otra vez. Ejemplo: {"payment_id":"TX-100","amount":20000,"order_effect":"owed","reason":"Producto defectuoso"}',
      parameters: {
        type: 'object',
        properties: {
          payment_id: {
            type: 'string',
            description: 'Número de transacción del pago a devolver.',
          },
          amount: {
            type: 'number',
            description:
              'Monto parcial a reembolsar. Omitirlo reembolsa el total.',
          },
          reason: {
            type: 'string',
            description: 'Motivo del reembolso (auditoría).',
          },
          order_effect: {
            type: 'string',
            enum: [...ORDER_EFFECTS],
            description:
              'Lo que respondió el usuario sobre el pedido: owed = el cliente lo sigue debiendo; discount = dejarlo como descuento. Si no lo ha dicho, no lo mandes: pregúntale.',
          },
        },
        required: ['payment_id'],
      },
      requiredPermissions: ['store:pos:access'],
      requiresConfirmation: true,
      irreversible: true,
      preview: async (args, context) => {
        const missing = requireStore(context);
        if (missing) {
          return previewError(
            'Reembolso de pago',
            'Sin tienda en contexto: los pagos están acotados por tienda.',
          );
        }

        const paymentId = String(args.payment_id ?? '').trim();
        if (!paymentId) {
          return previewError(
            'Reembolso de pago',
            'payment_id vacío. Pide el número de transacción del pago.',
          );
        }

        try {
          const refundChannel = await paymentsService.getRefundChannel(
            paymentId,
            buildUser(context),
          );
          if (refundChannel.channel === 'order_flow') {
            return previewError(
              `Reembolso de pago ${paymentId}`,
              refundChannel.method_type === 'wallet'
                ? `Este pago se hizo con la billetera del cliente y se devuelve desde su orden ${refundChannel.order_number} para que el saldo vuelva a la billetera: usa preview_refund con order_id ${refundChannel.order_id} y luego refund_order con refund_method "store_credit".`
                : `Este pago es de mostrador (caja) y se devuelve desde su orden ${refundChannel.order_number} para que quede el movimiento de caja: usa preview_refund con order_id ${refundChannel.order_id} y luego refund_order. Si el producto no vuelve, se hace en el detalle de esa orden con «Procesar Reembolso»: «Devolver el dinero» y, si no es todo, «Una parte».`,
            );
          }
          const result = await paymentsService.getPaymentStatus(
            paymentId,
            buildUser(context),
          );
          const status = result?.data ?? {};
          if (['refunded', 'failed'].includes(status.status)) {
            return previewError(
              `Reembolso de pago ${paymentId}`,
              `El pago está en «${status.status}»: ya no es reembolsable.`,
            );
          }
          const amount =
            args.amount !== undefined ? Number(args.amount) : null;
          if (amount !== null && (!Number.isFinite(amount) || amount <= 0)) {
            return previewError(
              `Reembolso de pago ${paymentId}`,
              'amount debe ser un número mayor que cero.',
            );
          }
          const effects = await paymentsService.getRefundOrderEffects(
            refundChannel.payment_row_id,
            amount,
            buildUser(context),
          );
          const effect = readOrderEffect(args.order_effect);
          const unanswered = effects && orderEffectProblem(effects, effect);
          if (unanswered) {
            return previewError(`Reembolso de pago ${paymentId}`, unanswered);
          }
          return {
            status: 'warning',
            target: `Reembolso de pago ${paymentId}${status.amount ? ` ($${status.amount})` : ''}`,
            changes: [
              {
                field: 'payment_status',
                label: 'Estado del pago',
                from: status.status ?? 'unknown',
                to: amount !== null ? 'partially_refunded' : 'refunded',
              },
              {
                field: 'amount',
                label: 'Monto a reembolsar',
                from: null,
                to: amount !== null ? `$${amount}` : 'total',
              },
              ...(effects && effect
                ? (
                    [
                      ['total', 'Total del pedido'],
                      ['paid', 'Pagado'],
                      ['balance', 'Saldo por cobrar'],
                    ] as const
                  ).map(([key, label]) => ({
                    field: `order_${key}`,
                    label,
                    from: `$${effects.now[key]}`,
                    to: `$${effects[effect][key]}`,
                  }))
                : []),
            ],
            message: effect
              ? `Mueve dinero de vuelta al cliente. ${EFFECT_LABEL[effect]}.`
              : 'Mueve dinero de vuelta al cliente. No toca el estado de la orden: si hay que devolver la orden completa, usa refund_order.',
            domain: 'payments',
          };
        } catch (error) {
          const info = describeToolError(error);
          return previewError(
            `Reembolso de pago ${paymentId}`,
            info.message,
          );
        }
      },
      handler: async (args, context) => {
        const missing = requireStore(context);
        if (missing) return missing;

        const paymentId = String(args.payment_id ?? '').trim();
        if (!paymentId) {
          return toolError(
            'payment_id vacío.',
            'Pide el número de transacción del pago.',
          );
        }

        try {
          // Re-verificación: el pago sigue existiendo y siendo reembolsable.
          const fresh = await paymentsService.getPaymentStatus(
            paymentId,
            buildUser(context),
          );
          const freshStatus = fresh?.data?.status;
          if (['refunded', 'failed'].includes(freshStatus)) {
            return toolError(
              `El pago ${paymentId} ya está en «${freshStatus}»: nada que reembolsar.`,
              'Mira su estado con get_payment_status.',
            );
          }

          const checked = toValidatedDto(RefundPaymentDto, {
            paymentId,
            ...(args.amount !== undefined
              ? { amount: Number(args.amount) }
              : {}),
            ...(args.reason ? { reason: String(args.reason) } : {}),
            ...(args.order_effect ? { order_effect: String(args.order_effect) } : {}),
          });
          if (!checked.ok) return toolError(checked.message);

          const { payment_row_id } = await paymentsService.getRefundChannel(
            paymentId,
            buildUser(context),
          );
          const effects = await paymentsService.getRefundOrderEffects(
            payment_row_id,
            checked.dto.amount ?? null,
            buildUser(context),
          );
          const unanswered =
            effects && orderEffectProblem(effects, readOrderEffect(args.order_effect));
          if (unanswered) {
            return toolError(unanswered, 'Pregúntale al usuario y repite con su respuesta en order_effect.');
          }
          const result = await paymentsService.refundPayment(
            paymentId,
            checked.dto,
            buildUser(context),
          );
          const refund = result?.data;
          // QUI-1359 — sin confirmación de la pasarela no hay nada reembolsado todavía.
          if (refund?.status === 'pending') {
            return JSON.stringify({
              resumen: `La devolución del pago ${paymentId} quedó EN PROCESO: la pasarela todavía no confirma que devolvió el dinero.`,
              payment_id: paymentId,
              confirmado: false,
              nota: 'No la pidas otra vez. Se revisa y se cierra en el historial de reembolsos de la orden.',
              resultado: withoutGatewayData(refund),
            });
          }
          // QUI-1397 — se dice lo que quedó guardado, no lo que se pidió.
          let kept = null as OrderEffect | null;
          const quedo = await readBack(
            async () => {
              const saved = await paymentsService.getSavedRefund(
                payment_row_id,
                buildUser(context),
              );
              // La pasarela ya confirmó: otro estado guardado no prueba que falló.
              if (saved?.state !== 'completed') return null;
              kept = readOrderEffect(saved.order_effect);
              return saved;
            },
            (saved) => ({ devolucion: 'completada', monto_devuelto: saved.amount }),
            'el historial de reembolsos de la orden (no con get_payment_status: ahí un pago devuelto puede salir como fallido o cancelado)',
          );
          return JSON.stringify({
            resumen: `Pago ${paymentId} reembolsado${args.amount !== undefined ? ` parcialmente ($${args.amount})` : ''}`,
            payment_id: paymentId,
            ...(kept ? { pedido: EFFECT_LABEL[kept] } : {}),
            ...(kept === 'owed' && checked.dto.order_effect === 'discount'
              ? { aviso: 'El pedido cambió y el descuento ya no cabe: el cliente lo sigue debiendo.' }
              : {}),
            resultado: withoutGatewayData(refund ?? result),
            ...quedo,
          });
        } catch (error) {
          const info = describeToolError(error);
          return toolError(
            info.message,
            info.code === 'PAY_REFUND_USE_ORDER_FLOW'
              ? 'Este pago es de mostrador (caja) o con billetera: usa refund_order para devolverlo desde su orden.'
              : 'Mira el pago con get_payment_status antes de pedir otra devolución.',
            info.code,
          );
        }
      },
    },
  ];
}
