import { Injectable, inject } from '@angular/core';
import { Observable, firstValueFrom, from, of } from 'rxjs';
import { delay, map, switchMap } from 'rxjs/operators';
import {
  TicketData,
  PrinterConfig,
  PrintOptions,
} from '../models/ticket.model';
import { CurrencyFormatService } from '../../../../../shared/pipes/currency';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { PrintFormat } from '../../../../../core/models/store-settings.interface';
import { PrintFormatType } from '../../../../../core/models/print-formats.model';
import {
  DocumentPrintService,
  PRE_BILL_NOTICE_HTML,
  type PrintResult,
} from '../../../../../shared/services/print';
import { PrintGatewayClientService } from '../../../../../shared/services/print/print-gateway-client.service';
import type { PrintTrigger } from '../../../../../shared/services/print';
import {
  MAX_UNANSWERED_IN_A_ROW,
  PrintUnansweredError,
} from '../../../../../shared/services/vendix-print/direct-print.service';
import type { PrintJob } from '../../../../../shared/services/vendix-print/vendix-print.models';
import { normalizeFiscalResponsibilityCode } from '../../../../../shared/constants/fiscal-responsibilities.constants';
import { POS_DATE_TIME_FORMAT } from '../utils/pos-date-time.util';

/**
 * Ticket-specific CSS handed to `DocumentPrintService`. The `@page` rule is NOT
 * here on purpose: paper geometry belongs to the print service, which resolves
 * it from `receipts.printing.pos_ticket`. This block only styles the ticket
 * card itself and flattens it for paper.
 */
const TICKET_PRINT_STYLES = `
            body { font-family: Arial, sans-serif; margin: 0; padding: 20px; background: #f5f5f5; }
            .ticket { background: white; border: 1px solid #ccc; border-radius: 8px; box-shadow: 0 2px 10px rgba(0,0,0,0.1); }
            @media print {
              body { padding: 0; background: white; }
              .ticket { border: none; border-radius: 0; box-shadow: none; }
            }`;

/**
 * CALIDADES FISCALES IMPRIMIBLES — num. 12 del art. 11 de la Res. DIAN
 * 000165/2023. Espejo declarado de `PRINTABLE_FISCAL_QUALITIES` en
 * `apps/backend/.../print-formats/services/fiscal-issuer-identity.ts`; es una
 * re-implementación y no un import porque ninguna librería compartida es dueña
 * de esto hoy, igual que el gemelo de `apps/mobile`.
 *
 * Este bloque imprimía antes «Responsable de IVA» a partir de `tax_regime`.
 * Esa leyenda salía del art. 506 E.T., DEROGADO por la Ley 1943/2018 (art. 122)
 * y la Ley 2010/2019 (art. 160): un restaurante responsable únicamente de INC
 * recibía en su tiquete una obligación tributaria que no tiene. El art. 617
 * lit. i) E.T. sólo exige indicar la calidad de retenedor, y el num. 12
 * enumera EXACTAMENTE estas cuatro, «cuando corresponda». Si no corresponde
 * ninguna, NO se imprime renglón alguno — la leyenda se elimina, no se
 * reemplaza por «No responsable de IVA».
 */
const PRINTABLE_FISCAL_QUALITIES: ReadonlyArray<{ code: string; label: string }> = [
  { code: 'O-23', label: 'Agente retenedor del Impuesto sobre las Ventas (IVA)' },
  { code: 'O-15', label: 'Autorretenedor del Impuesto sobre la Renta y Complementarios' },
  { code: 'O-13', label: 'Gran contribuyente' },
  { code: 'O-47', label: 'Contribuyente del Régimen Simple de Tributación (SIMPLE)' },
];

/**
 * Renglón de calidades del emisor, o `''` cuando no ostenta ninguna (el header
 * ya descarta las líneas vacías con `.filter(Boolean)`).
 *
 * Normaliza antes de comparar porque `fiscal_data.tax_responsibilities` guarda
 * lo que el tenant cargó: la casilla 53 cruda (`'13'`) o el código canónico
 * (`'O-13'`).
 */
export function resolveFiscalQualitiesLine(
  taxResponsibilities: unknown,
): string {
  const codes = new Set(
    (Array.isArray(taxResponsibilities) ? taxResponsibilities : [])
      .filter((code): code is string => typeof code === 'string')
      .map((code) => normalizeFiscalResponsibilityCode(code))
      .filter(Boolean),
  );
  return PRINTABLE_FISCAL_QUALITIES.filter((q) => codes.has(q.code))
    .map((q) => q.label)
    .join(' | ');
}

/**
 * Tickets rendered before handing the main thread back. Rendering is pure string
 * building, so a 300-order batch never awaits anything and the browser paints
 * nothing — including the progress bar — until it finishes. Yielding every N
 * tickets costs one macrotask per chunk and keeps the UI alive.
 */
const BATCH_YIELD_EVERY = 20;

/**
 * Resultado de `printTicketsBatch`.
 *
 * Un lote puede salir en varias tandas (un diálogo por tanda) cuando el backend
 * resuelve las órdenes a formatos distintos: factura electrónica vs tiquete
 * POS, o papeles distintos. Un documento HTML solo admite un `<head>` y un
 * `@page`, así que mezclarlos en uno solo imprimiría mal la mitad del lote.
 */
export interface TicketBatchPrintResult {
  /**
   * Tiquetes que llegaron a un documento entregado al diálogo de impresión.
   * `window.print()` no informa si el operador canceló el diálogo, así que esto
   * NO garantiza papel: solo que el documento se le presentó.
   */
  rendered: number;
  /** De `rendered`, cuántos salieron directo por Vendix Print, sin diálogo. */
  direct?: number;
  /** Hojas resultantes (suma de copias de los documentos enviados al diálogo). */
  pages: number;
  /** Documentos (diálogos) abiertos. */
  groups: number;
  /** `format_type` de cada tanda enviada, en el orden en que salieron. */
  groupFormats: PrintFormatType[];
  /** Órdenes que NO llegaron al diálogo: no resolvieron o su tanda falló. */
  failedOrderIds: number[];
  /**
   * Tiquetes fallidos sin id de orden (ni `orderId` ni `id` numérico). No caben
   * en `failedOrderIds`, pero cuentan como no enviados: sin este conteo el
   * total de fallidas quedaría corto.
   */
  failedWithoutIdCount: number;
  /** Mensaje legible para el operador del primer fallo, si hubo alguno. */
  failureMessage?: string;
  /**
   * Vendix Print no contestó por estas órdenes: pudieron salir. No van en
   * `failedOrderIds`; el mensaje las nombra y pide mirar la impresora.
   */
  unansweredMessage?: string;
}

/** Pide mirar la impresora, y nombra las órdenes, antes de repetirlas. */
const unansweredOrdersMessage = (orders: readonly string[]): string =>
  orders.length === 1
    ? `No sabemos si salió la orden ${orders[0]}. Mira la impresora antes de volver a imprimirla.`
    : `No sabemos si salieron las órdenes ${orders.join(', ')}. Mira la impresora antes de volver a imprimirlas.`;

/**
 * Error de dominio de la impresión por lote: su `message` está redactado para
 * el operador y se puede mostrar tal cual. El detalle técnico va en `detail`
 * (consola), nunca al toast.
 */
export class TicketBatchPrintError extends Error {
  constructor(
    message: string,
    readonly detail?: string,
  ) {
    super(message);
    this.name = 'TicketBatchPrintError';
  }
}

/**
 * La impresión por lote se canceló desde fuera (el operador navegó a otra
 * pantalla). No es un fallo que mostrar, salvo `notice`: lo que ya se le había
 * mandado a Vendix Print sale igual, y la persona tiene que saberlo.
 */
export class TicketBatchPrintCancelledError extends Error {
  constructor(readonly notice?: string) {
    super('La impresión por lote se canceló.');
    this.name = 'TicketBatchPrintCancelledError';
  }
}

/** Letra de las tablas de líneas del tiquete y la menor a la que baja (6 pt). */
const LINE_TABLE_FONT_PX = 11;
const MIN_LINE_TABLE_FONT_PX = 8;
/** Parte del ancho que se guarda para el nombre mientras la letra pueda bajar. */
const MIN_LINE_NAME_SHARE = 0.3;
/** Avance de una letra monoespaciada, en em, con holgura (Courier y Menlo: 0,60). */
const MONOSPACE_EM = 0.61;
/** `padding: 2px` por lado. */
const LINE_CELL_PADDING_PX = 4;

/**
 * T150 — tabla de líneas en rollo: ningún número se parte ni se sale del ancho
 * imprimible. `namePercent` es el ancho de siempre del nombre y `numberColumns`,
 * los textos de cada columna de números. Si al nombre no le queda lo mínimo,
 * baja la letra; si ni con la menor caben los números, vuelve la tabla fija,
 * que los parte pero no los pierde.
 */
function rollLineTable(
  contentWidthMm: number,
  namePercent: number,
  numberColumns: string[][],
): { layout: string; wrap: string; fontPx: number; namePercent: number } {
  const available = (contentWidthMm * 96) / 25.4;
  const widestWords = numberColumns.map((texts) =>
    Math.max(0, ...texts.flatMap((text) => text.split(/[ \t\n]+/)).map((word) => word.length)),
  );
  const nameWidth = (fontPx: number): number =>
    widestWords.reduce(
      (left, chars) => left - chars * MONOSPACE_EM * fontPx - LINE_CELL_PADDING_PX,
      available,
    );
  let fontPx = LINE_TABLE_FONT_PX;
  while (fontPx > MIN_LINE_TABLE_FONT_PX && nameWidth(fontPx) < available * MIN_LINE_NAME_SHARE) {
    fontPx -= 0.5;
  }
  const left = nameWidth(fontPx);
  // Al nombre le tiene que caber al menos una letra.
  if (left < fontPx + LINE_CELL_PADDING_PX) {
    return { layout: 'fixed', wrap: 'anywhere', fontPx, namePercent };
  }
  // Con el papel justo, el nombre pide todo: los números quedan en su ancho
  // mínimo y ninguna otra columna guarda espacio de sobra.
  const tight = left < (available * namePercent) / 100;
  return { layout: 'auto', wrap: 'normal', fontPx, namePercent: tight ? 100 : namePercent };
}

/** Bounded wait for a currency load already in flight (see `ensureCurrencyLoaded`). */
const CURRENCY_WAIT_TIMEOUT_MS = 1_000;
const CURRENCY_WAIT_STEP_MS = 50;

/**
 * Store/organization data carried by the browser session (`localStorage`), kept
 * apart from `TicketData` so it can be resolved once per batch and then merged
 * into every ticket WITHOUT mutating either the caller's payload or this
 * service's own `storeConfig`.
 */
interface TicketSessionOverlay {
  store?: Partial<NonNullable<TicketData['store']>>;
  organization?: TicketData['organization'];
}

/**
 * CP-REFUND-FLOW-REDESIGN paso 9b — espejo estructural de
 * `TicketRefundLine` / `TicketRefundsSection`
 * (`orders/services/order-ticket.service.ts`, paso 9).
 *
 * Vive acá —y NO como import— porque la flecha de dependencias es
 * `orders → pos` de una sola vía (ver docblock de `OrderTicketService`): el
 * renderer del tiquete cliente no conoce el dominio `Order`. Tampoco va en
 * `ticket.model.ts`: la sección es opcional y aditiva, y ese contrato lo
 * consumen llamadores que nunca reembolsan. `readRefundsSection` la lee con
 * un cast local + guardas de runtime; un payload parcial o malformado
 * imprime el tiquete sin sección en vez de romper el papel.
 */
interface ClientTicketRefundLine {
  order_item_id: number;
  product_name: string;
  refunded_qty: number;
  refunded_amount: number;
}

interface ClientTicketRefundsSection {
  lines: ClientTicketRefundLine[];
  refunded_total: number;
  net_total: number;
}

/**
 * QUI-979 — espejo estructural de `TicketCreditSection`
 * (`orders/services/order-ticket.service.ts`, mismo paso).
 *
 * Vive acá —y NO como import— porque la flecha de dependencias es
 * `orders → pos` de una sola vía: el renderer del tiquete cliente no conoce
 * el dominio `Order`. Tampoco va en `ticket.model.ts`: la sección es
 * opcional y aditiva, y ese contrato lo consumen llamadores que nunca
 * venden a crédito. `readCreditSection` la lee con un cast local + guardas
 * de runtime; un payload parcial o malformado imprime el tiquete sin
 * sección en vez de romper el papel.
 */
interface ClientTicketCreditPayment {
  date_formatted: string;
  amount: number;
  method: string;
  is_initial: boolean;
}

interface ClientTicketCreditPending {
  number: number;
  state: string;
  due_date_formatted: string;
  balance: number;
}

interface ClientTicketCreditSection {
  is_installments: boolean;
  total: number;
  paid_total: number;
  balance: number;
  installments_total: number;
  installments_paid: number;
  last_payment: { amount: number; date_formatted: string } | null;
  payments: ClientTicketCreditPayment[];
  pending_installments: ClientTicketCreditPending[];
}

/** Fecha corta + hora con a. m./p. m., sin segundos (QUI-997). */
const TICKET_DATE_TIME_FORMAT = POS_DATE_TIME_FORMAT;

/**
 * QUI-1324 — todo dato de usuario que el tiquete interpola en su HTML (cliente,
 * ítems, cajero, adiciones, etiquetas). El tiquete se escribe en un iframe de
 * impresión del mismo origen: sin escapar, un nombre de cliente con
 * `<img onerror>` corre en la sesión del cajero.
 */
function escapeTicketText(value: string | number | null | undefined): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

@Injectable({
  providedIn: 'root',
})
export class PosTicketService {
  private currencyService = inject(CurrencyFormatService);
  private authFacade = inject(AuthFacade);
  private documentPrint = inject(DocumentPrintService);
  // Batch gateway rendering needs full HTML so each document's effective
  // template shell and paper metadata can be checked before assembling it.
  private gatewayClient = inject(PrintGatewayClientService);

  private defaultPrinterConfig: PrinterConfig = {
    name: 'Default Thermal Printer',
    type: 'thermal',
    paperWidth: 80,
    format: 'thermal_80',
    copies: 1,
    autoPrint: true,
    printHeader: true,
    printFooter: true,
    printBarcode: true,
  };

  /**
   * Printer config for the POS ticket, projected from the paper the shared
   * `DocumentPrintService` resolved for the `pos_ticket` document.
   *
   * The service owns the resolution (`receipts.printing.pos_ticket`, then the
   * legacy `pos_ticket_format` / `pos_ticket_copies` mirrors, then
   * `PRINT_DEFAULTS`); this method only reshapes it into the `PrinterConfig`
   * the ticket renderer has always consumed.
   */
  private currentPrinterConfig(formatOverride?: PrintFormat): PrinterConfig {
    const paper = this.documentPrint.resolveConfig('pos_ticket', {
      format: formatOverride,
    });

    return {
      ...this.defaultPrinterConfig,
      type: paper.isRoll ? 'thermal' : 'standard',
      paperWidth: paper.contentWidthMm,
      format: paper.format,
      // 0 copies means "do not print"; the callers that ask for an explicit
      // print still get one, so clamp to at least 1 here.
      copies: Math.max(1, paper.copies),
    };
  }

  /**
   * Whether the tax breakdown belongs on this ticket.
   *
   * The POS ticket is not the fiscal document when the sale already produced an
   * electronic invoice — repeating the breakdown on an informative copy invites
   * the buyer to treat the ticket as the invoice.
   *
   * Beyond that, `printsVatBreakdown` requires the merchant to have ACTIVATED
   * the `invoicing` fiscal area and not be a non-VAT-responsible merchant. The
   * previous condition only tested VAT responsibility, and its indeterminate
   * branch resolves to `true`, so a merchant that never started the fiscal
   * wizard (no `fiscal_data` at all) still printed a breakdown it cannot back.
   *
   * It is NOT dropped unconditionally: the electronic POS equivalent document
   * (Res. 000165/2023) does grant the buyer IVA descontable when it identifies
   * them, and that requires the tax to be stated.
   */
  private shouldShowTaxes(ticketData: TicketData): boolean {
    if (ticketData.electronicInvoice) return false;
    return this.authFacade.printsVatBreakdown();
  }

  /**
   * CP-REFUND-FLOW-REDESIGN paso 9b — lee la sección Reembolsos opcional que
   * `OrderTicketService.toTicketData` adjunta (`RefundAwareTicketData`, paso
   * 9) con un cast estructural local: importar ese tipo invertiría la flecha
   * `orders → pos`.
   *
   * Solo líneas con cantidad devuelta > 0 (misma semántica del provider
   * backend); sin ellas —o con un payload parcial— devuelve `undefined` y el
   * tiquete sale idéntico al histórico. Nunca lanza: un tiquete sin sección
   * vale más que ningún tiquete.
   */
  private readRefundsSection(
    ticketData: TicketData,
  ): ClientTicketRefundsSection | undefined {
    const raw = (
      ticketData as TicketData & { refunds?: Partial<ClientTicketRefundsSection> }
    ).refunds;
    if (!raw || !Array.isArray(raw.lines)) return undefined;
    const lines = raw.lines.filter(
      (line: ClientTicketRefundLine): line is ClientTicketRefundLine =>
        !!line &&
        Number(line.refunded_qty) > 0 &&
        Number.isFinite(Number(line.refunded_amount)),
    );
    if (lines.length === 0) return undefined;
    const refundedTotal = Number(raw.refunded_total);
    if (!Number.isFinite(refundedTotal)) return undefined;
    const netTotal = Number.isFinite(Number(raw.net_total))
      ? Number(raw.net_total)
      : ticketData.total - refundedTotal;
    return { lines, refunded_total: refundedTotal, net_total: netTotal };
  }

  /**
   * QUI-979 — lee la sección Crédito opcional que
   * `OrderTicketService.toTicketData` adjunta (`CreditAwareTicketData`) con
   * un cast estructural local: importar ese tipo invertiría la flecha
   * `orders → pos`.
   *
   * A diferencia de reembolsos, la sección puede existir sin líneas (crédito
   * sin abonos todavía: total + saldo + calendario valen el papel). Solo
   * exige totales finitos; arreglos parciales se sanean a vacíos y un
   * payload malformado devuelve `undefined` — el tiquete sale idéntico al
   * histórico. Nunca lanza: un tiquete sin sección vale más que ningún
   * tiquete.
   */
  private readCreditSection(
    ticketData: TicketData,
  ): ClientTicketCreditSection | undefined {
    const raw = (
      ticketData as TicketData & { credit?: Partial<ClientTicketCreditSection> }
    ).credit;
    if (!raw || typeof raw !== 'object') return undefined;
    const total = Number(raw.total);
    const paidTotal = Number(raw.paid_total);
    const balance = Number(raw.balance);
    if (
      !Number.isFinite(total) ||
      !Number.isFinite(paidTotal) ||
      !Number.isFinite(balance)
    ) {
      return undefined;
    }
    const payments = (Array.isArray(raw.payments) ? raw.payments : []).filter(
      (p): p is ClientTicketCreditPayment =>
        !!p && Number.isFinite(Number((p as ClientTicketCreditPayment).amount)),
    );
    const pending = (
      Array.isArray(raw.pending_installments) ? raw.pending_installments : []
    ).filter(
      (p): p is ClientTicketCreditPending =>
        !!p && Number.isFinite(Number((p as ClientTicketCreditPending).number)),
    );
    const lastPayment =
      raw.last_payment &&
      typeof raw.last_payment === 'object' &&
      Number.isFinite(Number(raw.last_payment.amount))
        ? {
            amount: Number(raw.last_payment.amount),
            date_formatted: String(raw.last_payment.date_formatted ?? ''),
          }
        : null;
    return {
      is_installments: raw.is_installments === true,
      total,
      paid_total: paidTotal,
      balance,
      installments_total: Number(raw.installments_total) || 0,
      installments_paid: Number(raw.installments_paid) || 0,
      last_payment: lastPayment,
      payments: payments.map((p) => ({
        date_formatted: String(p.date_formatted ?? ''),
        amount: Number(p.amount),
        method: String(p.method ?? 'Abono'),
        is_initial: p.is_initial === true,
      })),
      pending_installments: pending.map((p) => ({
        number: Number(p.number),
        state: String(p.state ?? ''),
        due_date_formatted: String(p.due_date_formatted ?? ''),
        balance: Number(p.balance ?? 0),
      })),
    };
  }

  /**
   * Last-resort shape when neither the ticket nor the session carries the store.
   * Deliberately empty instead of the sample values it used to hold: a ticket the
   * buyer may keep as support for a purchase must never print an invented
   * address or NIT, and the header omits whatever is missing.
   */
  private storeConfig = {
    name: '',
    address: '',
    phone: '',
    email: '',
    taxId: '',
    id: 0,
    logo: '',
  };

  /**
   * Legal identity of whoever issues this ticket, mirroring the backend's
   * `resolveIssuer` (invoice-pdf.service.ts) so the paper cannot state a razón
   * social or NIT different from the one the DIAN validated.
   *
   * `fiscalData()` is already resolved by `fiscal_scope`, the same criterion the
   * signed XML uses: the habilitación may belong to the store or to the
   * organization. The header used to print `stores.name` and the raw store id
   * labelled as CIIU, so a POS equivalent document went out with a commercial
   * name, no NIT and a bogus economic-activity code.
   */
  private resolveIssuer(fallbackOrganization?: any): {
    legal_name: string;
    nit: string;
    address: string;
    /** Num. 12 art. 11 Res. 000165/2023; `''` cuando no corresponde ninguna. */
    fiscal_qualities: string;
    ciiu: string;
  } {
    const fiscal = (this.authFacade.fiscalData() ?? {}) as Record<string, any>;
    // The session copy is the fallback for a print issued before the NgRx state
    // rehydrates; `tax_id` is the real column name — the header used to read a
    // camelCase `taxId` that never existed, which is why no NIT was printed.
    const organization = this.authFacade.userOrganization() ?? fallbackOrganization;

    // The check digit must come from the same field as the base it verifies:
    // `fiscal_data` can carry both `nit`/`nit_dv` and `tax_id`/`tax_id_dv` with
    // different values, and pairing a base with the other's DV prints an
    // arithmetically invalid NIT.
    const [nit_base, dv] = fiscal['nit']
      ? [fiscal['nit'], fiscal['nit_dv']]
      : fiscal['tax_id']
        ? [fiscal['tax_id'], fiscal['tax_id_dv']]
        : [organization?.tax_id, undefined];

    return {
      legal_name:
        fiscal['legal_name'] || organization?.legal_name || organization?.name || '',
      nit: nit_base ? (dv ? `${nit_base}-${dv}` : `${nit_base}`) : '',
      address: [fiscal['fiscal_address'], fiscal['city'], fiscal['department']]
        .filter(Boolean)
        .join(', '),
      fiscal_qualities: resolveFiscalQualitiesLine(
        fiscal['tax_responsibilities'],
      ),
      ciiu: fiscal['ciiu_code'] || fiscal['ciiu'] || '',
    };
  }

  printTicket(
    ticketData: TicketData,
    options: PrintOptions = {},
  ): Observable<boolean> {
    const printOptions = { ...this.getDefaultPrintOptions(), ...options };

    return of(ticketData).pipe(
      switchMap(async () => {
        let operationSuccessful = true;
        if (printOptions.printReceipt) {
          // [print-fiscal-gate P4] — El switch client-side formato/documentId
          // se elimina: hoy lo decide el backend en `/resolve-for-document`.
          // Si el gateway falla, el error se eleva al caller (no más caída
          // silenciosa al emisor legacy). `renderTicketBody` y
          // `generateTicketHTML` quedan en el archivo, marcados
          // `@deprecated`, para defensa contra regresión (ver regla del
          // dueño: nunca borrar sin permiso).
          const candidateDocId =
            ticketData.orderId != null && !isNaN(Number(ticketData.orderId))
              ? Number(ticketData.orderId)
              : Number.isInteger(Number(ticketData.id)) && Number(ticketData.id) > 0
                ? Number(ticketData.id)
                : null;

          let receiptPrinted = false;
          if (candidateDocId) {
            const result = await this.documentPrint.resolveAndPrint({
              documentType: 'pos_order',
              documentId: candidateDocId,
              trigger: printOptions.trigger ?? 'explicit',
            });
            receiptPrinted = result.documents > 0;
            if (result.announced) printOptions.onAnnounced?.();
          }

          // A central automatic-print gate may intentionally omit printing
          // after a merchant disables it while FE emission was pending.
          operationSuccessful = receiptPrinted;
        }

        if (printOptions.openCashDrawer) {
          this.openCashDrawer();
        }

        if (printOptions.smsReceipt && ticketData.customer?.phone) {
          this.smsTicket(ticketData, ticketData.customer.phone);
        }

        return operationSuccessful;
      }),
    );
  }

  /**
   * QUI-1324 — «Imprimir ticket» de una orden guardada: el MISMO camino que el
   * botón del detalle de la orden, el POS y la mesa. El backend decide el
   * documento (FE emitida → la FE; si no, el tiquete POS con el formato de la
   * tienda) y, si la cuenta todavía no está pagada, el tiquete sale con un
   * «Pre-cuenta» pequeño. Los errores del gateway suben al llamador.
   */
  printOrderTicket(orderId: number): Promise<PrintResult> {
    return this.documentPrint.resolveAndPrint({
      documentType: 'pos_order',
      documentId: orderId,
      trigger: 'explicit',
      markPreBill: true,
    });
  }

  /**
   * QUI-1324 — «Imprimir ticket» de un carrito que todavía no es orden: el
   * tiquete POS (mismo renderer, papel y copias de `pos_ticket`) armado con
   * los datos del carrito y rotulado «Pre-cuenta». No crea orden ni llama al
   * backend: no hay documento que el gateway pueda resolver.
   *
   * Limitación conocida: usa el renderer local (`renderTicketBody`), que no
   * aplica la plantilla del Hub (logo, secciones, columnas, estilos). Las
   * cifras son las mismas; el diseño puede diferir del tiquete de la orden.
   */
  async printPreBillTicket(ticketData: TicketData): Promise<void> {
    await this.ensureCurrencyLoaded();
    const printer = this.currentPrinterConfig();
    const body = await this.renderTicketBody(
      { ...ticketData, preBill: true },
      printer,
      this.resolveSessionStore(),
    );
    await this.printPreBillHtml(body, printer.copies);
  }

  /**
   * `formatOverride` lets the settings preview render a format the merchant is
   * still choosing, before it is saved to `receipts.pos_ticket_format`.
   *
   * @deprecated [print-fiscal-gate P4] — El motor único de impresión es el
   *   Print Gateway del backend; este helper produce HTML local que se queda
   *   ciego a los `definition.logo`, `company_block`, `sections`, `columns`,
   *   `styles` y `tokens` configurados en el Hub (sí respeta papel y copias
   *   de `receipts.printing.pos_ticket`). Lo usan dos caminos mientras no
   *   exista un render por gateway que los cubra — ver backlog:
   *   - el batch >1 de `printTicketsBatch` («un solo diálogo para N tickets»);
   *   - QUI-1324: «Imprimir ticket» del carrito sin orden guardada (o con
   *     cambios sin guardar), vía `printPreBillTicket` → `renderTicketBody`.
   *     No hay documento persistido que el gateway pueda resolver, así que
   *     esa pre-cuenta no lleva la plantilla del Hub.
   *   NO borrar (regla del dueño: nada sin permiso explícito).
   */
  async generateTicketHTML(
    ticketData: TicketData,
    formatOverride?: PrintFormat,
  ): Promise<string> {
    await this.ensureCurrencyLoaded();

    return this.renderTicketBody(
      ticketData,
      this.currentPrinterConfig(formatOverride),
      this.resolveSessionStore(),
    );
  }

  /**
   * Reads the session's store/organization/logo from `localStorage` ONCE.
   *
   * Two `JSON.parse` calls per ticket was invisible for a single POS sale and is
   * 600 parses on the main thread for a 300-order batch, so the batch resolves
   * this once and reuses the result.
   *
   * It returns an overlay instead of a merged store on purpose: the previous
   * code did `let store = ticketData.store || this.storeConfig` and then wrote
   * `store.address = …` / `store.logo = …` on it. With no `ticketData.store`
   * that mutated `this.storeConfig` — state of a `providedIn: 'root'` service —
   * so the first ticket's address and logo leaked into every later ticket of the
   * batch and into the rest of the session; with a `ticketData.store` it mutated
   * the caller's own object.
   */
  private resolveSessionStore(): TicketSessionOverlay {
    const overlay: TicketSessionOverlay = {};

    try {
      const authState = localStorage.getItem('vendix_auth_state');
      if (authState) {
        const parsedState = JSON.parse(authState);
        const parsedUser = parsedState.user;
        if (parsedUser) {
          if (parsedUser.store) {
            overlay.store = { ...parsedUser.store };
          }
          if (parsedUser.organizations) {
            overlay.organization = parsedUser.organizations;
          }
          if (
            Array.isArray(parsedUser.addresses) &&
            parsedUser.addresses.length > 0
          ) {
            const addr = parsedUser.addresses[0];
            // Applied after the session store so it keeps winning over
            // `parsedUser.store.address`, exactly as the old order of writes did.
            overlay.store = {
              ...overlay.store,
              address: `${addr.address_line1}${addr.address_line2 ? ', ' + addr.address_line2 : ''}, ${addr.city}`,
            };
          }
        }
      }
      const appConfig = localStorage.getItem('vendix_app_config');
      if (appConfig) {
        const parsedConfig = JSON.parse(appConfig);
        if (parsedConfig.branding?.logo?.url) {
          overlay.store = {
            ...overlay.store,
            logo: parsedConfig.branding.logo.url,
          };
        }
      }
    } catch (e) {
      console.error('Error getting data from localStorage:', e);
    }

    return overlay;
  }

  /**
   * The ticket itself (the `.ticket` element), without the page wrapper. Every
   * consumer goes through here — single sale, settings preview and batch — so
   * the three documents cannot drift apart.
   *
   * @deprecated [print-fiscal-gate P4] — Ver `generateTicketHTML`. El motor
   *   único es el gateway; este método queda como soporte del batch >1 y de
   *   la pre-cuenta del carrito sin orden guardada (`printPreBillTicket`,
   *   QUI-1324) mientras no exista render equivalente en backend. NO borrar.
   */
  private async renderTicketBody(
    ticketData: TicketData,
    printer: PrinterConfig,
    overlay: TicketSessionOverlay,
  ): Promise<string> {
    const showTaxes = this.shouldShowTaxes(ticketData);
    // Without the breakdown, a `Subtotal` row that does not add up to `TOTAL`
    // leaves the difference orphaned on paper: `subtotal` arrives from the
    // backend as the tax-free base and `total` as the taxed amount. A merchant
    // that does not itemise VAT prints the final price, not a broken sum.
    const showSubtotal = showTaxes || !(ticketData.tax > 0);
    // Composed, never mutated: `this.storeConfig` is service state and
    // `ticketData.store` belongs to the caller. Precedence is the historical
    // one — session overlay beats the ticket's own store, which beats the empty
    // fallback.
    const store = {
      ...this.storeConfig,
      ...(ticketData.store ?? {}),
      ...(overlay.store ?? {}),
    };
    const organization = overlay.organization ?? ticketData.organization;

    // QUI-997: el toLocaleString() pelado imprimía "01:37:43" (segundos y sin
    // a. m./p. m., según el navegador). Mismo formato que la pre-cuenta.
    const date = new Date(ticketData.date).toLocaleString(
      'es-CO',
      TICKET_DATE_TIME_FORMAT,
    );

    /**
     * ¿Este tiquete va a una térmica de rollo?
     *
     * `currentPrinterConfig` deriva `type: paper.isRoll ? 'thermal' :
     * 'standard'`, así que ésta es la misma pregunta que el composer del
     * backend resuelve con `paper.is_roll`.
     *
     * La térmica quema puntos y no tiene tonos: un gris o un color de marca
     * se resuelve como trama y el papel térmico barato la ensucia. En rollo,
     * entonces, la jerarquía de las sublíneas la sostiene el PESO y el color
     * es negro pleno. En carta o media carta —el camino de quien imprime
     * tiquetes en una láser— el tiquete conserva su código de color, que ahí
     * sí se imprime como color y no cuesta legibilidad.
     */
    const isRollTicket = printer.type === 'thermal';
    /** Negro pleno en rollo; el color original en hoja. */
    const ink = (sheetColor: string): string =>
      isRollTicket ? '#000' : sheetColor;
    // T150 — en rollo la columna del número se ensancha hasta que quepa entero
    // y cede la descripción; si todo cabe, los anchos son los de siempre.
    const lineTable = (namePercent: number, numberColumns: string[][]) =>
      isRollTicket
        ? rollLineTable(printer.paperWidth, namePercent, numberColumns)
        : { layout: 'fixed', wrap: 'anywhere', fontPx: LINE_TABLE_FONT_PX, namePercent };

    // El marco gris (borde, esquinas redondeadas, sombra) vive SOLO en la
    // clase `.ticket` de TICKET_PRINT_STYLES, que `@media print` resetea a
    // `border: none; box-shadow: none;`. Repetirlo aquí en línea rompía ese
    // reseteo: un estilo en línea gana por especificidad sobre cualquier
    // regla de clase, incluida una dentro de `@media print`, así que el
    // marco de vista previa SÍ viajaba al documento impreso. Sólo queda
    // inline lo que es igual en pantalla e impresión (tipografía, ancho,
    // fondo blanco).
    let html = `
      <div class="ticket" style="font-family: monospace; width: 100%; box-sizing: border-box; overflow-wrap: anywhere; padding: 0; background: white;">
    `;
    // QUI-1324 — cuenta sin pagar: el mismo «Pre-cuenta» pequeño que lleva el
    // tiquete del gateway de una orden sin pagar.
    if (ticketData.preBill) {
      html += PRE_BILL_NOTICE_HTML;
    }

    if (printer.printHeader) {
      const issuer = this.resolveIssuer(organization);
      // Razón social leads the header; the commercial name only repeats when it
      // actually differs, so a store trading under its own legal name does not
      // print the same line twice.
      const heading = issuer.legal_name || store.name;
      const trade_name =
        store.name && store.name !== heading ? store.name : '';
      // The fiscal address is the one bound to the NIT; the session address is
      // only a fallback for stores with no fiscal block captured yet.
      const address = issuer.address || store.address;

      const lines = [
        trade_name,
        issuer.nit ? `NIT ${issuer.nit}` : '',
        ticketData.rnt ? `RNT ${ticketData.rnt}` : '',
        address,
        // Never the derogated regime legend: only the num. 12 qualities, and
        // only when one applies — `filter(Boolean)` drops the empty line.
        issuer.fiscal_qualities,
        // Never the store id: that was printed as a CIIU code and is not one.
        issuer.ciiu ? `CIIU: ${issuer.ciiu}` : '',
      ].filter(Boolean);

      html += `
        <div style="text-align: center; margin-bottom: 20px; border-bottom: 2px solid ${ink('#333')}; padding-bottom: 10px;">
      `;
      if (store.logo) {
        html += `<img src="${escapeTicketText(store.logo)}" style="max-width: min(100px, 100%); height: auto; margin-bottom: 10px;" alt="Logo" />`;
      }
      if (heading) {
        html += `
          <h2 style="margin: 0; font-size: 18px; font-weight: bold;">${escapeTicketText(heading)}</h2>
        `;
      }
      html += lines
        .map(
          (line) =>
            `<p style="margin: 2px 0; font-size: 12px;">${escapeTicketText(line)}</p>`,
        )
        .join('');
      html += `
        </div>
      `;
    }

    html += `
      <div style="margin-bottom: 15px;">
        ${ticketData.id ? `<p style="margin: 2px 0; font-size: 12px;"><strong>Ticket:</strong> #${escapeTicketText(ticketData.id)}</p>` : ''}
        <p style="margin: 2px 0; font-size: 12px;"><strong>Fecha:</strong> ${date}</p>
        <p style="margin: 2px 0; font-size: 12px;"><strong>Cajero:</strong> ${escapeTicketText(ticketData.cashier || 'N/A')}</p>
        ${ticketData.transactionId ? `<p style="margin: 2px 0; font-size: 12px;"><strong>Transacción:</strong> ${escapeTicketText(ticketData.transactionId)}</p>` : ''}
      </div>
      <hr style="border: 1px dashed #000; margin: 10px 0;">
    `;

    if (ticketData.customer) {
      // [print-fiscal-gate] — Precedencia: alias > nombre del cliente >
      // 'Consumidor Final' (placeholder de venta anónima). El alias es lo
      // que el cajero capturó al cierre ("Mesa 5", "Cliente mostrador").
      //
      // Distintivo (Consumidor Final) SOLO cuando el alias es exactamente el
      // placeholder. Un alias real ("mesa 3 señor de azul") va solo, sin
      // etiqueta: el dueño pidió el alias EN LUGAR de CF, no acompañado. Si
      // no hay alias, mostramos el nombre del cliente sin distintivo (el
      // nombre ya es el identificador real).
      const alias = (ticketData.customer.customerAlias || '').trim();
      const name = (ticketData.customer.name || '').trim();
      const customerFinalBadge = 'Consumidor Final';
      const isAliasPlaceholder =
        alias.length > 0 && alias.toLowerCase() === customerFinalBadge.toLowerCase();
      // Escapado ANTES de componer el distintivo: el nombre y el documento
      // los escribe el propio cliente al registrarse en la tienda online.
      const primaryName = escapeTicketText(alias || name || customerFinalBadge);
      const showFinalBadge = isAliasPlaceholder;
      const displayName = showFinalBadge
        ? `${primaryName} <span style="font-size: 10px; font-weight: 600; color: ${ink('#6b7280')};">(${customerFinalBadge})</span>`
        : primaryName;
      // For anonymous sales (empty name), show "000" as tax ID
      const displayTaxId = escapeTicketText(
        name ? ticketData.customer.taxId || '' : '000',
      );
      // Delivery address line, only rendered when present (counter POS sales
      // have no shipping address and must not show an empty line).
      const shippingAddress = escapeTicketText(
        ticketData.customer.shippingAddress || '',
      );
      html += `
        <div style="margin-bottom: 15px;">
          <p style="margin: 2px 0; font-size: 12px;"><strong>Cliente:</strong> ${displayName}</p>
          ${displayTaxId ? `<p style="margin: 2px 0; font-size: 12px;"><strong>Cédula:</strong> ${displayTaxId}</p>` : ''}
          ${shippingAddress ? `<p style="margin: 2px 0; font-size: 12px;"><strong>Dirección de entrega:</strong> ${shippingAddress}</p>` : ''}
        </div>
        <hr style="border: 1px dashed #000; margin: 10px 0;">
      `;
    }

    // Textos sin escapar: se miden antes de armar la tabla y se escapan al pintar.
    const itemNumbers = ticketData.items.map((item: any) => {
      const isWeightItem = item.weight && item.weight > 0;
      // QUI-648: la línea medida se imprime en su unidad de venta.
      const saleUnitCode = item.saleUnitCode || null;
      const saleQuantity =
        item.saleQuantity != null ? Number(item.saleQuantity) : null;
      const isSaleUnitItem = !isWeightItem && !!saleUnitCode && saleQuantity != null;
      const unitSuffix = isWeightItem
        ? '/' + (item.weight_unit || 'kg')
        : isSaleUnitItem && item.priceUnitCode
          ? // QUI-1080 — la unidad del PRECIO ($25.000/kg), no la pesada (g).
            // Sin `priceUnitCode` explícito no hay sufijo: caer a la unidad
            // de venta diría "$25.000/g", que es falso. Misma regla que la
            // confirmación (`derivedOrderItems`).
            '/' + item.priceUnitCode
          : '';
      const qtyDisplay = isWeightItem
        ? `${item.weight} ${item.weight_unit || 'kg'}`
        : isSaleUnitItem
          ? `${saleQuantity!.toLocaleString('es-CO', { maximumFractionDigits: 3 })} ${saleUnitCode}`
          : `${item.quantity}`;
      return {
        qty: qtyDisplay,
        unitPrice: `${this.currencyService.format(item.unitPrice)}${unitSuffix}`,
        total: this.currencyService.format(item.totalPrice),
      };
    });
    const itemTable = lineTable(38, [
      itemNumbers.map((n) => n.qty),
      itemNumbers.map((n) => n.unitPrice),
      itemNumbers.map((n) => n.total),
    ]);
    /** Las sublíneas nunca quedan más grandes que el nombre. */
    const sublinePx = Math.min(10, itemTable.fontPx);

    html += `
      <div style="margin-bottom: 15px;">
        <table style="width: 100%; table-layout: ${itemTable.layout}; font-size: ${itemTable.fontPx}px; border-collapse: collapse;">
          <tbody>
    `;

    ticketData.items.forEach((item: any, index: number) => {
      const numbers = itemNumbers[index];
      // Térmica de 80mm: la jerarquía de estas sublíneas ya no la sostiene el
      // color (se imprime como trama gris sucia), la sostiene el peso.
      const tierLine = item.appliedPriceTierName
        ? `<br><span style="font-size: ${sublinePx}px; font-weight: 600; color: ${ink('#92400e')};">Tarifa: ${escapeTicketText(item.appliedPriceTierName)}</span>`
        : '';
      const packageLine =
        item.isPackageUnit && item.unitsPerPackage
          ? `<br><span style="font-size: ${sublinePx}px; font-weight: 600; color: ${ink('#1d4ed8')};">x ${item.unitsPerPackage} unid c/u</span>`
          : '';
      const serialLine =
        Array.isArray(item.serials) && item.serials.length
          ? `<br><span style="font-size: ${sublinePx}px; font-weight: 600; color: ${ink('#6b7280')};">Serial: ${escapeTicketText(item.serials.join(', '))}</span>`
          : '';
      // QUI-653 — un pedido de mesa puede ser MIXTO: parte se consume ahí y
      // parte se empaca. El tiquete tiene que distinguir las dos partes, porque
      // es lo que el cliente revisa al pagar y lo que el mesero usa para saber
      // qué entregar empacado. Se marca por línea en vez de agrupar en dos
      // bloques para no reordenar el tiquete respecto a lo que el cliente vio
      // en la cuenta.
      const takeawayLine = item.isTakeaway
        ? `<br><span style="font-size: ${sublinePx}px; color: ${ink('#b45309')}; font-weight: 600;">** PARA LLEVAR **</span>`
        : '';
      // QUI-1324 — adiciones debajo de su producto, como en la pre-cuenta.
      const addonLines = (Array.isArray(item.addons) ? (item.addons as string[]) : [])
        .map(
          (addon) =>
            `<br><span style="font-size: ${sublinePx}px; color: ${ink('#6b7280')};">+ ${escapeTicketText(addon)}</span>`,
        )
        .join('');
      html += `
        <tr>
          <td style="width: ${itemTable.namePercent}%; padding: 2px; vertical-align: top; overflow-wrap: anywhere;">${escapeTicketText(item.name)}${addonLines}${tierLine}${packageLine}${serialLine}${takeawayLine}</td>
          <td style="width: 14%; text-align: center; padding: 2px; overflow-wrap: ${itemTable.wrap};">${escapeTicketText(numbers.qty)}</td>
          <td style="width: 24%; text-align: right; padding: 2px; overflow-wrap: ${itemTable.wrap};">${escapeTicketText(numbers.unitPrice)}</td>
          <td style="width: 24%; text-align: right; padding: 2px; overflow-wrap: ${itemTable.wrap};">${escapeTicketText(numbers.total)}</td>
        </tr>
      `;
    });

    html += `
          </tbody>
        </table>
      </div>
      <hr style="border: 1px dashed #000; margin: 10px 0;">
    `;

    // Taxes breakdown — omitted on informative copies of an electronic invoice
    // and for merchants with no active fiscal invoicing (see shouldShowTaxes).
    if (showTaxes) {
      // Only the tax the sale actually persisted. The old fallback derived it
      // from `totalPrice - unitPrice * quantity`, which is not a tax at all but
      // the line's leftover: with a line discount it goes negative, and with no
      // tax it printed a bogus `Imp: 0.00%` row per item. An item with no tax
      // now produces no line.
      const taxedItems = ticketData.items.filter((item) => (item.tax ?? 0) > 0);

      taxedItems.forEach((item, index) => {
        const taxAmount = item.tax ?? 0;
        const taxPercent = item.totalPrice
          ? ((taxAmount / item.totalPrice) * 100).toFixed(2)
          : '0.00';
        html += `<p style="margin: 2px 0; font-size: 11px;">A${index + 1}. ${escapeTicketText(item.name)} - Imp: ${taxPercent}% - ${this.currencyService.format(taxAmount)}</p>`;
      });

      if (taxedItems.length) {
        html += `<hr style="border: 1px dashed #000; margin: 10px 0;">`;
      }
    }

    html += `
      <div style="margin-bottom: 15px;">
        <table style="width: 100%; table-layout: fixed; font-size: 12px; border-collapse: collapse;">
          ${
            showSubtotal
              ? `
          <tr>
            <td style="text-align: left; padding: 2px;">Subtotal:</td>
            <td style="text-align: right; padding: 2px;">${this.currencyService.format(ticketData.subtotal)}</td>
          </tr>
          `
              : ''
          }
          ${
            ticketData.discount > 0
              ? `
          <tr>
            <td style="text-align: left; padding: 2px;">Descuento:</td>
            <td style="text-align: right; padding: 2px;">-${this.currencyService.format(ticketData.discount)}</td>
          </tr>
          `
              : ''
          }
          ${
            (ticketData.shipping ?? 0) > 0
              ? `
          <tr>
            <td style="text-align: left; padding: 2px;">Envío:</td>
            <td style="text-align: right; padding: 2px;">${this.currencyService.format(ticketData.shipping ?? 0)}</td>
          </tr>
          `
              : ''
          }
          ${
            showTaxes
              ? `
          <tr>
            <td style="text-align: left; padding: 2px;">Impuesto:</td>
            <td style="text-align: right; padding: 2px;">${this.currencyService.format(ticketData.tax)}</td>
          </tr>
          `
              : ''
          }
          ${
            (ticketData.withholding ?? 0) > 0
              ? `
          <tr>
            <td style="text-align: left; padding: 2px;">Retención:</td>
            <td style="text-align: right; padding: 2px;">-${this.currencyService.format(ticketData.withholding ?? 0)}</td>
          </tr>
          `
              : ''
          }
          <tr style="font-weight: bold; border-top: 1px solid #000;">
            <td style="text-align: left; padding: 2px;">TOTAL:</td>
            <td style="text-align: right; padding: 2px;">${this.currencyService.format(ticketData.total)}</td>
          </tr>
          ${
            ticketData.suggestedTip && ticketData.suggestedTip.amount > 0
              ? `
          <tr>
            <td style="text-align: left; padding: 2px;">${escapeTicketText(ticketData.suggestedTip.label)}:</td>
            <td style="text-align: right; padding: 2px;">${this.currencyService.format(ticketData.suggestedTip.amount)}</td>
          </tr>
          <tr style="font-weight: bold;">
            <td style="text-align: left; padding: 2px;">Total con propina:</td>
            <td style="text-align: right; padding: 2px;">${this.currencyService.format(ticketData.total + ticketData.suggestedTip.amount)}</td>
          </tr>
          `
              : ''
          }
          ${
            ticketData.isPartial
              ? `
          <tr>
            <td style="text-align: left; padding: 2px;">ABONO:</td>
            <td style="text-align: right; padding: 2px;">${this.currencyService.format(ticketData.amountPaid ?? 0)}</td>
          </tr>
          <tr style="font-weight: bold;">
            <td style="text-align: left; padding: 2px;">SALDO:</td>
            <td style="text-align: right; padding: 2px;">${this.currencyService.format(ticketData.balanceDue ?? 0)}</td>
          </tr>
          `
              : ''
          }
        </table>
        ${
          ticketData.isPartial
            ? `<p style="margin: 6px 0 0; font-size: 12px; font-weight: bold; text-align: center;">ABONADA</p>`
            : ''
        }
      </div>
    `;

    // CP-REFUND-FLOW-REDESIGN paso 9b — sección Reembolsos ADITIVA del
    // tiquete cliente. El TOTAL de arriba queda INTACTO (los documentos
    // originales no se reescriben); sin sección `readRefundsSection`
    // devuelve `undefined` y el render sale idéntico al de antes.
    const refundsSection = this.readRefundsSection(ticketData);
    if (refundsSection) {
      const refundTable = lineTable(44, [
        refundsSection.lines.map((line) => `Devueltos: ${line.refunded_qty}`),
        refundsSection.lines.map((line) => `-${this.currencyService.format(line.refunded_amount)}`),
      ]);
      const refundLineRows = refundsSection.lines
        .map(
          (line) => `
          <tr>
            <td style="width: ${refundTable.namePercent}%; padding: 2px; vertical-align: top; overflow-wrap: anywhere;">${escapeTicketText(line.product_name)}</td>
            <td style="width: 28%; text-align: center; padding: 2px; overflow-wrap: ${refundTable.wrap};">Devueltos: ${line.refunded_qty}</td>
            <td style="width: 28%; text-align: right; padding: 2px; overflow-wrap: ${refundTable.wrap};">-${this.currencyService.format(line.refunded_amount)}</td>
          </tr>
        `,
        )
        .join('');
      html += `
      <hr style="border: 1px dashed #000; margin: 10px 0;">
      <div style="margin-bottom: 15px;">
        <p style="margin: 2px 0; font-size: 12px; font-weight: bold;">REEMBOLSOS</p>
        <table style="width: 100%; table-layout: ${refundTable.layout}; font-size: ${refundTable.fontPx}px; border-collapse: collapse;">
          <tbody>
            ${refundLineRows}
          </tbody>
        </table>
        <table style="width: 100%; table-layout: fixed; font-size: 12px; border-collapse: collapse; margin-top: 4px;">
          <tr>
            <td style="text-align: left; padding: 2px;">Reembolsado:</td>
            <td style="text-align: right; padding: 2px;">-${this.currencyService.format(refundsSection.refunded_total)}</td>
          </tr>
          <tr style="font-weight: bold; border-top: 1px solid #000;">
            <td style="text-align: left; padding: 2px;">Neto:</td>
            <td style="text-align: right; padding: 2px;">${this.currencyService.format(refundsSection.net_total)}</td>
          </tr>
        </table>
      </div>
    `;
    }

    // QUI-979 — sección Crédito ADITIVA del tiquete cliente. El TOTAL de
    // arriba queda INTACTO (los documentos originales no se reescriben); sin
    // sección `readCreditSection` devuelve `undefined` y el render sale
    // idéntico al de antes. Va después de Reembolsos: el saldo por pagar es
    // el bloque accionable y va último, igual que en el backend.
    const creditSection = this.readCreditSection(ticketData);
    if (creditSection) {
      const quotaNote =
        creditSection.installments_total > 0
          ? ` (Cuotas ${creditSection.installments_paid} de ${creditSection.installments_total})`
          : '';
      const historyTable = lineTable(38, [
        creditSection.payments.map((p) => p.date_formatted),
        creditSection.payments.map((p) => this.currencyService.format(p.amount)),
      ]);
      const historyRows = creditSection.payments
        .map(
          (p) => `
          <tr>
            <td style="width: 30%; padding: 2px; vertical-align: top; overflow-wrap: ${historyTable.wrap};">${escapeTicketText(p.date_formatted)}</td>
            <td style="width: ${historyTable.namePercent}%; padding: 2px; vertical-align: top; overflow-wrap: anywhere;">${escapeTicketText(p.method)}${p.is_initial ? ' (inicial)' : ''}</td>
            <td style="width: 32%; text-align: right; padding: 2px; overflow-wrap: ${historyTable.wrap};">${this.currencyService.format(p.amount)}</td>
          </tr>
        `,
        )
        .join('');
      const stateLabel = (state: string): string =>
        state === 'partial' ? ' (parcial)' : state === 'overdue' ? ' (vencida)' : '';
      const pendingTable = lineTable(34, [
        creditSection.pending_installments.map((p) => p.due_date_formatted),
        creditSection.pending_installments.map((p) => this.currencyService.format(p.balance)),
      ]);
      const pendingRows = creditSection.pending_installments
        .map(
          (p) => `
          <tr>
            <td style="width: ${pendingTable.namePercent}%; padding: 2px; vertical-align: top; overflow-wrap: anywhere;">Cuota ${p.number}${stateLabel(p.state)}</td>
            <td style="width: 33%; text-align: center; padding: 2px; overflow-wrap: ${pendingTable.wrap};">${escapeTicketText(p.due_date_formatted)}</td>
            <td style="width: 33%; text-align: right; padding: 2px; overflow-wrap: ${pendingTable.wrap};">${this.currencyService.format(p.balance)}</td>
          </tr>
        `,
        )
        .join('');
      html += `
      <hr style="border: 1px dashed #000; margin: 10px 0;">
      <div style="margin-bottom: 15px;">
        <p style="margin: 2px 0; font-size: 12px; font-weight: bold;">CRÉDITO</p>
        <table style="width: 100%; table-layout: fixed; font-size: 12px; border-collapse: collapse;">
          <tr>
            <td style="text-align: left; padding: 2px;">Total del crédito:</td>
            <td style="text-align: right; padding: 2px;">${this.currencyService.format(creditSection.total)}</td>
          </tr>
          <tr>
            <td style="text-align: left; padding: 2px;">Abonado:${quotaNote}</td>
            <td style="text-align: right; padding: 2px;">${this.currencyService.format(creditSection.paid_total)}</td>
          </tr>
          <tr style="font-weight: bold; border-top: 1px solid #000;">
            <td style="text-align: left; padding: 2px;">Saldo pendiente:</td>
            <td style="text-align: right; padding: 2px;">${this.currencyService.format(creditSection.balance)}</td>
          </tr>
          ${
            creditSection.last_payment
              ? `
          <tr>
            <td style="text-align: left; padding: 2px;">Último abono:</td>
            <td style="text-align: right; padding: 2px;">${this.currencyService.format(creditSection.last_payment.amount)} · ${escapeTicketText(creditSection.last_payment.date_formatted)}</td>
          </tr>
          `
              : ''
          }
        </table>
        ${
          historyRows
            ? `
        <table style="width: 100%; table-layout: ${historyTable.layout}; font-size: ${historyTable.fontPx}px; border-collapse: collapse; margin-top: 4px;">
          <tbody>
            ${historyRows}
          </tbody>
        </table>
        `
            : ''
        }
        ${
          pendingRows
            ? `
        <table style="width: 100%; table-layout: ${pendingTable.layout}; font-size: ${pendingTable.fontPx}px; border-collapse: collapse; margin-top: 4px;">
          <tbody>
            ${pendingRows}
          </tbody>
        </table>
        `
            : ''
        }
      </div>
    `;
    }

    // Cobro multimétodo: cada método con su monto, mismo formato que el
    // tiquete del backend («Efectivo $20.000 · Transferencia $80.000»).
    const paymentMethodLine =
      ticketData.paymentBreakdown && ticketData.paymentBreakdown.length > 0
        ? ticketData.paymentBreakdown
            .map(
              (leg) =>
                `${escapeTicketText(leg.label)} ${this.currencyService.format(leg.amount)}`,
            )
            .join(' · ')
        : escapeTicketText(ticketData.paymentMethod);
    // QUI-1324 — una pre-cuenta todavía no tiene pago.
    if (!ticketData.preBill) html += `
      <div style="margin-bottom: 15px;">
        <p style="margin: 2px 0; font-size: 12px;"><strong>Método de pago:</strong> ${paymentMethodLine}</p>
        ${
          ticketData.cashReceived
            ? `
        <p style="margin: 2px 0; font-size: 12px;"><strong>Efectivo recibido:</strong> ${this.currencyService.format(ticketData.cashReceived)}</p>
        <p style="margin: 2px 0; font-size: 12px;"><strong>Cambio:</strong> ${this.currencyService.format(ticketData.change ?? 0)}</p>
        `
            : ''
        }
      </div>
    `;

    // QR Code for retroactive invoicing (Consumidor Final sales)
    if (ticketData.invoiceDataToken && ticketData.invoiceDataQrUrl) {
      const qrUrl = ticketData.invoiceDataQrUrl;
      try {
        const QRCode = await import('qrcode');
        const qrDataUrl = await QRCode.toDataURL(qrUrl, { width: 200, margin: 1 });
        html += `
          <hr style="border: 1px dashed #000; margin: 10px 0;">
          <div style="text-align: center; margin: 10px 0;">
            <p style="margin: 2px 0; font-size: 11px; font-weight: bold;">Solicite su factura electrónica</p>
            <img src="${qrDataUrl}" style="width: min(160px, 100%); height: auto; margin: 8px auto;" />
            <p style="margin: 2px 0; font-size: 10px;">Escanee el código QR o visite:</p>
            <p style="margin: 4px 0; font-size: 9px; word-break: break-all;">${escapeTicketText(qrUrl)}</p>
          </div>
        `;
      } catch (err) {
        // Fallback: just show URL without QR image
        html += `
          <hr style="border: 1px dashed #000; margin: 10px 0;">
          <div style="text-align: center; margin: 10px 0;">
            <p style="margin: 2px 0; font-size: 11px; font-weight: bold;">Solicite su factura electrónica</p>
            <p style="margin: 2px 0; font-size: 10px;">Visite:</p>
            <p style="margin: 4px 0; font-size: 9px; word-break: break-all;">${escapeTicketText(qrUrl)}</p>
          </div>
        `;
      }
    }

    if (printer.printFooter) {
      // The old footer always warned "esta factura electrónica no está avalada
      // por la DIAN", which is false when the sale did produce a validated
      // invoice: then the ticket is an informative copy and must point at it.
      const legalNotice = ticketData.electronicInvoice
        ? `<p style="margin: 5px 0; font-size: 11px; font-weight: bold;">Copia informativa. Factura electrónica No. ${escapeTicketText(ticketData.electronicInvoice.number)} validada por la DIAN</p>
           ${ticketData.electronicInvoice.cufe ? `<p style="margin: 2px 0; font-size: 8px; word-break: break-all;">CUFE: ${escapeTicketText(ticketData.electronicInvoice.cufe)}</p>` : ''}`
        : `<p style="margin: 5px 0; font-size: 11px; font-weight: bold;">Este documento no es una factura electrónica</p>`;

      // QUI-1324 — la pre-cuenta todavía no es una compra: sin despedida.
      const farewell = ticketData.preBill
        ? ''
        : `<p style="margin: 5px 0; font-size: 11px;">¡Gracias por su compra!</p>
          <p style="margin: 5px 0; font-size: 10px;">Vuelva pronto</p>`;

      html += `
        <hr style="border: 1px dashed #000; margin: 10px 0;">
        <div style="text-align: center; margin-top: 20px;">
          ${legalNotice}
          ${farewell}
          <p style="margin: 10px 0 0 0; font-size: 9px; color: ${ink('#666')};">
            ${new Date().toLocaleString('es-CO', TICKET_DATE_TIME_FORMAT)}
          </p>
        </div>
      `;
    }

    html += `</div>`;
    return html;
  }

  generateTicketPDF(ticketData: TicketData): Observable<Blob> {
    return of(ticketData).pipe(
      delay(1000),
      switchMap(async () => {
        const html = await this.generateTicketHTML(ticketData);
        return new Blob([html], { type: 'text/html' });
      }),
    );
  }

  /**
   * Prints N tickets as one document per compatible group, one dialog each.
   *
   * Copies are contiguous per ticket (order1 ×C, order2 ×C, …) rather than the
   * whole batch repeated C times, so the operator splits the stack by order
   * instead of collating 600 sheets by hand.
   *
   * Each resolved gateway document contributes its own configured copies.
   * A document can have one shell only, so results are grouped by
   * `head + width_mm + is_roll` (first-appearance order, order preserved
   * inside each group) and each group is printed as its own document,
   * sequentially. Usually 1 group; 2 when the selection mixes electronic
   * invoices and POS tickets.
   *
   * Vendix Print: each order whose format has a printer goes straight to it, in
   * the requested order (`direct` in the result); only the rest is grouped here.
   *
   * A group that fails to print does not abort the rest: its orders go to
   * `failedOrderIds`. Only when nothing at all reaches the printer does this
   * reject, with a {@link TicketBatchPrintError}.
   *
   * `signal` cancels the loop: it is checked before every render request,
   * before every group's dialog and before every `onProgress`, so a caller
   * that went away (navigation) never opens another dialog nor writes
   * progress. Aborting rejects with {@link TicketBatchPrintCancelledError}.
   * A dialog already open cannot be closed; the loop stops after it. Orders
   * already sent to Vendix Print still come out: the error's `notice` says so.
   */
  async printTicketsBatch(
    tickets: readonly TicketData[],
    options?: {
      formatOverride?: PrintFormat;
      /**
       * Copies per ticket, canonical from the DB. Same reason as
       * `formatOverride`: `receipts.pos_ticket_copies` reaches this service
       * through the `vendix_auth_state` snapshot, which only rehydrates on
       * re-login, so a merchant who changes the copy count without logging out
       * would keep printing the old number. Clamped to at least 1 — whoever
       * asked to print explicitly wants paper.
       */
      copiesOverride?: number;
      onProgress?: (done: number, total: number) => void;
      signal?: AbortSignal;
    },
  ): Promise<TicketBatchPrintResult> {
    const signal = options?.signal;
    const throwIfCancelled = (): void => {
      if (signal?.aborted) throw new TicketBatchPrintCancelledError();
    };
    const reportProgress = (done: number, total: number): void => {
      if (!signal?.aborted) options?.onProgress?.(done, total);
    };

    const total = tickets.length;
    if (!total) {
      return {
        rendered: 0, pages: 0, groups: 0, groupFormats: [], failedOrderIds: [], failedWithoutIdCount: 0,
      };
    }
    throwIfCancelled();

    if (tickets.length === 1) {
      const candidateDocId =
        tickets[0].orderId ??
        (Number.isInteger(Number(tickets[0].id)) && Number(tickets[0].id) > 0
          ? Number(tickets[0].id)
          : null);
      if (candidateDocId) {
        // [print-fiscal-gate P4] — El batch unitario pasa por el gate como
        // cualquier impresión individual: `resolveAndPrint` decide formato +
        // documentId y eleva el error si el gateway falla (no hay red legacy).
        let result: PrintResult;
        try {
          result = await this.documentPrint.resolveAndPrint({
            documentType: 'pos_order',
            documentId: candidateDocId,
            quiet: true,
          });
        } catch (err) {
          if (!(err instanceof PrintUnansweredError)) throw err;
          const message = unansweredOrdersMessage([tickets[0].id]);
          throw signal?.aborted
            ? new TicketBatchPrintCancelledError(message)
            : new TicketBatchPrintError(message);
        }
        return {
          rendered: 1,
          ...(result.direct && { direct: 1 }),
          pages: result.pages,
          groups: 1,
          groupFormats: [],
          failedOrderIds: [],
          failedWithoutIdCount: 0,
        };
      }
    }

    // Batch >1 uses only the current gateway contract. Legacy receipt
    // overrides remain in the public options signature for old callers, but
    // do not override gateway paper or copy metadata.

    const results: Array<{
      orderId: number | null;
      html: string | null;
      copies: number;
      formatType?: PrintFormatType;
      widthMm?: number;
      isRoll?: boolean;
      head?: string;
      body?: string;
      error?: string;
    }> = [];

    const directJobs: PrintJob[] = [];
    /** Números de las órdenes por las que nadie contestó. */
    const unanswered: string[] = [];
    let unansweredInARow = 0;
    let notSent = 0;
    let direct = 0;
    let done = 0;
    for (const [index, ticket] of tickets.entries()) {
      if (signal?.aborted) break;
      const candidateDocId =
        ticket.orderId ??
        (Number.isInteger(Number(ticket.id)) && Number(ticket.id) > 0
          ? Number(ticket.id)
          : null);

      if (!candidateDocId) {
        results.push({
          orderId: null,
          html: null,
          copies: 1,
          error: 'sin orderId ni id numérico',
        });
        done++;
        reportProgress(done, total);
        continue;
      }

      try {
        const resolved = await firstValueFrom(
          this.gatewayClient.resolveDocument('pos_order', candidateDocId, 'html'),
        );
        if (signal?.aborted) break;
        const sent = await this.documentPrint.sendOneOfBatch(
          resolved.format_type,
          resolved.document_id,
          // Mismo rótulo que al imprimirla sola (`resolveAndPrint`).
          resolved.reason === 'fe_pending_emission' ? ['fe_pending'] : [],
        );
        unansweredInARow = 0;
        if (sent) {
          directJobs.push(...sent.jobs);
          direct++;
          done++;
          reportProgress(done, total);
          continue;
        }
        const rendered = await firstValueFrom(
          this.gatewayClient.renderDocument(
            resolved.format_type,
            resolved.document_id,
            resolved.engine,
            /* bodyOnly */ false,
          ),
        );
        if (!rendered?.html) {
          throw new Error(
            `Gateway devolvió respuesta sin HTML para ${resolved.format_type} doc ${resolved.document_id}`,
          );
        }
        const shell = this.readGatewayDocumentShell(rendered.html);
        if (!Number.isFinite(rendered.width_mm) || typeof rendered.is_roll !== 'boolean') {
          throw new Error(`Gateway devolvió geometría incompleta para doc ${resolved.document_id}`);
        }
        results.push({
          orderId: candidateDocId,
          html: rendered.html,
          copies: this.documentPrint.normalizeGatewayCopies(rendered.copies),
          formatType: resolved.format_type,
          widthMm: rendered.width_mm,
          isRoll: rendered.is_roll,
          head: shell.head,
          body: shell.body,
        });
      } catch (err) {
        if (err instanceof PrintUnansweredError) {
          unanswered.push(ticket.id);
          if (++unansweredInARow === MAX_UNANSWERED_IN_A_ROW) {
            // Nadie contesta: insistir con cada orden solo deja más dudosas.
            const left = tickets.slice(index + 1);
            notSent = left.length;
            results.push(
              ...left.map((t) => ({
                orderId: t.orderId ?? (Number(t.id) > 0 ? Number(t.id) : null),
                html: null,
                copies: 1,
                error: 'no se envió: Vendix Print dejó de responder',
              })),
            );
            reportProgress(total, total);
            break;
          }
        } else {
          results.push({
            orderId: candidateDocId,
            html: null,
            copies: 1,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      done++;
      reportProgress(done, total);

      // Yield al main thread para que la barra de progreso no se congele.
      if (done % BATCH_YIELD_EVERY === 0 && done < total) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    }

    if (directJobs.length) await this.documentPrint.announceDirect(directJobs);
    const unansweredMessage = unanswered.length ? unansweredOrdersMessage(unanswered) : undefined;
    // La persona ya salió de la pantalla: se le dice qué alcanzó a enviarse.
    const throwIfLeft = (): void => {
      if (!signal?.aborted) return;
      const notice = [
        direct > 0 &&
          `Saliste de la pantalla: ${direct} de ${total} órdenes ya se enviaron a la impresora.`,
        unansweredMessage,
      ].filter(Boolean);
      throw new TicketBatchPrintCancelledError(notice.join(' ') || undefined);
    };
    throwIfLeft();

    // Type guard explícito para conservar un HTML completo y metadatos válidos.
    type ResultWithHtml = (typeof results)[number] & {
      html: string;
      head: string;
      body: string;
    };
    const succeeded = results.filter(
      (r): r is ResultWithHtml => r.html !== null,
    );
    const failed = results.filter((r) => r.html === null);
    const failedOrderIds = failed
      .map((f) => f.orderId)
      .filter((id): id is number => id !== null);
    let failedWithoutIdCount = failed.length - failedOrderIds.length;
    const failureDetails = failed.map(
      (f) => `doc ${f.orderId ?? '?'}: ${f.error}`,
    );

    // Resumen legible de lo que no salió. Los ids concretos viajan en `failedOrderIds`.
    let groupFailures = 0;
    const failureSummary = (): string[] => {
      const parts: string[] = [];
      const unprepared = failed.length - notSent;
      if (unprepared > 0) {
        parts.push(
          unprepared === 1
            ? '1 orden no se pudo preparar para imprimir.'
            : `${unprepared} órdenes no se pudieron preparar para imprimir.`,
        );
      }
      if (notSent > 0) {
        parts.push(
          notSent === 1
            ? '1 orden no se envió porque Vendix Print dejó de responder.'
            : `${notSent} órdenes no se enviaron porque Vendix Print dejó de responder.`,
        );
      }
      if (groupFailures > 0) {
        parts.push(
          groupFailures === 1
            ? 'Una de las tandas no se pudo enviar a la impresora.'
            : `${groupFailures} tandas no se pudieron enviar a la impresora.`,
        );
      }
      return parts;
    };

    if (succeeded.length === 0 && direct === 0) {
      if (unansweredMessage) {
        throw new TicketBatchPrintError(
          [unansweredMessage, ...failureSummary()].join(' '),
          failureDetails.join('; '),
        );
      }
      // Ninguno resolvió: nada que imprimir. El mensaje es para el operador; el
      // detalle técnico (errores HTTP, HTML incompleto…) queda en `detail`.
      throw new TicketBatchPrintError(
        failed.length === 1
          ? 'La orden seleccionada no se pudo preparar para imprimir; no se envió nada a la impresora.'
          : `Ninguna de las ${failed.length} órdenes se pudo preparar para imprimir; no se envió nada a la impresora.`,
        failureDetails.join('; '),
      );
    }

    // Un documento admite un solo `<head>` (estilos, `@page`) y un solo papel,
    // así que se agrupa por esa clave en lugar de abortar el lote: una selección
    // que mezcla factura electrónica y tiquete POS sale en dos tandas. `Map`
    // conserva el orden de inserción ⇒ las tandas salen en el orden de la
    // primera orden de cada una, y dentro de cada tanda en el orden pedido.
    const groups = new Map<string, ResultWithHtml[]>();
    for (const result of succeeded) {
      const key = `${result.isRoll}|${result.widthMm}|${result.head}`;
      const group = groups.get(key);
      if (group) group.push(result);
      else groups.set(key, [result]);
    }

    const separator = '<div style="break-after: page; page-break-after: always;"></div>';
    let rendered = direct;
    let pages = directJobs.reduce((sum, job) => sum + job.copies, 0);
    const groupFormats: PrintFormatType[] = [];

    // Secuencial a propósito: cada tanda abre su propio diálogo, y dos
    // diálogos simultáneos se pisan en el navegador.
    for (const group of groups.values()) {
      throwIfLeft();
      let bodies = '';
      for (const result of group) {
        for (let copy = 0; copy < result.copies; copy++) {
          if (bodies) bodies += separator;
          bodies += result.body;
        }
      }
      const assembled = group[0].html.replace(
        /(<body\b[^>]*>)[\s\S]*?(<\/body\s*>)/i,
        (_match, opening: string, closing: string) => `${opening}${bodies}${closing}`,
      );

      try {
        await this.documentPrint.printGatewayHtml(assembled, 1);
      } catch (err) {
        // Una tanda caída no tumba las demás: sus órdenes pasan a fallidas y
        // se sigue con la siguiente.
        groupFailures++;
        for (const result of group) {
          if (result.orderId !== null) failedOrderIds.push(result.orderId);
          else failedWithoutIdCount++;
          failureDetails.push(
            `doc ${result.orderId ?? '?'}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        continue;
      }

      rendered += group.length;
      pages += group.reduce((sum, result) => sum + result.copies, 0);
      if (group[0].formatType) groupFormats.push(group[0].formatType);
    }
    // Se fue con el último cuadro abierto: nadie recibe el resultado, solo el aviso.
    if (direct > 0) throwIfLeft();

    if (failureDetails.length > 0) {
      console.warn(
        `printTicketsBatch: ${failed.length + (succeeded.length + direct - rendered)} tiquete(s) no se imprimieron — ${failureDetails.join('; ')}`,
      );
    }

    if (rendered === 0) {
      if (unansweredMessage) {
        throw new TicketBatchPrintError(
          [unansweredMessage, ...failureSummary()].join(' '),
          failureDetails.join('; '),
        );
      }
      throw new TicketBatchPrintError(
        groups.size === 1
          ? 'No se pudo enviar el documento a la impresora. Vuelve a intentarlo.'
          : `No se pudo enviar ninguna de las ${groups.size} tandas a la impresora. Vuelve a intentarlo.`,
        failureDetails.join('; '),
      );
    }

    const failureParts = failureSummary();
    return {
      rendered,
      pages,
      groups: groups.size - groupFailures,
      groupFormats,
      failedOrderIds,
      failedWithoutIdCount,
      ...(direct > 0 && { direct }),
      ...(unansweredMessage && { unansweredMessage }),
      ...(failureParts.length ? { failureMessage: failureParts.join(' ') } : {}),
    };
  }

  /** Extract the shell parts needed to assemble a compatible gateway batch. */
  private readGatewayDocumentShell(html: string): { head: string; body: string } {
    const head = html.match(/<head\b[^>]*>[\s\S]*?<\/head\s*>/i)?.[0];
    const body = html.match(/<body\b[^>]*>([\s\S]*?)<\/body\s*>/i)?.[1];
    if (!head || body === undefined) {
      throw new Error('El HTML del gateway no contiene un head y body completos.');
    }
    return { head, body };
  }

  private async printPreBillHtml(html: string, copies?: number): Promise<void> {
    await this.documentPrint.print({
      document: 'pos_ticket',
      body: html,
      title: 'Pre-cuenta',
      styles: TICKET_PRINT_STYLES,
      overrides: { copies },
      direct: { document: 'pre_bill', documentId: 'cart' },
    });
  }

  /**
   * The full print document around one or more ticket bodies.
   *
   * Kept as a thin seam over `DocumentPrintService.buildDocumentHtml` so the
   * settings preview reviews literally what the printer receives — `@page size`
   * and `@media print` rules included. The rule itself is no longer written
   * here: it comes from the shared engine, which resolves it from
   * `receipts.printing.pos_ticket`.
   */
  private wrapPrintDocument(
    bodyHtml: string,
    format: PrintFormat,
    opts?: { title?: string },
  ): string {
    return this.documentPrint.buildDocumentHtml(
      this.documentPrint.resolveConfig('pos_ticket', { format }),
      bodyHtml,
      { title: opts?.title ?? 'Ticket', styles: TICKET_PRINT_STYLES },
    );
  }

  /**
   * Makes the printed currency deterministic.
   *
   * `CurrencyFormatService.format()` falls back to an en-US `$` while
   * `currentCurrency()` is null (`currency.pipe.ts:275-305`), and the load is
   * only triggered by the `currency` pipe's constructor — which neither
   * `/admin/orders/bulk` nor `/admin/settings/general` instantiates. Without this
   * the symbol on the paper depended on which screen the operator had visited
   * before, and the settings preview could disagree with the batch.
   */
  private async ensureCurrencyLoaded(): Promise<void> {
    if (this.currencyService.currentCurrency()) return;

    try {
      await this.currencyService.loadCurrency();
    } catch {
      // A ticket with the fallback symbol still prints; a rejection here would
      // abort the whole batch instead.
    }

    // `loadCurrency()` returns null immediately when another load is already in
    // flight, so give that one a bounded window to land rather than racing it.
    for (
      let waited = 0;
      waited < CURRENCY_WAIT_TIMEOUT_MS &&
      !this.currencyService.currentCurrency() &&
      this.currencyService.loading();
      waited += CURRENCY_WAIT_STEP_MS
    ) {
      await new Promise<void>((resolve) =>
        setTimeout(resolve, CURRENCY_WAIT_STEP_MS),
      );
    }
  }

  private openCashDrawer(): void {}

  private smsTicket(ticketData: TicketData, phone: string): void {}

  private getDefaultPrintOptions(): PrintOptions {
    const printer = this.currentPrinterConfig();
    return {
      printer: printer.name,
      copies: printer.copies,
      openCashDrawer: true,
      printReceipt: true,
      smsReceipt: false,
    };
  }

  /**
   * The shared print service owns the current format and automatic-print gate;
   * legacy POS/receipt settings are not authoritative for this decision.
   */
  shouldAutoPrint(documentId: number): Promise<boolean> {
    return this.documentPrint.canAutoPrintDocument('pos_order', documentId);
  }

  /** Configured POS ticket copies per sale (`receipts.pos_ticket_copies`). */
  configuredCopies(): number {
    return this.currentPrinterConfig().copies;
  }

  /**
   * Whether `tiquetes × copias` is the EXACT number of sheets for the configured
   * format, or only a lower bound.
   *
   * `thermal_*` use `size: <w>mm auto`: the sheet grows with the content, so one
   * ticket is always one page no matter how many lines it has. `letter` and
   * `half_letter` have a FIXED height, so a long ticket fragments onto a second
   * sheet — measured on half letter, a 16-line order renders 209 mm tall against
   * a 140 mm page.
   *
   * The bulk-print notice needs this to avoid promising a page count it cannot
   * keep: undercounting paper is exactly the surprise the notice exists to
   * prevent.
   */
  pageCountIsExact(): boolean {
    // `isRoll` es exactamente ese hecho, resuelto por el servicio de impresión:
    // `thermal_*` usan `size: <w>mm auto`, los demás tienen alto fijo.
    return this.documentPrint.resolveConfig('pos_ticket').isRoll;
  }

  /**
   * Full HTML document of a SAMPLE ticket in the given format, for the settings
   * preview. Built from the same `generateTicketHTML` the printer uses and
   * wrapped by the same `wrapPrintDocument` as every printed job, so what the
   * merchant reviews is literally what the printer receives — `@page size` and
   * `@media print` rules included.
   *
   * `asInvoiceCopy` renders it as the informative copy of an electronic invoice,
   * which is what a store already emitting invoices will actually print (no tax
   * breakdown, footer pointing at the invoice).
   */
  async buildSampleTicketHTML(
    format: PrintFormat,
    options: { asInvoiceCopy?: boolean } = {},
  ): Promise<string> {
    const sample: TicketData = {
      id: 'MUESTRA-0001',
      date: new Date(),
      items: [
        {
          id: '1',
          name: 'Producto de ejemplo',
          sku: 'EJ-001',
          quantity: 2,
          unitPrice: 50000,
          totalPrice: 100000,
          discount: 5000,
          tax: 18050,
        },
        {
          id: '2',
          name: 'Servicio de ejemplo',
          sku: 'EJ-002',
          quantity: 1,
          unitPrice: 120000,
          totalPrice: 120000,
          tax: 22800,
        },
      ],
      subtotal: 220000,
      tax: 40850,
      discount: 5000,
      total: 255850,
      paymentMethod: 'Efectivo',
      cashReceived: 300000,
      change: 44150,
      customer: { name: 'Cliente de muestra' },
      cashier: 'Cajero de muestra',
      ...(options.asInvoiceCopy
        ? {
            electronicInvoice: {
              number: 'MUESTRA-0001',
              cufe: 'MUESTRA'.padEnd(96, '0'),
            },
          }
        : {}),
    };

    const ticket = await this.generateTicketHTML(sample, format);

    // Same wrapper the printer receives — including the `@media print` rules the
    // preview's own copy of this block used to omit.
    return this.wrapPrintDocument(ticket, format, {
      title: 'Tiquete de muestra',
    });
  }

  getPrinterConfig(): Observable<PrinterConfig[]> {
    const printers: PrinterConfig[] = [
      this.defaultPrinterConfig,
      {
        name: 'Standard A4 Printer',
        type: 'standard',
        paperWidth: 210,
        copies: 1,
        autoPrint: false,
        printHeader: true,
        printFooter: true,
        printBarcode: false,
      },
      {
        name: 'PDF Generator',
        type: 'pdf',
        paperWidth: 80,
        copies: 1,
        autoPrint: false,
        printHeader: true,
        printFooter: true,
        printBarcode: true,
      },
    ];

    return of(printers).pipe(delay(500));
  }

  updatePrinterConfig(config: PrinterConfig): Observable<PrinterConfig> {
    return of(config).pipe(
      delay(300),
      map(() => config),
    );
  }

  testPrinter(printerName: string): Observable<boolean> {
    return of(printerName).pipe(
      delay(2000),
      map(() => {
        return true;
      }),
    );
  }

  previewTicket(ticketData: TicketData): Observable<string> {
    return from(this.generateTicketHTML(ticketData)).pipe(delay(500));
  }

  saveTicketTemplate(template: string): Observable<boolean> {
    return of(template).pipe(
      delay(300),
      map(() => {
        return true;
      }),
    );
  }

  loadTicketTemplate(): Observable<string> {
    return of('').pipe(
      delay(300),
      map(() => {
        return this.getDefaultTicketTemplate();
      }),
    );
  }

  private getDefaultTicketTemplate(): string {
    return `
<div class="ticket">
  <header>
    <h2>{{store.name}}</h2>
    <p>{{store.address}}</p>
  </header>
  <main>
    <h3>Ticket #{{ticket.id}}</h3>
    <p>Fecha: {{ticket.date}}</p>
    <table>
      <tr ng-repeat="item in ticket.items">
        <td>{{item.name}}</td>
        <td>{{item.quantity}}</td>
        <td>{{item.unitPrice}}</td>
        <td>{{item.totalPrice}}</td>
      </tr>
    </table>
    <p>Total: {{ticket.total}}</p>
  </main>
  <footer>
    <p>¡Gracias por su compra!</p>
  </footer>
</div>
    `.trim();
  }
}
