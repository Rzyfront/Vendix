import type { RouteSheet } from '../../dispatch-routes/utils/route-sheet.util';
import type { KitchenSheetInfo, KitchenSheetItemInfo } from '../lib/kitchen-sheet';

export interface StandardPrintParty {
  name: string;
  legal_name?: string;
  tax_id?: string;
  /** QUI-1441 — Registro Nacional de Turismo; solo tienda y solo si lo registró. */
  rnt?: string;
  phone?: string;
  email?: string;
  address?: string;
  /**
   * CP-DTLP-20260827 (Phase B.4): dirección estructurada opcional. La usan los
   * formatos logísticos (dispatch_ticket, dispatch_note) que necesitan pintar
   * la dirección en líneas separadas. Cuando esté presente, el compositor la
   * prefiere sobre `address` (que es un string combinado). OPCIONAL para no
   * romper los nueve formatos pre-existentes que solo llevan `address`.
   */
  address_line1?: string;
  address_line2?: string;
  city?: string;
  state_province?: string;
  country?: string;
  /**
   * SOLO adquirente. El emisor NO lleva leyenda de régimen: la derogatoria del
   * art. 506 E.T. (Ley 1943/2018 art. 122, Ley 2010/2019 art. 160) dejó sin
   * base legal «Responsable de IVA» / «No responsable de IVA» en el papel, y el
   * num. 12 del art. 11 de la Res. 000165/2023 enumera otras cuatro calidades.
   * Para el emisor use `fiscal_qualities`.
   */
  tax_regime?: string;
  /**
   * Renglón de calidades fiscales del emisor (num. 12 art. 11 Res. DIAN
   * 000165/2023), derivado de `tax_responsibilities` por
   * `resolveFiscalQualitiesLine`. AUSENTE cuando no corresponde ninguna — el
   * compositor omite el renglón por completo, que es el comportamiento que la
   * norma pide («cuando corresponda»).
   */
  fiscal_qualities?: string;
  fiscal_responsibilities?: string[];
  logo_url?: string;
}

export interface StandardPrintItem {
  index: number;
  product_name: string;
  variant_sku?: string;
  variant_attributes?: string;
  quantity: number;
  /**
   * QUI-978 — cantidad con su unidad ("300 g", "0,5 lb"). Si viene, la columna
   * de cantidad la imprime en vez de `quantity`. OPCIONAL: los providers que
   * no la llenan siguen imprimiendo el número.
   */
  quantity_formatted?: string;
  unit_price: number;
  unit_price_formatted?: string;
  discount_amount?: number;
  discount_formatted?: string;
  tax_rate?: number;
  tax_amount?: number;
  /**
   * QUI-890 — nombre y tipo fiscal del tributo de la línea (ej. tax_name
   * "Impoconsumo 8%", tax_type "inc") para que el compositor pinte el nombre
   * real en vez de inventar "IVA". OPCIONALES: los formatos que no los
   * declaran siguen con el default histórico.
   */
  tax_name?: string;
  tax_type?: string;
  total_price: number;
  total_price_formatted?: string;
  notes?: string;
  /**
   * QUI-1152 — cita vigente de un servicio agendado («Reserva 12/12/2026 09:00 ·
   * Ana Gómez»). Va en su propia sublínea, sin el rótulo «Nota:», y respeta
   * `show_notes` igual que la nota. Solo el recibo POS la llena.
   */
  booking_summary?: string;
  modifiers?: string[];
  /**
   * QUI-994 — adiciones de la línea del recibo de venta. La nota de cada
   * adición respeta `show_notes` del formato, igual que la nota de la línea.
   */
  addons?: { name: string; note?: string }[];
  /**
   * Rótulo de empaque por plato de la comanda de cocina ("ENVÍO" /
   * "PARA LLEVAR"). Solo `kitchen_ticket` lo llena; vacío = consumo en mesa.
   */
  packaging_label?: string;
  /** QUI-1443 — solo la comanda: marca, cancelación parcial y renglones del plato. */
  kitchen?: KitchenSheetItemInfo;
  /**
   * CP-DTLP-20260827 (Phase B.4): cantidad despachada del ítem (logística).
   * Solo `dispatch_ticket` la usa hoy; los formatos comerciales siguen con
   * `quantity` como cant. pedida. OPCIONAL para no romper los otros nueve
   * formatos que no la declaran.
   */
  dispatched_qty?: number;
  /** Cantidad despachada con su unidad («750 g»); si viene, la columna la imprime. */
  dispatched_qty_formatted?: string;
  /** Línea vendida por caja: «2 cajas ×6 (12 unidades)». Vacío = no es caja. */
  package_label?: string;
}

export interface StandardPrintTaxRow {
  name: string;
  rate: number;
  base_amount: number;
  tax_amount: number;
  base_formatted?: string;
  tax_formatted?: string;
  /** QUI-890 — tipo fiscal (`iva`/`inc`/…) para el título de la fila de totales. */
  tax_type?: string;
}

export interface StandardPrintDataModel {
  store: StandardPrintParty;
  organization?: StandardPrintParty;
  customer?: StandardPrintParty;
  supplier?: StandardPrintParty;
  document: {
    id: number | string;
    number: string;
    prefix?: string;
    date: string;
    time?: string;
    date_formatted: string;
    state: string;
    state_label: string;
    channel?: string;
    channel_label?: string;
    notes?: string;
    internal_notes?: string;
    cashier_name?: string;
    /** QUI-1284 — quién vendió; el cajero (`cashier_name`) es quien cobró. */
    seller_name?: string;
    pos_terminal?: string;
    /**
     * Descargo no fiscal del tiquete POS (`pos_sale_ticket`): publicado solo
     * por ese provider; el compositor lo pinta fijo en el footer cuando viene
     * presente y el validador lo exige en ese formato.
     */
    non_fiscal_disclaimer?: string;
    /**
     * QUI-1015 — política de cancelación del anticipo de un pedido programado.
     * Solo la publica `pos_sale_ticket` cuando la orden tiene agendamiento y la
     * tienda activó `show_on_ticket`; el footer la pinta solo si viene presente.
     */
    cancellation_policy_text?: string;
    /** QUI-1492 — avance de la tarjeta de fidelidad con esta venta. Solo `pos_sale_ticket` y solo si tiene. */
    loyalty_text?: string;
    payment_method?: string;
    /**
     * Suma de los cobros que nombra `payment_method`: lo que de verdad se pagó.
     * No es el efectivo entregado (`amount_received`) ni el total de la venta.
     */
    amount_paid?: number;
    amount_paid_formatted?: string;
    amount_received?: number;
    amount_received_formatted?: string;
    change_due?: number;
    change_due_formatted?: string;
    /** Con varios cobros en efectivo: de cuál son `amount_received` y `change_due`. */
    cash_tender_note?: string;
    valid_until?: string;
    valid_until_formatted?: string;
    /**
     * Letra pequeña de la oferta (`quotations.terms_and_conditions`): forma de
     * pago, tiempo de entrega, condiciones de garantía.
     *
     * OPCIONAL a propósito: sólo el proveedor de la cotización la llena, y
     * `print-layout-composer` la pinta únicamente en la sección
     * `custom_notes` cuando llega. Los otros diez documentos del dominio no la
     * declaran y su papel no cambia. Es distinta de `notes` (mensaje al
     * cliente para ESTA cotización) y de `internal_notes`, que nunca se
     * imprime porque el papel va al cliente.
     */
    terms_and_conditions?: string;
    reference_document_number?: string;
    shipping_carrier?: string;
    shipping_tracking_number?: string;
    /** QUI-1536 — «Orden POS: #…» en la factura que nace de una orden. */
    order_reference?: string;
    /** QUI-1526 — envío del pedido (tiquete POS y facturas); ausentes sin envío. */
    shipping_name?: string;
    shipping_address?: string;
    shipping_address_line1?: string;
    shipping_address_line2?: string;
    shipping_city?: string;
    shipping_phone?: string;
    origin_location?: string;
    destination_location?: string;
    table_number?: string;
    waiter_name?: string;
    guests_count?: number;
    /**
     * QUI-737 (B.4) — alias de venta rápida ("Mesa 5"). Se imprime en la
     * cabecera del ticket junto al número de orden; NO pertenece al bloque
     * "Datos del Cliente" (`customer`), porque no es un cliente formal.
     */
    customer_alias?: string;
    /**
     * Campos opcionales exclusivos de la comanda de cocina (`kitchen_ticket`).
     * `is_kitchen_ticket` es la marca con la que el compositor activa su
     * render específico sin alterar los otros formatos.
     */
    is_kitchen_ticket?: boolean;
    /**
     * Nota informal de la mesa (`table_sessions.informal_notes`, QUI-898).
     * Solo la comanda de cocina la imprime, en el mismo bloque de notas que
     * `notes`; nunca va a documentos del cliente.
     */
    table_note?: string;
    order_number?: string;
    daily_number?: number;
    customer_name?: string;
    service_type_label?: string;
  };
  fiscal?: {
    cufe?: string;
    cude?: string;
    qr_code_content?: string;
    qr_code_png_base64?: string;
    resolution_number?: string;
    resolution_prefix?: string;
    resolution_range_from?: number;
    resolution_range_to?: number;
    resolution_date?: string;
    resolution_valid_from?: string;
    resolution_valid_to?: string;
    technical_key?: string;
    environment?: 'production' | 'test';
  };
  /**
   * C.1 (CP-pos-exclusive-tax-double-charge, ADR-12) — qué magnitud llevan
   * `items[].unit_price` y `items[].total_price`.
   *
   * Lo fija el PROVIDER del documento, nunca una columna de plantilla: el
   * `key` de columna es dato de tienda y `print-gateway.service.ts` fusiona
   * columnas por `id`, así que una tienda que guardó `col_price`
   * conservaría su `key` para siempre y el gateway pintaría la magnitud
   * contraria.
   *
   * OPCIONAL durante la transición; default `'taxable_base'` (la convención
   * que el backend ya emite hoy en todas partes salvo la sombra `final_*`).
   * Obligatorio para todo provider nuevo.
   */
  money_basis?: 'gross' | 'taxable_base';
  /**
   * C.1 (CP-pos-exclusive-tax-double-charge, ADR-12) — espejo backend de
   * `selectPrintsVatBreakdown` (frontend). Lo resuelve el backend con
   * `resolvePrintsVatBreakdownForPrint` (fail-closed) y viaja en el payload,
   * lo que además habilita las superficies `@OptionalAuth` (cuenta QR-mesa,
   * pedido de invitado) donde no hay usuario autenticado del que leerlo.
   *
   * OPCIONAL durante la transición; default `false` (un papel no se
   * retracta). Obligatorio para todo provider nuevo.
   */
  prints_vat_breakdown?: boolean;
  items: StandardPrintItem[];
  taxes: StandardPrintTaxRow[];
  totals: {
    subtotal: number;
    subtotal_formatted: string;
    discount_total: number;
    discount_total_formatted: string;
    shipping_total: number;
    shipping_total_formatted: string;
    tax_total: number;
    tax_total_formatted: string;
    /**
     * Retención en la fuente del documento (`invoices.withholding_amount`).
     *
     * E.11 casilla 1 — antes de este campo el mapeador fiscal lo ignoraba y la
     * retención desaparecería del papel: el PDF legal sí la imprime
     * (`invoice-pdf.builder.ts` «Retencion:» cuando > 0), así que un HTML sin
     * ella discrepaba del XML firmado sobre el mismo consecutivo.
     *
     * INFORMATIVA, igual que en el PDF: las retenciones NO restan del total
     * (`invoice-calculator.service.ts`: «Retenciones ... NUNCA restan del
     * total»). El compositor la pinta como fila propia sólo cuando > 0, con
     * signo negativo de presentación como hace el builder.
     *
     * OPCIONAL a propósito: los otros nueve documentos del dominio no la
     * declaran y el compositor no cambia su papel.
     */
    withholding_total?: number;
    withholding_total_formatted?: string;
    grand_total: number;
    grand_total_formatted: string;
    /**
     * Total en letras — la representación gráfica de un documento fiscal lo
     * imprime al lado del total en cifras.
     *
     * OPCIONAL A PROPÓSITO. Sólo el proveedor de la factura fiscal lo llena; los
     * otros nueve documentos del dominio (tiquete POS, remisión, cotización,
     * ticket de cocina…) no lo exigen, y `print-layout-composer` sólo pinta la
     * fila cuando el campo llega. Así añadir el requisito fiscal no cambia el
     * papel de nueve documentos que este plan no toca.
     *
     * Lo produce `amountToSpanishWords` (`@common/utils/amount-in-words.util`),
     * la única implementación de número a letras del repositorio, alimentada por
     * el MISMO `grand_total` que la fila en cifras.
     */
    grand_total_in_words?: string;
    tip_amount?: number;
    tip_amount_formatted?: string;
    /**
     * Cuando el TOTAL impreso es el fiscal (factura), la propina NO está dentro
     * de él (no es ingreso ni base gravable): el compositor la pinta DESPUÉS de
     * la fila TOTAL, junto con `total_paid`. Sin este flag la propina va antes
     * del TOTAL (el `grand_total` de la orden ya la incluye).
     */
    tip_outside_total?: boolean;
    /** Total fiscal + propina (lo que el cliente pagó). Sólo con `tip_outside_total`. */
    total_paid?: number;
    total_paid_formatted?: string;
    /**
     * Propina SUGERIDA (informativa, no cobrada). Sólo se llena cuando la orden
     * no tiene propina real y la tienda configuró `pos.tips.suggested_*`. No
     * altera `grand_total`: el compositor la pinta tras el TOTAL.
     */
    suggested_tip_amount?: number;
    suggested_tip_amount_formatted?: string;
    /** Ej. "Propina sugerida (10%)", o "Propina sugerida" si es monto fijo. */
    suggested_tip_label?: string;
    total_with_suggested_tip?: number;
    total_with_suggested_tip_formatted?: string;
  };
  custom_variables?: Record<string, any>;
  /** QUI-1443 — solo la comanda: lo que su diseño dice además del modelo común. */
  kitchen?: KitchenSheetInfo;
  /** QUI-1455 — solo la guía de ruta: paradas, cobros y artículos, los mismos de su PDF. */
  route_sheet?: RouteSheet;
}

/**
 * Plan despacho-rapido-domiciliario (paso 3) — variables propias del tiquete
 * de despacho (`dispatch_ticket`). `courier_name` es el domiciliario de la
 * ÚLTIMA remisión no anulada de la orden; ausente cuando la remisión no
 * registró domiciliario (todo el histórico + flujo normal sin el campo).
 * El consumidor pinta "Domiciliario: <nombre>" solo cuando llega valor.
 */
export interface DispatchTicketCustomVariables {
  ordered_qty_by_sku?: Record<string, number>;
  courier_name?: string;
  /** QUI-1022 — conductor de la ruta activa (interno o externo). */
  driver_name?: string;
  /** QUI-1022 — número de la ruta activa. */
  route_number?: string;
  /** QUI-1022 — placa del vehículo de la ruta activa. */
  vehicle_plate?: string;
}
