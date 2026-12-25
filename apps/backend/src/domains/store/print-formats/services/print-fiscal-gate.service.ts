import { Injectable, Logger } from '@nestjs/common';
import { payments_state_enum, print_format_type_enum } from '@prisma/client';
import { PRINTABLE_ORDER_INVOICE_WHERE } from '../lib/printable-order-invoice';
import { SETTLED_PAYMENT_STATES } from '../../orders/order-flow/order-cancellation-policy.util';
import { isOrderFullyPaid } from '../../payments/services/payment-validator.service';
import { COMPLETED_REFUNDS_NET_SELECT } from '../../orders/shared/refund-cancelled-lines.util';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { OrganizationPrismaService } from '../../../../prisma/services/organization-prisma.service';
import { FiscalProductionReadinessService } from '../../../store/invoicing/providers/fiscal-production-readiness.service';

/**
 * Por qué el predicado "ticket vs FE" deja de ser una comparación póstuma.
 *
 * Hasta hoy, `PosTicketService.printTicket()` elegía `pos_electronic_invoice`
 * si y solo si la orden YA tenía una factura emitida (`electronicInvoice?.id`).
 * Eso es una conmutación POST-carga: imprime el documento que ya existe, pero
 * nunca decide "esta venta DEBE salir como FE" — la venta sin factura previa
 * sale como ticket común aunque la tienda tenga DIAN producción activa.
 *
 * Este servicio invierte la decisión al momento de imprimir: pregunta primero
 * "¿la tienda PUEDE y DEBE emitir FE en producción?", y solo si la respuesta
 * es NO imprime `pos_sale_ticket`. Es la única ruta que el motor nuevo
 * debería consultar; el switch inline en el servicio frontend queda muerto y
 * se elimina en el Paso 4.
 *
 * Tres razones justifican ordenarlo como precedencia, no como overrides:
 *  1. Una orden ya con factura SIEMPRE se reimprime como FE — la existencia
 *     del documento fiscal es el hecho dominante.
 *  2. Si la tienda puede emitir FE en producción, la venta SIN factura previa
 *     requiere emisión arriba del print (`requiresInvoiceEmission: true`).
 *  3. Solo lo que no cae en 1 ni 2 termina como ticket común.
 *
 * `resolveOwnSoftwareConfig({ requireProduction: true })` ya valida TODO lo
 * que la DIAN exige para emitir (cert vigente, resolución activa, ClTec propia
 * del rango, etc.); aquí se reutiliza y se interpreta su excepción como
 * "esta tienda todavía no puede emitir FE en producción".
 */

export interface PrintTarget {
  formatType: print_format_type_enum;
  documentId: number;
  /**
   * Por qué se eligió este destino. Útil para logs del gateway, para la UI de
   * preview del Hub y para distinguir en auditoría.
   *
   * `fe_pending_emission` reemplaza al antiguo `store_has_fe_production`: la
   * tienda TIENE FE activa, pero imprimir no la emite. La razón devuelta por
   * el gate describe lo que el motor de impresión va a renderizar, no el
   * estado fiscal del tenant.
   */
  reason:
    | 'electronic_invoice_already_issued'
    | 'fe_pending_emission'
    | 'no_fiscal_activation';
  /**
   * TRUE cuando el caller debe emitir la FE antes de llamar al renderer.
   * El renderer actual busca la factura por `documentId` y lanza
   * PRINT_DOCUMENT_NOT_FOUND_001 si no existe — esta señal le indica al
   * orquestador del flujo que primero debe gatillar la emisión.
   *
   * Imprimir NO emite FE: una emisión fiscal ante la DIAN es irreversible y
   * consume consecutivo de resolución; que la dispare un clic de reimpresión
   * es exactamente el modo de fallo que se evita. La emisión le corresponde
   * al flujo de venta, arriba. Si la venta no la emitió, este flag deja el
   * hecho registrado para quien tome ese carril.
   */
  requiresInvoiceEmission: boolean;
  /**
   * ¿El tiquete sale rotulado «Pre-cuenta»? Solo viene cuando el caller pidió
   * el estado del pago y el destino es el tiquete de una orden.
   */
  paymentPending?: boolean;
}

@Injectable()
export class PrintFiscalGateService {
  private readonly logger = new Logger(PrintFiscalGateService.name);

  constructor(
    private readonly storePrisma: StorePrismaService,
    private readonly orgPrisma: OrganizationPrismaService,
    private readonly readiness: FiscalProductionReadinessService,
  ) {}

  /**
   * Resuelve el destino de impresión para un documento POS.
   *
   * Precedencia:
   *  1. `invoiceId` provisto por el caller → FE con ese id (reimpresión).
   *  2. La orden ya produjo FE → FE con el id de esa factura.
   *  3. La tienda tiene FE de producción activa → TICKET común con el
     *     `orderId`, y `requiresInvoiceEmission: true` para que el flujo de
     *     venta (arriba) la emita. NO se imprime FE aquí.
   *  4. Ninguna de las anteriores → ticket común.
   *
   * Bajo `pos_electronic_invoice` el `documentId` es SIEMPRE un id de la
   * tabla `invoices` — nunca un id de orden. El provider
   * `PosElectronicInvoiceDataProvider.fetchDocumentData` busca por id de
   * factura primero y por `order_id` después, y los dos espacios de id
   * pueden colisionar en una misma tienda (orden 4312 y factura 4312
   * coexisten). Pasar un id de orden bajo formato FE es un riesgo de
   * imprimir la factura electrónica de otra venta. Por construcción del
   * gate, ese caso nunca se presenta.
   */
  async resolvePosPrintTarget(params: {
    storeId: number;
    organizationId: number;
    orderId?: number;
    invoiceId?: number;
    /** Leer también el pago (`isOrderPaymentPending`) si sale el tiquete. */
    includePaymentStatus?: boolean;
  }): Promise<PrintTarget> {
    // 1. Caller ya pasó el id de factura — siempre gana.
    if (params.invoiceId) {
      return {
        formatType: 'pos_electronic_invoice' as print_format_type_enum,
        documentId: params.invoiceId,
        reason: 'electronic_invoice_already_issued',
        requiresInvoiceEmission: false,
      };
    }

    // 2. La orden ya produjo FE — usar esa fila.
    //
    // `invoice_number` es NOT NULL en el esquema (`invoices.invoice_number String
    // @db.VarChar(50)` sin `?`), así que cualquier `where: { not: null }` es
    // redundante y Prisma 7 lo rechaza como `Argument 'not' must not be null`.
    // Se filtra en JS: una factura DRAFT sin número asignado no cuenta como
    // "FE emitida", sólo la que trae número válido.
    if (params.orderId) {
      // QUI-1396 — directo a la factura, en un viaje. La orden debe ser de la
      // tienda (`order.store_id`): la de otra tienda no devuelve nada.
      const existing = await this.storePrisma.withoutScope().invoices.findFirst({
        where: {
          ...PRINTABLE_ORDER_INVOICE_WHERE,
          order_id: params.orderId,
          order: { store_id: params.storeId },
        },
        select: { id: true, invoice_number: true },
        orderBy: { created_at: 'desc' },
      });
      if (existing?.invoice_number) {
        return {
          formatType: 'pos_electronic_invoice' as print_format_type_enum,
          documentId: existing.id,
          reason: 'electronic_invoice_already_issued',
          requiresInvoiceEmission: false,
        };
      }
    }

    // 3. ¿La tienda PUEDE emitir FE en producción? Si sí, el destino ES
    //    tiquete, no FE. Imprimir no puede disparar una emisión fiscal: una
    //    FE es irreversible y consume consecutivo de resolución, así que un
    //    botón de reimpresión accidental NO debe emitir nada. La emisión le
    //    corresponde al flujo de venta, arriba. Si la venta no la emitió,
    //    este flag se lo elide al orquestador para que la gestione; mientras
    //    tanto, el tiquete es la salida honesta.
    let paymentStatus: Pick<PrintTarget, 'paymentPending'> = {};
    if (params.orderId) {
      // Desde aquí el destino ya es el tiquete: el pago y la activación fiscal
      // no dependen uno del otro y se leen a la vez (QUI-1396).
      const [canEmit, paymentPending] = await Promise.all([
        this.storeCanEmitFeInProduction(params.storeId, params.organizationId),
        params.includePaymentStatus
          ? this.isOrderPaymentPending(params.storeId, params.orderId)
          : undefined,
      ]);
      if (paymentPending !== undefined) paymentStatus = { paymentPending };
      if (canEmit) {
        return {
          formatType: 'pos_sale_ticket' as print_format_type_enum,
          documentId: params.orderId,
          reason: 'fe_pending_emission',
          requiresInvoiceEmission: true,
          ...paymentStatus,
        };
      }
    }

    // 4. Sin activación fiscal → ticket común.
    if (!params.orderId) {
      // Sin orderId ni invoiceId el gate no tiene sobre qué decidir.
      // Lanzar aquí preserva el contrato: cada llamada al gate produce un
      // destino concreto; nunca un "no sé".
      throw new Error(
        'PrintFiscalGate.resolvePosPrintTarget: se requiere orderId o invoiceId',
      );
    }
    return {
      formatType: 'pos_sale_ticket' as print_format_type_enum,
      documentId: params.orderId,
      reason: 'no_fiscal_activation',
      requiresInvoiceEmission: false,
      ...paymentStatus,
    };
  }

  /**
   * QUI-1324 — ¿la orden todavía no está pagada? Decide si el tiquete POS sale
   * rotulado «Pre-cuenta».
   *
   * Pagado = la regla canónica `isOrderFullyPaid` (la misma del cobro POS):
   * Σ (`amount + withheld_amount`) de los pagos liquidados
   * (`SETTLED_PAYMENT_STATES`) cubre `grand_total` menos los reembolsos
   * `completed`, en Decimal exacto. Se lee de las filas de pago y no de
   * `orders.total_paid`, que las órdenes anteriores a su sincronización no
   * tienen al día.
   *
   * Nunca es pre-cuenta: la venta a crédito (`payment_form = '2'`, su tiquete
   * lleva la sección Crédito), la orden cancelada o reembolsada, ni una orden
   * que no existe en la tienda. Lectura pura; ante un error responde `false`
   * para que el tiquete salga como siempre.
   */
  async isOrderPaymentPending(storeId: number, orderId: number): Promise<boolean> {
    try {
      const order = await this.storePrisma.orders.findFirst({
        where: { id: orderId, store_id: storeId },
        select: {
          state: true,
          payment_form: true,
          grand_total: true,
          tip_amount: true,
          payments: {
            where: { state: { in: [...SETTLED_PAYMENT_STATES] as payments_state_enum[] } },
            select: { id: true, state: true, amount: true, withheld_amount: true, gateway_response: true },
          },
          refunds: COMPLETED_REFUNDS_NET_SELECT,
        },
      });
      if (
        !order ||
        order.payment_form === '2' ||
        ['cancelled', 'refunded'].includes(order.state as string)
      ) {
        return false;
      }
      return !isOrderFullyPaid(order);
    } catch (err) {
      this.logger.warn(
        `PrintFiscalGate: no se pudo leer el pago de la orden ${orderId} (${(err as Error)?.message ?? err}); se imprime sin rótulo de pre-cuenta.`,
      );
      return false;
    }
  }

  /**
   * ¿La tienda tiene configuración DIAN propia habilitada en producción para
   * `invoicing` sobre SU entidad contable?
   *
   * Estrategia:
   *  - Buscar TODAS las `dian_configurations` candidatas del tenant: tipo
   *    `invoicing`, ambiente `production`, habilitación `enabled`, y que
   *    correspondan a esta tienda (store_id = X) o al consolidado de la org
   *    (store_id IS NULL — `fiscal_scope = ORGANIZATION`).
   *  - Para cada una, delegar a `resolveOwnSoftwareConfig({ requireProduction:
   *    true })`: ese método ejecuta la batería completa de checks de la DIAN
   *    (cert vigente, NIT del cert, resolución no agotada, ClTec propia, etc.)
   *    y lanza si algo no cumple. La primera que pase es la que cuenta.
   *  - Si ninguna pasa, la tienda NO puede emitir FE en producción ahora.
   *
   * Sin re-implementar la batería: una decisión de impresión que no pasara
   * por la misma lista de chequeos que el gate de emisión divergería en
   * cuanto la DIAN agregue un nuevo requisito, y la divergencia se descubriría
   * como "el ticket salió aunque la tienda no puede facturar".
   */
  private async storeCanEmitFeInProduction(
    storeId: number,
    organizationId: number,
  ): Promise<boolean> {
    const candidates = await this.orgPrisma
      .withoutScope()
      .dian_configurations.findMany({
        where: {
          organization_id: organizationId,
          configuration_type: 'invoicing',
          environment: 'production',
          enablement_status: 'enabled',
          OR: [{ store_id: storeId }, { store_id: null }],
        },
        select: {
          id: true,
          accounting_entity_id: true,
          store_id: true,
        },
        orderBy: [{ is_default: 'desc' }, { created_at: 'desc' }],
      });

    if (!candidates.length) {
      return false;
    }

    // El resultado depende de la entidad contable, no de la fila: dos
    // configuraciones de la misma entidad se revisan una sola vez.
    const checked = new Set<number>();
    for (const cfg of candidates) {
      if (checked.has(cfg.accounting_entity_id)) continue;
      checked.add(cfg.accounting_entity_id);
      try {
        await this.readiness.resolveOwnSoftwareConfig({
          organization_id: organizationId,
          store_id: storeId,
          accounting_entity_id: cfg.accounting_entity_id,
          configuration_type: 'invoicing',
          document_type: 'sales_invoice',
          requireProduction: true,
        });
        return true;
      } catch (err) {
        // No listo todavía (cert vencido, resolución agotada, ClTec
        // contaminada, etc.). Probamos con la siguiente configuración.
        this.logger.debug(
          `PrintFiscalGate: dian_configurations ${cfg.id} no lista para emitir FE (${(err as Error)?.message ?? err}); probando siguiente.`,
        );
      }
    }

    return false;
  }
}