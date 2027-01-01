import { Injectable } from '@nestjs/common';
import {
  PrintFormatDefinition,
  PrintCompanyField,
  PrintSectionDefinition,
} from '../interfaces/print-format.interface';
import { StandardPrintDataModel } from '../interfaces/standard-print-data.model';
import { PrintTemplateCompilerService } from './print-template-compiler.service';
import { PrintGeometry, ROLL_TEXT_MARGIN_MM, resolvePrintGeometry } from '../lib/print-geometry';
import { shippingAddressAlreadyPrinted, shippingKeysInSections } from '../lib/order-shipping-address';
import { KitchenSheet, kitchenSheetVariables } from '../lib/kitchen-sheet';
import { usesKitchenSheet } from '../lib/kitchen-sheet-definition';
import { ROUTE_SHEET_TITLE, routeArticlesBlock, routeSheetBlock } from '../lib/route-sheet-html';
import { RollTableColumn, fitRollTableColumns } from '../lib/roll-table-columns';
import {
  PRINT_LOGO_DEFAULT_SIZE_MM,
  resolveExactLogoWidthMm,
  resolveLogoMaxHeightMm,
} from '../lib/print-logo-size';
import {
  PrintImageBlock,
  PrintImageRenderContext,
  PrintWatermarkPosition,
  imageSectionsOf,
  isWatermarkImage,
  resolvePrintImageOpacity,
  resolvePrintImageWidthMm,
} from '../lib/print-image';
import {
  PRINT_FISCAL_IMAGE_MAX_HEIGHT_MM,
  PRINT_FISCAL_WATERMARK_MAX_OPACITY,
  fiscalMisplacedImageSections,
} from '../lib/print-fiscal-images';
import {
  inBothGroupsNote,
  REVERSALS_FAILED_NOTE,
  unassignedNote,
  uncertainNote,
} from '../../cash-registers/sessions/blind-close-email.template';
import { cashMethodLabel } from '../../cash-registers/sessions/sales-by-method.util';
import { stripBookingMarker } from '@common/utils/booking-note-marker.util';
import {
  DEFAULT_STORE_TIMEZONE,
  formatStoreDate,
  formatStoreTime,
} from '../../../../common/utils/store-timezone.util';

/**
 * CP-REFUND-FLOW-REDESIGN paso 9b — espejo estructural de
 * `custom_variables.refunds`, que los providers `pos-sale-ticket` y
 * `sales-order-invoice` publican en la reimpresión (paso 9). El compositor la
 * lee con un cast local porque `StandardPrintDataModel.custom_variables` es
 * `Record<string, any>` y el contrato vive en los providers, no en el modelo.
 */
interface ComposerRefundNote {
  credit_note_id: number;
  invoice_number: string | null;
  status: string;
  covered_qty: number;
  covered_amount: number;
}

interface ComposerRefundLine {
  order_item_id: number;
  product_name: string | null;
  refunded_qty: number;
  refunded_amount: number;
  refunded_amount_formatted?: string;
  nc_covered_qty: number;
  nc_covered_amount: number;
  notes: ComposerRefundNote[];
}

interface ComposerRefundsSection {
  lines: ComposerRefundLine[];
  totals: {
    refunded_amount: number;
    refunded_amount_formatted?: string;
    /** Parte de líneas canceladas antes de entregar: ya no está en el total. */
    refunded_on_cancelled_amount?: number;
    /** El total ya bajó por dinero devuelto como descuento (solo el tiquete de venta). */
    discounted_from_total?: boolean;
    nc_covered_amount: number;
    nc_covered_amount_formatted?: string;
    /** QUI-1300 — desglose acumulado (opcional: ausente en fixtures de paridad). */
    subtotal_refund?: number;
    subtotal_refund_formatted?: string;
    tax_refund?: number;
    tax_refund_formatted?: string;
    shipping_refund?: number;
    shipping_refund_formatted?: string;
    tip_refund?: number;
    tip_refund_formatted?: string;
    order_tip_amount?: number;
    order_tip_amount_formatted?: string;
    /** QUI-1398 — intereses de la venta a crédito devueltos, fuera de `refunded_amount`. */
    interest_refund?: number;
    interest_refund_formatted?: string;
  };
  refunds: Array<{
    id: number;
    state: string;
    state_label?: string;
    amount: number;
    amount_formatted?: string;
    refund_method: string | null;
    refund_method_label?: string;
    tip_refund?: number;
    tip_refund_formatted?: string;
    date_formatted?: string;
    processed_by?: string;
    reason: string | null;
  }>;
}

/**
 * QUI-979 — espejo estructural de `custom_variables.credit`, que el provider
 * `pos-sale-ticket` publica en la reimpresión. El compositor la lee con un
 * cast local porque `StandardPrintDataModel.custom_variables` es
 * `Record<string, any>` y el contrato vive en el provider, no en el modelo
 * (mismo criterio que `refunds`).
 */
interface ComposerCreditPayment {
  date: string | null;
  date_formatted: string;
  amount: number;
  amount_formatted?: string;
  method: string;
  is_initial: boolean;
}

interface ComposerCreditPending {
  number: number;
  state: string;
  due_date: string | null;
  due_date_formatted: string;
  amount: number;
  amount_formatted?: string;
  balance: number;
  balance_formatted?: string;
}

interface ComposerCreditSection {
  is_installments: boolean;
  total: number;
  total_formatted?: string;
  paid_total: number;
  paid_total_formatted?: string;
  balance: number;
  balance_formatted?: string;
  installments_total: number;
  installments_paid: number;
  last_payment: {
    amount: number;
    amount_formatted?: string;
    date: string | null;
    date_formatted: string;
  } | null;
  payments: ComposerCreditPayment[];
  pending_installments: ComposerCreditPending[];
}

/**
 * Characters a CSS font stack needs (`-apple-system, 'Segoe UI', Roboto,
 * sans-serif`). `styles.font_family` goes inside the document `<style>`, so
 * anything else (`;`, `{`, `<`) would let a definition write its own CSS or
 * close the tag: such a value is printed as quoted CSS
 * strings instead, never as raw CSS.
 * Same pattern as `definition-v2.schema.json`.
 */
export const FONT_FAMILY_PATTERN = /^[A-Za-z0-9 ,'"._-]*$/;

export function safeFontFamily(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  if (FONT_FAMILY_PATTERN.test(value)) return value;
  // A value saved before the pattern (an accent, a parenthesis) keeps
  // printing with its font: a family that follows the pattern stays as it is
  // (so `sans-serif` is still the generic family) and any other becomes a CSS
  // string, where `;`, `{` and `}` are plain text. Escaping `\`, `"` and `<`
  // and dropping line breaks keeps the string closed and the `<style>` intact.
  const families = value
    .split(',')
    .map((family) => family.trim())
    .filter(Boolean)
    .map((family) => {
      if (FONT_FAMILY_PATTERN.test(family)) return family;
      const name = family.replace(/^(['"])(.*)\1$/, '$2').trim();
      return `"${name.replace(/[\r\n\f]/g, ' ').replace(/[\\"]/g, '\\$&').replace(/</g, '\\3c ')}"`;
    });
  return families.length ? families.join(', ') : null;
}

@Injectable()
export class PrintLayoutComposerService {
  constructor(private readonly compiler: PrintTemplateCompilerService) {}

  /**
   * Con varios cobros en efectivo, el texto propio de la tienda imprime recibido
   * y vuelto con la aclaración de cuál son. Con uno solo, los datos no cambian.
   */
  private withCashTenderNote(data: StandardPrintDataModel): StandardPrintDataModel {
    const doc = data?.document;
    if (!doc?.cash_tender_note) return data;
    const noted = (value?: string) => (value ? `${value} (${doc.cash_tender_note})` : value);
    return {
      ...data,
      document: {
        ...doc,
        amount_received_formatted: noted(doc.amount_received_formatted),
        change_due_formatted: noted(doc.change_due_formatted),
      },
    };
  }

  /**
   * QUI-1506 — con «Valor de los productos» encendido, pone el valor de cada
   * plato de la comanda. Apagado, o en otro formato, los datos no cambian. Un
   * texto propio de la tienda (`template`) que no usa `total_price` lo lleva
   * junto al nombre: así conserva su diseño y también lo muestra.
   */
  private withKitchenValues(
    definition: PrintFormatDefinition,
    data: StandardPrintDataModel,
    template?: string,
  ): StandardPrintDataModel {
    if (definition.show_item_values !== true || !data?.items?.some((item) => item.kitchen?.value !== undefined)) {
      return data;
    }
    const besideName = template !== undefined && !template.includes('total_price');
    return {
      ...data,
      items: data.items.map((item) => {
        const value = item.kitchen?.value;
        if (value === undefined) return item;
        const formatted = `$${value.toLocaleString('es-CO')}`;
        return {
          ...item,
          total_price: value,
          total_price_formatted: formatted,
          ...(besideName && { product_name: `${item.product_name} · ${formatted}` }),
        };
      }),
    };
  }

  /**
   * Genera el HTML completo con CSS para imprimir o mostrar en preview
   */
  compose(
    definition: PrintFormatDefinition,
    source: StandardPrintDataModel,
    mode: 'dummy' | 'tokenized' = 'dummy',
    tz?: string,
    images?: PrintImageRenderContext,
  ): string {
    // Si la definición incluye una plantilla custom completa, se compila directamente
    if (definition.custom_template && definition.custom_template.trim().length > 0) {
      const compiledCustom = this.compiler.compile(
        definition.custom_template,
        this.withCashTenderNote(this.withKitchenValues(definition, source, definition.custom_template)),
        mode,
        tz,
      );
      return this.wrapInHtmlDocument(definition, compiledCustom.compiled);
    }

    const data = this.withKitchenValues(definition, source);
    // De lo contrario, se compone estructuralmente por secciones
    const sortedSections = [...(definition.sections || [])]
      .filter((s) => s.enabled)
      .sort((a, b) => (a.order || 0) - (b.order || 0));

    const rendered: Array<{ section: any; html: string }> = [];
    // QUI-1443 — la comanda con el diseño nuevo dibuja sus cuatro bloques; los
    // que la tienda agregue (texto, imagen) siguen saliendo como siempre.
    const sheet = usesKitchenSheet(definition)
      ? new KitchenSheet(
          mode === 'tokenized' ? kitchenSheetVariables() : data,
          this.resolveDocumentGeometry(definition.paper).content_width_mm,
          definition.styles?.font_size_base_pt,
          (value) => this.compiler.escapeHtml(value),
          definition.show_item_values === true,
        )
      : null;
    // QUI-1200 (S5, D10) — en un formato fiscal una imagen en línea entre las
    // secciones obligatorias desplazaría el CUFE o el QR: una definición vieja
    // o fusionada que la traiga se imprime sin esa imagen (nunca se mueve el
    // bloque fiscal). El guardado ya la rechaza.
    const misplacedImages: ReadonlySet<unknown> = images?.fiscal
      ? new Set(fiscalMisplacedImageSections(definition))
      : new Set();

    for (const section of sortedSections) {
      if (misplacedImages.has(section)) {
        // r2 H2 — the editor's preview says why the image is not drawn (the
        // box is hidden on paper), so it never looks like it was deleted.
        if (images?.preview) rendered.push({ section, html: this.renderMisplacedImagePlaceholder(section) });
        continue;
      }
      const sectionHtml =
        (sheet && this.renderKitchenSheetSection(sheet, section, data, mode)) ??
        this.renderSection(
          section,
          definition,
          section.custom_content ? this.withKitchenValues(definition, source, section.custom_content) : data,
          mode,
          tz,
          images,
        );
      if (sectionHtml) {
        rendered.push({ section, html: this.applySectionStyle(section, sectionHtml) });
      }
    }

    // Hotfix G — "todas las notas llegan a cocina": si la plantilla de la
    // comanda no tiene (o tiene apagada) la sección de notas, la nota de la
    // orden y la de la mesa se agregan al final igual. Sin nota no se pinta
    // nada.
    if (
      mode !== 'tokenized' &&
      data.document?.is_kitchen_ticket === true &&
      !rendered.some((r) => r.section?.type === 'custom_notes')
    ) {
      const fallbackSection = { id: 'sec_kitchen_notes', type: 'custom_notes' };
      const notesHtml = sheet
        ? sheet.notes(fallbackSection.id)
        : this.renderNotesSection(fallbackSection, data, mode);
      if (notesHtml) {
        // En la comanda nueva la nota va antes de los platos.
        const itemsIdx = sheet ? rendered.findIndex((r) => r.section?.type === 'kitchen_items') : -1;
        rendered.splice(itemsIdx >= 0 ? itemsIdx : rendered.length, 0, { section: fallbackSection, html: notesHtml });
      }
    }
    // AGREGADO, REENVÍO y CANCELADO salen aunque la tienda oculte la barra.
    const kitchenMark = sheet?.mark();
    if (kitchenMark) {
      const barIdx = rendered.findIndex((r) => r.section?.type === 'header');
      rendered.splice(barIdx + 1, 0, { section: { type: 'kitchen_mark' }, html: kitchenMark });
    }

    // QUI-1536 — código de la orden de origen, ADITIVO y antes de los productos:
    // solo lo publican las facturas que nacen de una orden.
    const orderReferenceHtml =
      mode === 'tokenized' ? '' : this.renderOrderReference(data, rendered);
    if (orderReferenceHtml) {
      this.insertBeforeItems(rendered, 'order_reference_section', orderReferenceHtml);
    }

    // QUI-1526 — datos de envío ADITIVOS, antes de los productos. La presencia
    // de `document.shipping_address_line1` es la compuerta: solo la publican el
    // tiquete POS y las facturas; sin envío la salida queda byte-idéntica.
    const shippingHtml =
      mode === 'tokenized' ? '' : this.renderOrderShippingSection(data, rendered);
    if (shippingHtml) {
      this.insertBeforeItems(rendered, 'order_shipping_section', shippingHtml);
    }

    // CP-REFUND-FLOW-REDESIGN paso 9b — sección Reembolsos ADITIVA en la
    // reimpresión. Solo `pos-sale-ticket` y `sales-order-invoice` publican
    // `custom_variables.refunds` (paso 9), así que la presencia del dato ES el
    // gate de formato — ningún otro documento cambia, y sin refunds la
    // salida queda byte-idéntica (sección ausente, cero CSS nuevo). Se
    // inserta justo después de los totales; sin sección de totales, antes
    // del pie; sin pie, al final. La ruta `custom_template` no la recibe:
    // esa plantilla es diseño total de la tienda.
    const refundsHtml = this.renderRefundsSection(data, definition);
    if (refundsHtml) {
      const refundsEntry = {
        section: { type: 'refunds_section' },
        html: refundsHtml,
      };
      const totalsIdx = rendered.findIndex(
        (r) => r.section?.type === 'totals_summary',
      );
      if (totalsIdx >= 0) {
        rendered.splice(totalsIdx + 1, 0, refundsEntry);
      } else {
        const footerIdx = rendered.findIndex(
          (r) => r.section?.type === 'footer',
        );
        if (footerIdx >= 0) {
          rendered.splice(footerIdx, 0, refundsEntry);
        } else {
          rendered.push(refundsEntry);
        }
      }
    }

    // QUI-979 — sección Crédito ADITIVA en la reimpresión. Solo
    // `pos-sale-ticket` publica `custom_variables.credit`, así que la
    // presencia del dato ES el gate de formato — ningún otro documento
    // cambia, y sin crédito la salida queda byte-idéntica (sección ausente,
    // cero CSS nuevo). Se inserta después de Reembolsos cuando existe (el
    // saldo por pagar es el bloque accionable y va último), si no justo
    // después de los totales; sin totales, antes del pie; sin pie, al final.
    // La ruta `custom_template` no la recibe: esa plantilla es diseño total
    // de la tienda.
    const creditHtml = this.renderCreditSection(data, definition);
    if (creditHtml) {
      const creditEntry = {
        section: { type: 'credit_section' },
        html: creditHtml,
      };
      const refundsIdx = rendered.findIndex(
        (r) => r.section?.type === 'refunds_section',
      );
      if (refundsIdx >= 0) {
        rendered.splice(refundsIdx + 1, 0, creditEntry);
      } else {
        const totalsIdx = rendered.findIndex(
          (r) => r.section?.type === 'totals_summary',
        );
        if (totalsIdx >= 0) {
          rendered.splice(totalsIdx + 1, 0, creditEntry);
        } else {
          const footerIdx = rendered.findIndex(
            (r) => r.section?.type === 'footer',
          );
          if (footerIdx >= 0) {
            rendered.splice(footerIdx, 0, creditEntry);
          } else {
            rendered.push(creditEntry);
          }
        }
      }
    }

    // S7 (abono general): ABONO/SALDO de la venta de contado abonada, justo
    // debajo del TOTAL. La presencia de `custom_variables.partial_payment` ES
    // el gate: sin ella la salida queda byte-idéntica. Antes del pie si no hay
    // bloque de totales; la ruta `custom_template` no la recibe.
    const partialHtml = this.renderPartialPaymentSection(data);
    if (partialHtml) {
      const partialEntry = {
        section: { type: 'partial_payment_section' },
        html: partialHtml,
      };
      const partialTotalsIdx = rendered.findIndex(
        (r) => r.section?.type === 'totals_summary',
      );
      if (partialTotalsIdx >= 0) {
        rendered.splice(partialTotalsIdx + 1, 0, partialEntry);
      } else {
        const partialFooterIdx = rendered.findIndex(
          (r) => r.section?.type === 'footer',
        );
        if (partialFooterIdx >= 0) {
          rendered.splice(partialFooterIdx, 0, partialEntry);
        } else {
          rendered.push(partialEntry);
        }
      }
    }

    const renderedSections: string[] = rendered.map((r) => r.html);
    if (mode !== 'tokenized' && data.route_sheet) {
      renderedSections.push(
        routeArticlesBlock(data.route_sheet, (value) => this.compiler.escapeHtml(value)),
      );
    }
    // QUI-1200 (S3, D5, D6) — la contramarca va detrás de todo, como primera
    // hija del contenedor; sin ella el marcado es el de siempre (D13).
    const watermarkLayer = this.renderWatermarkLayer(definition, data, images);

    const bodyContent = `
      <div class="print-container ${definition.paper.is_roll ? 'is-roll' : 'is-sheet'}">
        ${watermarkLayer ? `${watermarkLayer}\n        ` : ''}${renderedSections.join('\n')}
      </div>
    `;

    return this.wrapInHtmlDocument(definition, bodyContent, images?.fiscal === true, sheet?.css());
  }

  /**
   * QUI-1443 · Los cuatro bloques de la comanda nueva. `null` = no es uno de
   * ellos (o la tienda le puso contenido propio) y se dibuja como siempre. Los
   * campos que la tienda agregó a la mesa o a las notas salen debajo; el editor
   * no ofrece columnas ni datos del encabezado, que este diseño no lleva.
   */
  private renderKitchenSheetSection(
    sheet: KitchenSheet,
    section: PrintSectionDefinition,
    data: StandardPrintDataModel,
    mode: 'dummy' | 'tokenized',
  ): string | null {
    if (section.custom_content) return null;
    const id = section.id || section.type;
    const ownNotes = new Set(['document.notes', 'document.table_note']);
    const fields = (section.fields ?? []).filter((field) => !ownNotes.has(field.key));
    const extra = fields.length ? this.renderGenericFieldsSection({ ...section, fields }, data, mode) : '';
    switch (section.type) {
      case 'header':
        return sheet.bar(id);
      case 'table_info':
        return sheet.place(id) + extra;
      case 'custom_notes':
        return sheet.notes(id) + extra;
      case 'kitchen_items':
        return sheet.items(id);
      default:
        return null;
    }
  }

  /**
   * QUI-1199: tamano y peso de la letra propios de un bloque
   * (`section.style`). Sin `style` valido devuelve el HTML tal cual (salida
   * byte-identica a la de siempre); con el, envuelve el bloque en un `div`
   * cuyo estilo se hereda hacia todo su contenido (ver `sectionStyleCss`).
   */
  private applySectionStyle(section: Pick<PrintSectionDefinition, 'style'>, html: string): string {
    const style = this.resolveSectionStyle(section);
    if (!style) return html;
    const classes = [
      style.fontSize !== undefined ? 'vx-sec-size' : '',
      style.fontWeight !== undefined ? 'vx-sec-weight' : '',
    ]
      .filter(Boolean)
      .join(' ');
    const inline = [
      style.fontSize !== undefined ? `font-size: ${style.fontSize}pt` : '',
      style.fontWeight !== undefined ? `font-weight: ${style.fontWeight}` : '',
    ]
      .filter(Boolean)
      .join('; ');
    return `<div class="${classes}" style="${inline}">${html}</div>`;
  }

  /** Only a finite size in range and a known weight count; anything else is ignored. */
  private resolveSectionStyle(
    section: Pick<PrintSectionDefinition, 'style'>,
  ): { fontSize?: number; fontWeight?: 'normal' | 'bold' } | null {
    const raw = section?.style;
    if (!raw || typeof raw !== 'object') return null;
    const size = raw.font_size_pt;
    const fontSize =
      typeof size === 'number' && Number.isFinite(size) && size >= 6 && size <= 24
        ? Math.round(size * 10) / 10
        : undefined;
    const fontWeight =
      raw.font_weight === 'normal' || raw.font_weight === 'bold' ? raw.font_weight : undefined;
    if (fontSize === undefined && fontWeight === undefined) return null;
    return { fontSize, fontWeight };
  }

  /**
   * CSS of the styled blocks: the block's size / weight wins over the explicit
   * sizes of its inner pieces (only when a block asked for it).
   */
  private sectionStyleCss(definition: PrintFormatDefinition): string {
    if (definition.custom_template && definition.custom_template.trim().length > 0) return '';
    const styles = (definition.sections || [])
      .filter((s) => s.enabled)
      .map((s) => this.resolveSectionStyle(s))
      .filter((s): s is NonNullable<typeof s> => s !== null);
    const rules: string[] = [];
    if (styles.some((s) => s.fontSize !== undefined)) {
      rules.push('.vx-sec-size * { font-size: inherit !important; }');
    }
    if (styles.some((s) => s.fontWeight !== undefined)) {
      rules.push('.vx-sec-weight * { font-weight: inherit !important; }');
    }
    return rules.length ? `\n    ${rules.join('\n    ')}` : '';
  }

  private renderSection(
    section: any,
    definition: PrintFormatDefinition,
    data: StandardPrintDataModel,
    mode: 'dummy' | 'tokenized' = 'dummy',
    tz?: string,
    images?: PrintImageRenderContext,
  ): string {
    if (section.custom_content) {
      return `<div class="print-section section-${this.compiler.escapeHtml(section.type)}" data-section-id="${this.compiler.escapeHtml(section.id || section.type)}">${this.compiler.compile(section.custom_content, this.withCashTenderNote(data), mode, tz).compiled}</div>`;
    }

    // QUI-1455 — la guía de ruta dibuja sus paradas y cobros, no `items`.
    if (mode !== 'tokenized' && data.route_sheet) {
      const zone = tz ?? DEFAULT_STORE_TIMEZONE;
      const block = routeSheetBlock(
        section.type,
        data.route_sheet,
        (value) => this.compiler.escapeHtml(value),
        (date) => `${formatStoreDate(date, zone)} ${formatStoreTime(date, zone)}`,
      );
      if (block !== null) return block;
      if (section.type === 'document_info') {
        return ROUTE_SHEET_TITLE + this.renderDocumentInfoSection(section, data, mode);
      }
    }

    switch (section.type) {
      case 'header':
        return this.renderHeaderSection(section, definition, data, mode);
      case 'fiscal_header':
        return this.renderFiscalHeaderSection(section, definition, data, mode);
      case 'document_info':
        return this.renderDocumentInfoSection(section, data, mode);
      case 'customer_info':
      case 'fiscal_buyer_info':
        return this.renderCustomerSection(section, data, mode);
      case 'parties_info':
        return this.renderPartiesSection(section, data, mode);
      case 'items_table':
      case 'kitchen_items':
        return this.renderItemsTableSection(section, definition, data, mode);
      case 'totals_summary':
        return this.renderTotalsSection(section, data, mode);
      case 'fiscal_cufe_box':
        return this.renderCufeBoxSection(data, mode);
      case 'fiscal_tax_breakdown':
        return this.renderTaxBreakdownSection(section, definition, data, mode);
      case 'fiscal_qr_section':
        return this.renderQrSection(data, mode);
      case 'signatures_box':
        return this.renderSignaturesSection(mode);
      case 'footer':
        return this.renderFooterSection(section, data, mode);
      case 'dispatch_ticket':
        return this.renderDispatchTicketSection(section, data, mode);
      // Reporte de cierre de caja (`cash_session_close`): cuerpo completo desde
      // `custom_variables.cash_report` (cifras de `SessionsService.getCloseReport`).
      case 'cash_session_report':
        return this.renderCashSessionReportSection(section, data);
      // C.3 QUI-733 — la sección `table_info` ("Mesa, Mesero y Turno") se
      // declara en la plantilla SIN `fields`; sin este caso caía al
      // `default: renderGenericFieldsSection`, que devuelve '' cuando no hay
      // campos, y el papel salía sin mesa ni mesero aunque los providers ya
      // llenaran `document.table_number`/`document.waiter_name`.
      case 'table_info':
        return this.renderTableInfoSection(section, data, mode);
      // Mismo defecto que `table_info`, ahora para la cotización: la
      // plantilla sembrada de `quotation` declara `sec_terms` (custom_notes)
      // y `sec_validity` (validity_banner) SIN `fields`, así que el
      // `default` las devolvía vacías y la nota, los términos y la vigencia
      // guardados no llegaban nunca al papel. Ambas conservan la ruta
      // genérica cuando la plantilla SÍ trae `fields` configurados desde el
      // editor de formatos: ahí manda lo que configuró la tienda.
      case 'custom_notes':
        return this.renderNotesSection(section, data, mode);
      case 'validity_banner':
        return this.renderValiditySection(section, data, mode);
      case 'shipping_info':
        return this.renderShippingSection(section, definition, data, mode);
      // Los siguientes 2 tipos no tienen un layout propio en ninguna
      // plantilla sembrada hoy — se listan explícitamente (en vez de dejarlos
      // caer al `default`) para que el switch documente el universo cerrado
      // de `section.type` (ver `PrintSectionTypeEnum` en
      // `enums/print-format.enum.ts`). Un tipo que el compositor ignora en
      // silencio es pérdida de datos, no tolerancia.
      case 'document_reference':
      case 'locations_info':
        return this.renderGenericFieldsSection(section, data, mode);
      // QUI-1200 (S3) — bloque «Imagen» de la galería de la tienda o el logo.
      case 'image':
        return this.renderImageSection(section, definition, data, images);
      default:
        return this.renderGenericFieldsSection(section, data, mode);
    }
  }

  /**
   * Marcado del logo del encabezado (normal y fiscal comparten este helper).
   *
   * QUI-1200 D1/D2 — dos modos:
   *  - Sin `logo.sizing` (todo lo guardado antes de QUI-1200 y las plantillas
   *    de fábrica): modo anterior byte a byte. `size_mm ?? 14` se convierte a
   *    px y se acota a [8, 64] como `max-height`/`max-width`; el tamaño real
   *    depende de los píxeles del archivo. Congelado por
   *    `print-output-parity.spec.ts`.
   *  - `sizing: 'exact'`: `size_mm` es el ANCHO impreso en mm (conserva
   *    proporción, agranda y achica), acotado al ancho de contenido del papel
   *    (rollo 58 mm → 48 mm). `full` = ancho completo.
   *  - `sizing: 'fit'` (QUI-1442): igual, y además el alto no pasa de
   *    `size_mm`; `object-fit: contain` lo deja entero y sin deformar.
   */
  private renderLogoMarkup(
    definition: PrintFormatDefinition,
    logoUrl: string | undefined,
    mode: 'dummy' | 'tokenized',
  ): string {
    const defLogoBlock = definition.logo;
    // El defecto SIN posición explícita depende del papel: en rollo
    // térmico (`paper.is_roll`) el logo es el encabezado del tiquete y va
    // centrado, igual que el resto del header (`header_alignment` por
    // defecto ya cae a `center` en rollo, ver `renderStyles`). En hoja
    // (carta/A4) el defecto sigue siendo izquierda, como antes. Un
    // `position` explícito en la definición SIEMPRE gana — esto sólo
    // decide qué pasa cuando la plantilla no lo declaró.
    const pos = defLogoBlock?.position || (definition.paper?.is_roll ? 'center' : 'left');
    const sizeMm = typeof defLogoBlock?.size_mm === 'number' ? defLogoBlock.size_mm : PRINT_LOGO_DEFAULT_SIZE_MM;
    const opacity = typeof defLogoBlock?.opacity === 'number' ? defLogoBlock.opacity : 100;
    const opacityCss = `opacity: ${Math.max(0, Math.min(100, opacity)) / 100}`;
    let styleParts: string[];
    const contentWidthMm = this.resolveDocumentGeometry(definition.paper).content_width_mm;
    const exactWidthMm = resolveExactLogoWidthMm(defLogoBlock, contentWidthMm);
    const maxHeightMm = resolveLogoMaxHeightMm(defLogoBlock, contentWidthMm);
    if (exactWidthMm !== null) {
      const width = pos === 'full' ? '100%' : `${exactWidthMm}mm`;
      styleParts = [`width: ${width}`, 'height: auto', 'max-width: 100%', opacityCss];
      if (maxHeightMm !== null) {
        // El dibujo va pegado al lado elegido cuando el alto lo angosta.
        styleParts.push(`max-height: ${maxHeightMm}mm`, `object-position: ${pos} center`);
      }
    } else {
      const maxPx = pos === 'full' ? '100%' : `${Math.max(8, Math.min(64, Math.round(sizeMm * 3.78)))}px`;
      const heightPx = pos === 'full' ? 'auto' : `${Math.max(8, Math.min(64, Math.round(sizeMm * 3.78)))}px`;
      styleParts = [`max-height: ${heightPx}`, `max-width: ${maxPx}`, opacityCss];
    }
    const alignStyle =
      pos === 'center' ? 'text-align: center;' : pos === 'right' ? 'text-align: right;' : 'text-align: left;';
    if (mode === 'tokenized') {
      return `<div class="store-logo" style="${alignStyle}" data-element-id="f_logo" data-section-id="sec_header" data-token="store.logo_url"><span class="vendix-token-pill" data-token="store.logo_url">&#123;&#123; store.logo_url &#125;&#125;</span></div>`;
    }
    if (!logoUrl) return '';
    // [print-fiscal-gate P6] — `data-image-preset="logo-print"` marca la
    // imagen para que el driver de la térmica (o el navegador) la imprima
    // al ancho nativo del papel y, cuando exista una versión monocroma en
    // S3, la prefiera. Sin este hint, las impresoras térmicas reescalan
    // el logo al límite de píxeles que el navegador decida y sale borroso.
    return `<div class="store-logo" style="${alignStyle}" data-element-id="f_logo" data-section-id="sec_header" data-token="store.logo_url"><img src="${this.compiler.escapeHtml(logoUrl)}" alt="Logo" data-image-preset="logo-print" style="${styleParts.join('; ')}; object-fit: contain; image-rendering: -webkit-optimize-contrast;" /></div>`;
  }

  /**
   * QUI-1200 (S3, D2, D4) — bloque «Imagen» en línea. El ancho impreso es
   * `width_mm` (conserva proporción, agranda y achica) acotado al ancho de
   * contenido del papel; `full` ocupa todo el ancho. La contramarca no ocupa
   * lugar en el flujo: se dibuja aparte (P6). Una imagen que no se pudo
   * resolver (de otra tienda, borrada del todo o sin elegir) no imprime nada;
   * en la vista previa del editor queda un recuadro seleccionable que lo dice.
   */
  private renderImageSection(
    section: { id?: string; image?: PrintImageBlock },
    definition: PrintFormatDefinition,
    data: StandardPrintDataModel,
    images?: PrintImageRenderContext,
  ): string {
    const block: PrintImageBlock = section.image && typeof section.image === 'object' ? section.image : {};
    if (isWatermarkImage(block)) return '';
    const sectionId = this.compiler.escapeHtml(section.id || 'image');
    const url = this.resolvePrintImageUrl(block, data, images);
    if (!url) {
      if (!images?.preview) return '';
      const message = block.source ? 'Imagen no disponible' : 'Elige una imagen para este bloque';
      return `<div class="print-section vx-image vx-image-missing" data-section-id="${sectionId}"><div class="vx-image-placeholder">${message}</div></div>`;
    }
    const contentWidth = this.resolveDocumentGeometry(definition.paper).content_width_mm;
    const widthMm = resolvePrintImageWidthMm(block, contentWidth);
    const align = block.align === 'left' || block.align === 'right' ? block.align : 'center';
    const width = widthMm === null ? '100%' : `${widthMm}mm`;
    const alt = typeof block.alt === 'string' ? this.compiler.escapeHtml(block.alt) : '';
    // QUI-1200 (D10) — en fiscales la imagen no pasa de 60 mm de alto en hoja
    // ni de 40 mm en rollo (conserva proporción dentro de esa caja), así el
    // bloque fiscal no salta de página por una imagen.
    // r2 N7 — on any sheet the image never outgrows one page (its printable
    // area), the same cap the pdfkit PDF applies; a roll has no page.
    const sheetArea = definition.paper.is_roll ? null : this.sheetAreaHeightMm(definition);
    const heightCap = images?.fiscal
      ? definition.paper.is_roll
        ? PRINT_FISCAL_IMAGE_MAX_HEIGHT_MM.roll
        : PRINT_FISCAL_IMAGE_MAX_HEIGHT_MM.sheet
      : sheetArea;
    const capCss = heightCap === null ? '' : `; max-height: ${heightCap}mm; object-fit: contain`;
    const imgStyle = `width: ${width}; height: auto; max-width: 100%${capCss}; opacity: ${resolvePrintImageOpacity(block)}`;
    return `<div class="print-section vx-image" data-section-id="${sectionId}" style="text-align: ${align};"><img src="${this.compiler.escapeHtml(url)}" alt="${alt}" style="${imgStyle};" /></div>`;
  }

  /**
   * QUI-1200 (r2 H2) — preview-only box of an inline image placed between the
   * mandatory fiscal sections: it is not printed (D10) and the editor blocks
   * saving it; the box keeps the block visible and selectable meanwhile.
   */
  private renderMisplacedImagePlaceholder(section: { id?: string }): string {
    const sectionId = this.compiler.escapeHtml(section.id || 'image');
    return `<div class="print-section vx-image vx-image-missing vx-image-misplaced" data-section-id="${sectionId}"><div class="vx-image-placeholder">Fuera de lugar en documento fiscal: muévela antes o después de los datos fiscales</div></div>`;
  }

  /** First enabled watermark block of a section-composed definition (one per format, D5). */
  private watermarkSectionOf(
    definition: PrintFormatDefinition,
  ): { id?: unknown; enabled?: unknown; image?: PrintImageBlock } | undefined {
    if (definition.custom_template && definition.custom_template.trim().length > 0) return undefined;
    return imageSectionsOf(definition).find((section) => section.enabled && isWatermarkImage(section.image));
  }

  /**
   * QUI-1200 (S3, D5, D6) — contramarca: la imagen va detrás del contenido,
   * sin ocupar lugar en el flujo, en la posición elegida (centro, arriba,
   * abajo, esquinas o un punto personalizado que es el centro de la imagen en
   * % del área imprimible), con su ancho y una opacidad de 5 a 30 %. Una
   * imagen no resuelta no dibuja nada, tampoco en la vista previa (el bloque
   * se elige desde la lista de bloques del editor).
   */
  private renderWatermarkLayer(
    definition: PrintFormatDefinition,
    data: StandardPrintDataModel,
    images?: PrintImageRenderContext,
  ): string {
    const section = this.watermarkSectionOf(definition);
    if (!section?.image) return '';
    const block = section.image;
    const url = this.resolvePrintImageUrl(block, data, images);
    if (!url) return '';
    const contentWidth = this.resolveDocumentGeometry(definition.paper).content_width_mm;
    const widthMm = resolvePrintImageWidthMm(block, contentWidth);
    const position = this.watermarkPositionCss(block);
    const style = [
      `width: ${widthMm === null ? '100%' : `${widthMm}mm`}`,
      'height: auto',
      'max-width: 100%',
      `opacity: ${this.watermarkOpacity(block, images)}`,
      ...position,
    ].join('; ');
    const sectionId = this.compiler.escapeHtml(typeof section.id === 'string' && section.id ? section.id : 'image');
    return `<div class="vx-watermark-layer" aria-hidden="true" data-section-id="${sectionId}"><img class="vx-watermark" src="${this.compiler.escapeHtml(url)}" alt="" style="${style};" /></div>`;
  }

  /** Watermark opacity in [0, 1]: 5..30 %, and at most 15 % in a fiscal format (D10). */
  private watermarkOpacity(block: PrintImageBlock, images?: PrintImageRenderContext): number {
    const opacity = resolvePrintImageOpacity(block);
    return images?.fiscal ? Math.min(opacity, PRINT_FISCAL_WATERMARK_MAX_OPACITY / 100) : opacity;
  }

  /** Placement of the watermark inside its layer (the printable area). */
  private watermarkPositionCss(block: PrintImageBlock): string[] {
    const known: Record<Exclude<PrintWatermarkPosition, 'custom'>, string[]> = {
      center: ['left: 50%', 'top: 50%', 'transform: translate(-50%, -50%)'],
      top: ['left: 50%', 'top: 0', 'transform: translateX(-50%)'],
      bottom: ['left: 50%', 'bottom: 0', 'transform: translateX(-50%)'],
      top_left: ['left: 0', 'top: 0'],
      top_right: ['right: 0', 'top: 0'],
      bottom_left: ['left: 0', 'bottom: 0'],
      bottom_right: ['right: 0', 'bottom: 0'],
    };
    const position = block.watermark_position ?? 'center';
    if (position !== 'custom') return known[position] ?? known.center;
    const pct = (value: unknown) =>
      typeof value === 'number' && Number.isFinite(value) ? Math.round(Math.max(0, Math.min(100, value)) * 100) / 100 : 50;
    return [`left: ${pct(block.watermark_x_pct)}%`, `top: ${pct(block.watermark_y_pct)}%`, 'transform: translate(-50%, -50%)'];
  }

  /**
   * CSS de la contramarca (D13: solo cuando la definición la tiene). El
   * contenido sube a `z-index: 1` y la capa queda en 0, sin recibir clics.
   * - Rollo: la capa cubre todo el tiquete (`absolute` dentro del contenedor,
   *   que pasa a `position: relative` solo aquí); escala de grises.
   * - Hoja: al imprimir la capa es `fixed` del tamaño del área imprimible, así
   *   se repite en cada página; en pantalla (vista previa) ocupa el área
   *   imprimible de la primera página.
   */
  private watermarkCss(definition: PrintFormatDefinition, fiscal = false): string {
    if (!this.watermarkSectionOf(definition)) return '';
    const geometry = this.resolveDocumentGeometry(definition.paper);
    const rules = [
      '.print-container { position: relative; }',
      '.print-container > :not(.vx-watermark-layer) { position: relative; z-index: 1; }',
      '.vx-watermark-layer { z-index: 0; pointer-events: none; overflow: hidden; }',
      '.vx-watermark-layer .vx-watermark { position: absolute; }',
    ];
    if (geometry.is_roll) {
      rules.push(
        '.vx-watermark-layer { position: absolute; top: 0; right: 0; bottom: 0; left: 0; }',
        '.vx-watermark-layer .vx-watermark { filter: grayscale(1); }',
      );
    } else {
      const areaHeight = this.sheetAreaHeightMm(definition);
      const size = `width: ${geometry.content_width_mm}mm; height: ${areaHeight === null ? '100%' : `${areaHeight}mm`};`;
      rules.push(
        `.vx-watermark-layer { position: absolute; top: 0; left: 0; ${size} }`,
        `@media print { .vx-watermark-layer { position: fixed; top: 0; left: 0; ${size} } }`,
      );
    }
    if (fiscal) {
      // QUI-1200 (S5, D10) — el CUFE, el QR, la tabla de impuestos y el
      // encabezado (emisor y NIT, normal o fiscal) y los datos del documento
      // van por encima de la contramarca y sobre fondo
      // blanco opaco: la contramarca nunca pasa por encima ni detrás de ellos
      // (el lector del QR lo lee limpio). Solo con contramarca (D13).
      rules.push(
        '.section-header, .section-doc-info, .section-cufe-box, .section-qr-fiscal, .section-taxes { position: relative; z-index: 2; background: #ffffff; }',
      );
    }
    return `\n    ${rules.join('\n    ')}`;
  }

  /** Height (mm) of a sheet's printable area (page minus top and bottom margins); `null` if unknown. */
  private sheetAreaHeightMm(definition: PrintFormatDefinition): number | null {
    const geometry = this.resolveDocumentGeometry(definition.paper);
    const pageHeight = Number.parseFloat(geometry.page_size.split(' ')[1] ?? '');
    return Number.isFinite(pageHeight)
      ? Math.round((pageHeight - geometry.margins.top - geometry.margins.bottom) * 100) / 100
      : null;
  }

  /** Signed URL of the block's image, only from what the gateway resolved for this store (D4). */
  private resolvePrintImageUrl(
    block: PrintImageBlock,
    data: StandardPrintDataModel,
    images?: PrintImageRenderContext,
  ): string | undefined {
    if (block.source === 'store_logo') {
      const logo = data.store?.logo_url;
      return typeof logo === 'string' && logo ? logo : undefined;
    }
    if (block.source === 'media' && typeof block.media_id === 'number') {
      return images?.media.get(block.media_id)?.url || undefined;
    }
    return undefined;
  }

  /**
   * CSS del bloque «Imagen» (D13): solo cuando la definición tiene una
   * imagen en línea habilitada, así un formato sin imágenes sale byte a byte
   * igual. En rollo la imagen va en escala de grises (el cabezal térmico
   * imprime en negro); en hoja no se parte entre páginas.
   */
  private imageSectionCss(definition: PrintFormatDefinition): string {
    if (definition.custom_template && definition.custom_template.trim().length > 0) return '';
    const hasInline = imageSectionsOf(definition).some(
      (section) => section.enabled && !isWatermarkImage(section.image),
    );
    if (!hasInline) return '';
    return [
      '',
      '    .vx-image { break-inside: avoid; page-break-inside: avoid; }',
      '    .vx-image img { display: inline-block; vertical-align: top; }',
      '    .is-roll .vx-image img { filter: grayscale(1); }',
      '    .vx-image-placeholder { border: 1px dashed #9ca3af; color: #6b7280; padding: 10px 6px; text-align: center; font-size: 8pt; }',
      // QUI-1200 (r2 H6) — the editor's test print sends the preview HTML:
      // the help box of an empty block is for the screen only, a real print
      // draws nothing there.
      '    @media print { .vx-image-missing { display: none; } }',
    ].join('\n');
  }

  private renderHeaderSection(
    section: any,
    definition: PrintFormatDefinition,
    data: StandardPrintDataModel,
    mode: 'dummy' | 'tokenized' = 'dummy',
  ): string {
    const store = data.store || ({} as any);
    const runtimeLogo = store.logo_url as string | undefined;
    const defLogoBlock = definition.logo;
    // [print-fiscal-gate P6] — El logo DISEÑADO en el módulo de formatos gana
    // sobre `store.logo_url`. Antes el orden era `runtimeLogo || defLogoBlock.url`,
    // lo que dejaba el logo configurado como fallback: una tienda que diseñó su
    // logo en el Hub veía en el tiquete el logo genérico de la cuenta. Aquí
    // gana el configurado; `store.logo_url` queda como fallback cuando el Hub
    // no define uno propio.
    const designedLogoUrl = defLogoBlock?.url;
    const fallbackLogoUrl = runtimeLogo && !designedLogoUrl ? runtimeLogo : undefined;
    // Antes: '/vlogomono.png', ruta relativa a la RAÍZ DEL BACKEND que
    // ensambla este HTML. El archivo real vive en `apps/frontend/public/`, o
    // sea que sólo resuelve si el documento se sirve desde el origen del
    // frontend con esa ruta montada — y el carril real de impresión
    // (`document-print.service.ts` en el frontend) inyecta este HTML en un
    // iframe oculto vía `document.write`, sin `<base>` ni garantía de
    // heredar el origen del padre. Ruta relativa rota == mismo defecto que
    // el logo de tienda sin firmar: 404 → `alt="Logo"` literal. Absoluta
    // contra `FRONTEND_URL` (mismo patrón que `auth.service.ts` y
    // `email-templates.ts` para links salientes) resuelve sin importar
    // dónde se abra el documento.
    const defaultMonochromeLogo = `${process.env.FRONTEND_URL || 'http://localhost:4200'}/vlogomono.png`;
    const isLogoExplicitlyDisabled = defLogoBlock && (defLogoBlock as any).enabled === false;

    const logoUrl = isLogoExplicitlyDisabled
      ? undefined
      : designedLogoUrl || fallbackLogoUrl || defaultMonochromeLogo;

    // `f_logo` guardado en plantillas viejas funciona como on/off de la
    // imagen (sin `fields` siempre visible: paridad). En tokenizado siempre
    // se muestra para que el editor lo pueda seleccionar.
    const showLogo = mode === 'tokenized' || this.isFieldActive(section, 'f_logo');
    let logo = '';
    if ((logoUrl || mode === 'tokenized') && showLogo) {
      logo = this.renderLogoMarkup(definition, logoUrl, mode);
    }

    const isNameActive = this.isFieldActive(section, 'store_name') && this.isFieldActive(section, 'f_name');
    const isLegalActive = this.isFieldActive(section, 'store_legal_name') && this.isFieldActive(section, 'f_legal');
    const isNitActive = this.isFieldActive(section, 'store_tax_id') && this.isFieldActive(section, 'f_nit');
    const isRegimeActive = this.isFieldActive(section, 'store_regime') && this.isFieldActive(section, 'f_regime');
    const isAddrActive = this.isFieldActive(section, 'store_address') && this.isFieldActive(section, 'f_addr');
    const isPhoneActive = this.isFieldActive(section, 'store_phone') && this.isFieldActive(section, 'f_phone');

    const nitLabel = this.compiler.escapeHtml(this.getFieldCustomLabel(section, 'f_nit', this.getFieldCustomLabel(section, 'store_tax_id', 'NIT')));
    const phoneLabel = this.compiler.escapeHtml(this.getFieldCustomLabel(section, 'f_phone', this.getFieldCustomLabel(section, 'store_phone', 'Tel')));

    const nameVal = mode === 'tokenized' ? '<span class="vendix-token-pill" data-token="store.name">&#123;&#123; store.name &#125;&#125;</span>' : this.compiler.escapeHtml(store.name || '');
    const name = isNameActive ? `<h1 class="store-name" data-element-id="f_name" data-section-id="sec_header" data-token="store.name">${nameVal}</h1>` : '';

    const legalVal = mode === 'tokenized' ? '<span class="vendix-token-pill" data-token="store.legal_name">&#123;&#123; store.legal_name &#125;&#125;</span>' : this.compiler.escapeHtml(store.legal_name || '');
    const legalName = isLegalActive && (store.legal_name || mode === 'tokenized') ? `<div class="store-legal" data-element-id="f_legal" data-section-id="sec_header" data-token="store.legal_name">${legalVal}</div>` : '';

    const nitVal = mode === 'tokenized' ? '<span class="vendix-token-pill" data-token="store.tax_id">&#123;&#123; store.tax_id &#125;&#125;</span>' : `${nitLabel}: ${this.compiler.escapeHtml(store.tax_id || '')}`;
    const nit = isNitActive && (store.tax_id || mode === 'tokenized') ? `<div class="store-nit" data-element-id="f_nit" data-section-id="sec_header" data-token="store.tax_id">${nitVal}</div>` : '';
    const rnt = this.renderStoreRnt(section, store, mode);

    // Num. 12 art. 11 Res. DIAN 000165/2023 — «cuando corresponda». Sin ninguna
    // de las cuatro calidades, `store.fiscal_qualities` llega `undefined` y el
    // renglón NO se emite. NO hay respaldo a `store.tax_regime`: ese respaldo es
    // justamente lo que imprimía «Responsable de IVA» a un emisor que sólo
    // responde por INC (leyenda derogada con el art. 506 E.T.).
    const regimeVal = mode === 'tokenized' ? '<span class="vendix-token-pill" data-token="store.fiscal_qualities">&#123;&#123; store.fiscal_qualities &#125;&#125;</span>' : this.compiler.escapeHtml(store.fiscal_qualities || '');
    const regime = isRegimeActive && (store.fiscal_qualities || mode === 'tokenized') ? `<div class="store-regime" data-element-id="f_regime" data-section-id="sec_header" data-token="store.fiscal_qualities">${regimeVal}</div>` : '';

    const addrVal = mode === 'tokenized' ? '<span class="vendix-token-pill" data-token="store.address">&#123;&#123; store.address &#125;&#125;</span>' : `${this.compiler.escapeHtml(store.address || '')}${store.city ? ', ' + this.compiler.escapeHtml(store.city) : ''}`;
    const addr = isAddrActive && (store.address || mode === 'tokenized') ? `<div class="store-address" data-element-id="f_addr" data-section-id="sec_header" data-token="store.address">${addrVal}</div>` : '';

    const phoneVal = mode === 'tokenized' ? '<span class="vendix-token-pill" data-token="store.phone">&#123;&#123; store.phone &#125;&#125;</span>' : `${phoneLabel}: ${this.compiler.escapeHtml(store.phone || '')}`;
    const phone = isPhoneActive && (store.phone || mode === 'tokenized') ? `<div class="store-phone" data-element-id="f_phone" data-section-id="sec_header" data-token="store.phone">${phoneVal}</div>` : '';

    const companyBlock = this.isFiscalDefinition(definition)
      ? this.renderCompanyBlock(definition, data, mode)
      : '';

    const extraHeader = this.renderExtraSectionFields(section, data, mode, [
      'f_logo', 'store.logo_url', 'f_name', 'store.name', 'store_name',
      'f_legal', 'store.legal_name', 'store_legal_name',
      'f_nit', 'store.tax_id', 'store_tax_id', 'f_rnt', 'store.rnt',
      'f_regime', 'store.fiscal_qualities', 'store.tax_regime', 'store_regime',
      'f_addr', 'store.address', 'store_address',
      'f_phone', 'store.phone', 'store_phone',
    ]);

    return `
      <div class="print-section section-header" data-section-id="sec_header">
        ${logo}
        ${name}
        ${legalName}
        ${nit}${rnt}
        ${regime}
        ${addr}
        ${phone}
        ${extraHeader}
        ${companyBlock}
      </div>
    `;
  }

  /**
   * QUI-1441 — «RNT 12345» bajo el NIT. Sin RNT no emite nada, tampoco en el
   * editor: la tienda que no lo tiene no ve ningún cambio.
   */
  private renderStoreRnt(section: any, store: any, mode: 'dummy' | 'tokenized'): string {
    if (!store.rnt || !this.isFieldActive(section, 'f_rnt')) return '';
    const label = this.compiler.escapeHtml(this.getFieldCustomLabel(section, 'f_rnt', 'RNT'));
    const value =
      mode === 'tokenized'
        ? '<span class="vendix-token-pill" data-token="store.rnt">&#123;&#123; store.rnt &#125;&#125;</span>'
        : `${label} ${this.compiler.escapeHtml(store.rnt)}`;
    return `<div class="store-rnt" data-element-id="f_rnt" data-section-id="sec_header" data-token="store.rnt">${value}</div>`;
  }

  private renderFiscalHeaderSection(
    section: any,
    definition: PrintFormatDefinition,
    data: StandardPrintDataModel,
    mode: 'dummy' | 'tokenized' = 'dummy',
  ): string {
    const store = data.store || ({} as any);
    const doc = data.document || ({} as any);
    const fiscal = data.fiscal || ({} as any);

    // 1. Emisor / Store Header
    const runtimeLogo = store.logo_url as string | undefined;
    const defLogoBlock = definition.logo;
    const designedLogoUrl = defLogoBlock?.url;
    const fallbackLogoUrl = runtimeLogo && !designedLogoUrl ? runtimeLogo : undefined;
    const defaultMonochromeLogo = `${process.env.FRONTEND_URL || 'http://localhost:4200'}/vlogomono.png`;
    const isLogoExplicitlyDisabled = defLogoBlock && (defLogoBlock as any).enabled === false;
    const logoUrl = isLogoExplicitlyDisabled
      ? undefined
      : designedLogoUrl || fallbackLogoUrl || defaultMonochromeLogo;

    let logo = '';
    const showFiscalLogo = mode === 'tokenized' || this.isFieldActive(section, 'f_logo');
    if ((logoUrl || mode === 'tokenized') && showFiscalLogo) {
      logo = this.renderLogoMarkup(definition, logoUrl, mode);
    }

    const isNameActive = this.isFieldActive(section, 'store_name') && this.isFieldActive(section, 'f_name');
    const isLegalActive = this.isFieldActive(section, 'store_legal_name') && this.isFieldActive(section, 'f_legal');
    const isNitActive = this.isFieldActive(section, 'store_tax_id') && this.isFieldActive(section, 'f_nit');
    const isRegimeActive = this.isFieldActive(section, 'store_regime') && this.isFieldActive(section, 'f_regime');
    const isAddrActive = this.isFieldActive(section, 'store_address') && this.isFieldActive(section, 'f_addr');
    const isPhoneActive = this.isFieldActive(section, 'store_phone') && this.isFieldActive(section, 'f_phone');

    const nitLabel = this.compiler.escapeHtml(this.getFieldCustomLabel(section, 'f_nit', this.getFieldCustomLabel(section, 'store_tax_id', 'NIT')));
    const phoneLabel = this.compiler.escapeHtml(this.getFieldCustomLabel(section, 'f_phone', this.getFieldCustomLabel(section, 'store_phone', 'Tel')));

    const nameVal = mode === 'tokenized' ? '<span class="vendix-token-pill" data-token="store.name">&#123;&#123; store.name &#125;&#125;</span>' : this.compiler.escapeHtml(store.name || '');
    const name = isNameActive ? `<h1 class="store-name" data-element-id="f_name" data-section-id="sec_header" data-token="store.name">${nameVal}</h1>` : '';

    const legalVal = mode === 'tokenized' ? '<span class="vendix-token-pill" data-token="store.legal_name">&#123;&#123; store.legal_name &#125;&#125;</span>' : this.compiler.escapeHtml(store.legal_name || '');
    const legalName = isLegalActive && (store.legal_name || mode === 'tokenized') ? `<div class="store-legal" data-element-id="f_legal" data-section-id="sec_header" data-token="store.legal_name">${legalVal}</div>` : '';

    const nitVal = mode === 'tokenized' ? '<span class="vendix-token-pill" data-token="store.tax_id">&#123;&#123; store.tax_id &#125;&#125;</span>' : `${nitLabel}: ${this.compiler.escapeHtml(store.tax_id || '')}`;
    const nit = isNitActive && (store.tax_id || mode === 'tokenized') ? `<div class="store-nit" data-element-id="f_nit" data-section-id="sec_header" data-token="store.tax_id">${nitVal}</div>` : '';
    const rnt = this.renderStoreRnt(section, store, mode);

    // Num. 12 art. 11 Res. DIAN 000165/2023 — «cuando corresponda». Sin ninguna
    // de las cuatro calidades, `store.fiscal_qualities` llega `undefined` y el
    // renglón NO se emite. NO hay respaldo a `store.tax_regime`: ese respaldo es
    // justamente lo que imprimía «Responsable de IVA» a un emisor que sólo
    // responde por INC (leyenda derogada con el art. 506 E.T.).
    const regimeVal = mode === 'tokenized' ? '<span class="vendix-token-pill" data-token="store.fiscal_qualities">&#123;&#123; store.fiscal_qualities &#125;&#125;</span>' : this.compiler.escapeHtml(store.fiscal_qualities || '');
    const regime = isRegimeActive && (store.fiscal_qualities || mode === 'tokenized') ? `<div class="store-regime" data-element-id="f_regime" data-section-id="sec_header" data-token="store.fiscal_qualities">${regimeVal}</div>` : '';

    const addrVal = mode === 'tokenized' ? '<span class="vendix-token-pill" data-token="store.address">&#123;&#123; store.address &#125;&#125;</span>' : `${this.compiler.escapeHtml(store.address || '')}${store.city ? ', ' + this.compiler.escapeHtml(store.city) : ''}`;
    const addr = isAddrActive && (store.address || mode === 'tokenized') ? `<div class="store-address" data-element-id="f_addr" data-section-id="sec_header" data-token="store.address">${addrVal}</div>` : '';

    const phoneVal = mode === 'tokenized' ? '<span class="vendix-token-pill" data-token="store.phone">&#123;&#123; store.phone &#125;&#125;</span>' : `${phoneLabel}: ${this.compiler.escapeHtml(store.phone || '')}`;
    const phone = isPhoneActive && (store.phone || mode === 'tokenized') ? `<div class="store-phone" data-element-id="f_phone" data-section-id="sec_header" data-token="store.phone">${phoneVal}</div>` : '';

    const companyBlock = this.renderCompanyBlock(definition, data, mode);

    // 2. Document Details & DIAN Resolution
    const isCreditNote =
      (definition as any).format_type === 'fiscal_credit_note' ||
      data.document?.state === 'credit_note' ||
      Boolean((data.fiscal as any)?.cude);
    const docTitle = isCreditNote
      ? 'NOTA CRÉDITO ELECTRÓNICA'
      : 'FACTURA ELECTRÓNICA DE VENTA';

    const numVal = mode === 'tokenized'
      ? '<span class="vendix-token-pill" data-token="order.order_number">&#123;&#123; order.order_number &#125;&#125;</span>'
      : (doc.number ? `No. ${this.compiler.escapeHtml(doc.number)}` : '');

    const dateVal = mode === 'tokenized'
      ? '<span class="vendix-token-pill" data-token="order.created_at">&#123;&#123; order.created_at &#125;&#125;</span>'
      : (doc.date_formatted || doc.date ? `Fecha de Emisión: ${this.compiler.escapeHtml(doc.date_formatted || doc.date)}` : '');

    const dueDateVal = doc.valid_until_formatted
      ? `Vencimiento: ${this.compiler.escapeHtml(doc.valid_until_formatted)}`
      : '';

    const paymentVal = doc.payment_method
      ? `Forma de Pago: ${this.compiler.escapeHtml(doc.payment_method)}`
      : '';

    let resolutionHtml = '';
    if (fiscal.resolution_number || mode === 'tokenized') {
      const resNum = mode === 'tokenized'
        ? '<span class="vendix-token-pill" data-token="fiscal.resolution_number">&#123;&#123; fiscal.resolution_number &#125;&#125;</span>'
        : this.compiler.escapeHtml(fiscal.resolution_number);
      const resDate = fiscal.resolution_date
        ? ` del ${this.compiler.escapeHtml(fiscal.resolution_date)}`
        : '';
      const rangeText = fiscal.resolution_prefix && fiscal.resolution_range_from != null && fiscal.resolution_range_to != null
        ? `<div>Rango autorizado: ${this.compiler.escapeHtml(fiscal.resolution_prefix)}${fiscal.resolution_range_from} a ${this.compiler.escapeHtml(fiscal.resolution_prefix)}${fiscal.resolution_range_to}</div>`
        : '';
      const vigenciaText = fiscal.resolution_valid_from && fiscal.resolution_valid_to
        ? `<div>Vigencia: ${this.compiler.escapeHtml(fiscal.resolution_valid_from)} a ${this.compiler.escapeHtml(fiscal.resolution_valid_to)}</div>`
        : '';

      resolutionHtml = `
        <div class="fiscal-resolution-text">
          <div>Resolución DIAN No. ${resNum}${resDate}</div>
          ${rangeText}
          ${vigenciaText}
        </div>
      `;
    }

    const isRoll = Boolean(definition.paper?.is_roll);
    const hasDocInfoSection = definition.sections?.some(
      (s: any) => s.type === 'document_info' && s.enabled !== false,
    );

    const extraFiscalHeader = this.renderExtraSectionFields(section, data, mode, [
      'f_logo', 'store.logo_url',
      'f_name', 'store.name', 'store_name', 'f_legal', 'store.legal_name',
      'f_nit', 'store.tax_id', 'f_rnt', 'store.rnt', 'f_regime', 'store.fiscal_qualities', 'store.tax_regime',
      'f_addr', 'store.address', 'f_phone', 'store.phone',
    ]);

    if (isRoll) {
      return `
        <div class="print-section section-header" data-section-id="${this.compiler.escapeHtml(section.id || 'sec_header')}">
          ${logo}
          ${name}
          ${legalName}
          ${nit}${rnt}
          ${regime}
          ${addr}
          ${phone}
          ${extraFiscalHeader}
          ${companyBlock}
          <div class="fiscal-doc-card roll-card">
            <div class="fiscal-doc-title">${docTitle}</div>
            ${!hasDocInfoSection && numVal ? `<div class="fiscal-doc-num">${numVal}</div>` : ''}
            ${!hasDocInfoSection && dateVal ? `<div class="fiscal-doc-date">${dateVal}</div>` : ''}
            ${resolutionHtml}
          </div>
        </div>
      `;
    }

    return `
      <div class="print-section section-header fiscal-header-container" data-section-id="${this.compiler.escapeHtml(section.id || 'sec_header')}">
        <div class="fiscal-header-emitter">
          ${logo}
          ${name}
          ${legalName}
          ${nit}${rnt}
          ${regime}
          ${addr}
          ${phone}
          ${extraFiscalHeader}
          ${companyBlock}
        </div>
        <div class="fiscal-doc-card">
          <div class="fiscal-doc-title">${docTitle}</div>
          ${numVal ? `<div class="fiscal-doc-num">${numVal}</div>` : ''}
          ${dateVal ? `<div class="fiscal-doc-date">${dateVal}</div>` : ''}
          ${dueDateVal ? `<div class="fiscal-doc-date">${dueDateVal}</div>` : ''}
          ${paymentVal ? `<div class="fiscal-doc-meta">${paymentVal}</div>` : ''}
          ${resolutionHtml}
        </div>
      </div>
    `;
  }

  private isFieldActive(section: any, keyOrId: string): boolean {
    if (!section?.fields || !Array.isArray(section.fields) || section.fields.length === 0) return true;
    const f = section.fields.find((field: any) => field.id === keyOrId || field.key === keyOrId);
    return f ? f.enabled !== false : true;
  }

  /**
   * QUI-1284 — campo que SOLO se imprime si la plantilla lo trae y está
   * encendido (a diferencia de `isFieldActive`, que da `true` al id ausente).
   * Así una plantilla guardada antes del campo no gana líneas.
   */
  private isFieldExplicitlyActive(section: any, keyOrId: string): boolean {
    if (!Array.isArray(section?.fields)) return false;
    const f = section.fields.find((field: any) => field.id === keyOrId || field.key === keyOrId);
    return !!f && f.enabled !== false;
  }

  /** Raw text: escape it wherever it is interpolated into HTML (r9 H13). */
  private getFieldCustomLabel(section: any, keyOrId: string, defaultLabel: string): string {
    if (!section?.fields || !Array.isArray(section.fields)) return defaultLabel;
    const f = section.fields.find((field: any) => field.id === keyOrId || field.key === keyOrId);
    // C.4 — precedencia `custom_label || label || defaultLabel`, la misma
    // que `renderExtraSectionFields` ya usaba en :467. Sin `fields`, paridad.
    return (f?.custom_label && String(f.custom_label).trim()) || f?.label || defaultLabel;
  }

  /**
   * Fallback rico: pinta campos del catálogo que el renderer fijo de la
   * sección no conoce (ej. `store.email` en header, `customer.city` en
   * cliente). Sin esto, un toggle nuevo no cambiaría el papel.
   * Solo corre cuando la sección SÍ trae `fields` (plantillas viejas sin
   * `fields` conservan paridad total). Resuelve alias legacy `order.*`.
   */
  private renderExtraSectionFields(
    section: any,
    data: StandardPrintDataModel,
    mode: 'dummy' | 'tokenized' = 'dummy',
    excludeIds: string[] = [],
  ): string {
    const fields = (section?.fields || []).filter(
      (f: any) => f && f.enabled !== false && !excludeIds.includes(f.id) && !excludeIds.includes(f.key),
    );
    if (fields.length === 0) return '';
    const rows = fields
      .map((f: any) => {
        const val = this.resolveFieldValue(data, f.key);
        if (mode !== 'tokenized' && (val === undefined || val === null || val === '')) return '';
        const label = (f.custom_label && String(f.custom_label).trim()) || f.label || f.key;
        const valHtml =
          mode === 'tokenized'
            ? `<span class="vendix-token-pill" data-token="${this.compiler.escapeHtml(f.key)}">&#123;&#123; ${this.compiler.escapeHtml(f.key)} &#125;&#125;</span>`
            : this.compiler.escapeHtml(val);
        return `<div class="field-row" data-element-id="${this.compiler.escapeHtml(f.id || f.key)}" data-token="${this.compiler.escapeHtml(f.key)}"><span class="field-label">${this.compiler.escapeHtml(label)}:</span> <span class="field-val">${valHtml}</span></div>`;
      })
      .filter((s: string) => s.length > 0)
      .join('');
    return rows;
  }

  private resolveFieldValue(data: any, key: string): any {
    if (!key) return undefined;
    const direct = this.compiler.resolvePath(data, key);
    if (direct !== undefined && direct !== null && direct !== '') return direct;
    // Alias legacy `order.*` → `document.*` / `totals.*`.
    if (key.startsWith('order.')) {
      const rest = key.slice('order.'.length);
      const docAlias: Record<string, string> = {
        order_number: 'document.number',
        created_at: 'document.date_formatted',
        cashier_name: 'document.cashier_name',
        seller_name: 'document.seller_name',
        pos_terminal: 'document.pos_terminal',
        subtotal_amount: 'totals.subtotal',
        discount_amount: 'totals.discount_total',
        tax_amount: 'totals.tax_total',
        grand_total: 'totals.grand_total',
        payment_method: 'document.payment_method',
        amount_received: 'document.amount_received',
        change_due: 'document.change_due',
      };
      const mapped = docAlias[rest] ?? `document.${rest}`;
      return this.compiler.resolvePath(data, mapped);
    }
    return direct;
  }

  private renderCompanyBlock(
    definition: PrintFormatDefinition,
    data: StandardPrintDataModel,
    mode: 'dummy' | 'tokenized' = 'dummy',
  ): string {
    const fields = definition.company_block?.fields || [];
    if (fields.length === 0) return '';
    const store = (data.store || {}) as any;

    const rows = fields
      .filter((f: PrintCompanyField) => f && f.enabled)
      .map((f: PrintCompanyField) => {
        const value = this.lookupCompanyFieldValue(f.key, store);
        if (mode !== 'tokenized' && (value === undefined || value === null || value === '')) return '';
        const label = f.custom_label ? f.custom_label : f.key;
        const valHtml = mode === 'tokenized'
          ? `<span class="vendix-token-pill" data-token="store.${f.key}">&#123;&#123; store.${f.key} &#125;&#125;</span>`
          : this.compiler.escapeHtml(value);
        return `<div class="company-field" data-element-id="comp_${f.key}" data-token="store.${f.key}"><span class="label">${this.compiler.escapeHtml(label)}:</span> <span class="value">${valHtml}</span></div>`;
      })
      .filter((s) => s.length > 0)
      .join('');

    if (rows.length === 0) return '';
    return `<div class="company-block" data-section-id="sec_company_block">${rows}</div>`;
  }

  private lookupCompanyFieldValue(
    key: PrintCompanyField['key'],
    store: any,
  ): string | undefined {
    switch (key) {
      case 'NIT':
        return store.tax_id;
      case 'DV':
        return store.tax_id_dv || store.verification_digit;
      // Misma regla que el renglón `f_regime` de la cabecera: la fila del
      // company_block lleva las calidades del num. 12, no el régimen derogado.
      // `undefined` cuando no corresponde ninguna y `renderCompanyBlock` ya
      // descarta las filas vacías, así que la fila desaparece sola.
      case 'regimen':
        return store.fiscal_qualities;
      case 'address':
        return store.address;
      case 'phone':
        return store.phone;
      case 'email':
        return store.email;
      case 'website':
        return store.website || store.web || store.url;
      default:
        return undefined;
    }
  }

  private isFiscalDefinition(definition: PrintFormatDefinition): boolean {
    const sections = definition.sections || [];
    return sections.some((s) => {
      const t = (s && s.type) || '';
      return (
        t === 'fiscal_header' ||
        t === 'fiscal_cufe_box' ||
        t === 'fiscal_qr_section' ||
        t === 'fiscal_buyer_info' ||
        t === 'fiscal_tax_breakdown'
      );
    });
  }

  private renderDocumentInfoSection(section: any, data: StandardPrintDataModel, mode: 'dummy' | 'tokenized' = 'dummy'): string {
    const doc = data.document || ({} as any);

    const isNumActive = this.isFieldActive(section, 'order_number') && this.isFieldActive(section, 'f_num');
    const isDateActive = this.isFieldActive(section, 'order_date') && this.isFieldActive(section, 'f_date');
    const isCashierActive = this.isFieldActive(section, 'order_cashier') && this.isFieldActive(section, 'f_cashier');
    const isSellerActive = this.isFieldExplicitlyActive(section, 'f_seller');
    const isTerminalActive = this.isFieldActive(section, 'order_terminal') && this.isFieldActive(section, 'f_terminal');

    const cashierLabel = this.compiler.escapeHtml(this.getFieldCustomLabel(section, 'f_cashier', this.getFieldCustomLabel(section, 'order_cashier', 'Cajero')));
    const sellerLabel = this.compiler.escapeHtml(this.getFieldCustomLabel(section, 'f_seller', 'Vendedor'));
    const terminalLabel = this.compiler.escapeHtml(this.getFieldCustomLabel(section, 'f_terminal', this.getFieldCustomLabel(section, 'order_terminal', 'Caja')));

    const numVal = mode === 'tokenized'
      ? '<span class="vendix-token-pill" data-token="order.order_number">&#123;&#123; order.order_number &#125;&#125;</span>'
      : `${this.compiler.escapeHtml(doc.prefix ? doc.prefix + '-' : '')}#${this.compiler.escapeHtml(doc.number || '')}`;
    const dateVal = mode === 'tokenized'
      ? '<span class="vendix-token-pill" data-token="order.created_at">&#123;&#123; order.created_at &#125;&#125;</span>'
      : `${this.compiler.escapeHtml(doc.date_formatted || doc.date || '')} ${this.compiler.escapeHtml(doc.time || '')}`;
    const cashierVal = mode === 'tokenized'
      ? `${cashierLabel}: <span class="vendix-token-pill" data-token="order.cashier_name">&#123;&#123; order.cashier_name &#125;&#125;</span>`
      : (doc.cashier_name ? `${cashierLabel}: ${this.compiler.escapeHtml(doc.cashier_name)}` : '');
    const sellerVal = mode === 'tokenized'
      ? `${sellerLabel}: <span class="vendix-token-pill" data-token="document.seller_name">&#123;&#123; document.seller_name &#125;&#125;</span>`
      : (doc.seller_name ? `${sellerLabel}: ${this.compiler.escapeHtml(doc.seller_name)}` : '');
    const termVal = mode === 'tokenized'
      ? `${terminalLabel}: <span class="vendix-token-pill" data-token="order.pos_terminal">&#123;&#123; order.pos_terminal &#125;&#125;</span>`
      : (doc.pos_terminal ? `${terminalLabel}: ${this.compiler.escapeHtml(doc.pos_terminal)}` : '');
    // QUI-737 (B.4) — alias de venta rápida, en la CABECERA junto al número de
    // orden. No pertenece al bloque "Datos del Cliente": no es un cliente formal.
    const aliasVal = mode === 'tokenized'
      ? '<span class="vendix-token-pill" data-token="document.customer_alias">&#123;&#123; document.customer_alias &#125;&#125;</span>'
      : this.compiler.escapeHtml(doc.customer_alias || '');

    const extraDoc = this.renderExtraSectionFields(section, data, mode, [
      'f_num', 'order_number', 'f_date', 'order_date', 'f_cashier', 'order_cashier',
      'f_seller', 'f_terminal', 'order_terminal', 'f_customer_alias',
    ]);

    return `
      <div class="print-section section-doc-info" data-section-id="sec_doc_info">
        <div class="doc-title-box">
          ${isNumActive ? `<div class="doc-number" data-element-id="f_num" data-section-id="sec_doc_info" data-token="order.order_number">${numVal}</div>` : ''}
          ${isDateActive ? `<div class="doc-date" data-element-id="f_date" data-section-id="sec_doc_info" data-token="order.created_at">${dateVal}</div>` : ''}
        </div>
        ${isCashierActive && cashierVal ? `<div class="doc-cashier" data-element-id="f_cashier" data-section-id="sec_doc_info" data-token="order.cashier_name">${cashierVal}</div>` : ''}${isSellerActive && sellerVal ? `<div class="doc-cashier doc-seller" data-element-id="f_seller" data-section-id="sec_doc_info" data-token="document.seller_name">${sellerVal}</div>` : ''}
        ${isTerminalActive && termVal ? `<div class="doc-terminal" data-element-id="f_terminal" data-section-id="sec_doc_info" data-token="order.pos_terminal">${termVal}</div>` : ''}
        ${mode === 'tokenized' || doc.customer_alias ? `<div class="doc-customer-alias" data-element-id="f_customer_alias" data-section-id="sec_doc_info" data-token="document.customer_alias">${aliasVal}</div>` : ''}
        ${extraDoc}
      </div>
    `;
  }

  private renderCustomerSection(section: any, data: StandardPrintDataModel, mode: 'dummy' | 'tokenized' = 'dummy'): string {
    const cust = data.customer || ({} as any);
    if (mode !== 'tokenized' && !cust.name && !cust.tax_id) return '';

    const isNameActive = this.isFieldActive(section, 'customer_name') && this.isFieldActive(section, 'f_cname');
    const isNitActive = this.isFieldActive(section, 'customer_tax_id') && this.isFieldActive(section, 'f_cnit');
    const isAddrActive = this.isFieldActive(section, 'customer_address') && this.isFieldActive(section, 'f_caddr');
    const isPhoneActive = this.isFieldActive(section, 'customer_phone') && this.isFieldActive(section, 'f_cphone');
    const isEmailActive = this.isFieldActive(section, 'customer_email') && this.isFieldActive(section, 'f_cemail');

    const nitLabel = this.compiler.escapeHtml(this.getFieldCustomLabel(section, 'f_cnit', this.getFieldCustomLabel(section, 'customer_tax_id', 'Doc / NIT')));
    const phoneLabel = this.compiler.escapeHtml(this.getFieldCustomLabel(section, 'f_cphone', this.getFieldCustomLabel(section, 'customer_phone', 'Tel')));
    const emailLabel = this.compiler.escapeHtml(this.getFieldCustomLabel(section, 'f_cemail', this.getFieldCustomLabel(section, 'customer_email', 'Email')));

    const nameVal = mode === 'tokenized'
      ? '<span class="vendix-token-pill" data-token="customer.name">&#123;&#123; customer.name &#125;&#125;</span>'
      : this.compiler.escapeHtml(cust.name || 'Consumidor Final');
    const nitVal = mode === 'tokenized'
      ? `${nitLabel}: <span class="vendix-token-pill" data-token="customer.tax_id">&#123;&#123; customer.tax_id &#125;&#125;</span>`
      : (cust.tax_id ? `${nitLabel}: ${this.compiler.escapeHtml(cust.tax_id)}` : '');
    const addrVal = mode === 'tokenized'
      ? '<span class="vendix-token-pill" data-token="customer.address">&#123;&#123; customer.address &#125;&#125;</span>'
      : (cust.address ? this.compiler.escapeHtml(cust.address) : '');
    const phoneVal = mode === 'tokenized'
      ? `${phoneLabel}: <span class="vendix-token-pill" data-token="customer.phone">&#123;&#123; customer.phone &#125;&#125;</span>`
      : (cust.phone ? `${phoneLabel}: ${this.compiler.escapeHtml(cust.phone)}` : '');
    const emailVal = mode === 'tokenized'
      ? `${emailLabel}: <span class="vendix-token-pill" data-token="customer.email">&#123;&#123; customer.email &#125;&#125;</span>`
      : (cust.email ? `${emailLabel}: ${this.compiler.escapeHtml(cust.email)}` : '');

    const extraCust = this.renderExtraSectionFields(section, data, mode, [
      'f_cname', 'customer_name', 'f_cnit', 'customer_tax_id',
      'f_caddr', 'customer_address', 'f_cphone', 'customer_phone',
      'f_cemail', 'customer_email',
    ]);

    return `
      <div class="print-section section-customer" data-section-id="sec_customer">
        <div class="section-label">CLIENTE</div>
        ${isNameActive ? `<div class="customer-name" data-element-id="f_cname" data-section-id="sec_customer" data-token="customer.name">${nameVal}</div>` : ''}
        ${isNitActive && nitVal ? `<div class="customer-nit" data-element-id="f_cnit" data-section-id="sec_customer" data-token="customer.tax_id">${nitVal}</div>` : ''}
        ${isAddrActive && addrVal ? `<div class="customer-address" data-element-id="f_caddr" data-section-id="sec_customer" data-token="customer.address">${addrVal}</div>` : ''}
        ${isPhoneActive && phoneVal ? `<div class="customer-phone" data-element-id="f_cphone" data-section-id="sec_customer" data-token="customer.phone">${phoneVal}</div>` : ''}
        ${isEmailActive && emailVal ? `<div class="customer-email" data-element-id="f_cemail" data-section-id="sec_customer" data-token="customer.email">${emailVal}</div>` : ''}
        ${extraCust}
      </div>
    `;
  }

  private renderPartiesSection(section: any, data: StandardPrintDataModel, mode: 'dummy' | 'tokenized' = 'dummy'): string {
    const store = data.store || ({} as any);
    const cust = data.customer || ({} as any);
    const doc = data.document || ({} as any);
    // Catálogo rico: cada fila respeta `section.fields` por `id`. Sin `fields`
    // (plantillas viejas) `isFieldActive` devuelve true y el papel no cambia.
    const showStoreName = this.isFieldActive(section, 'f_name');
    const showStoreNit = this.isFieldActive(section, 'f_nit');
    const showStoreAddr = this.isFieldActive(section, 'f_addr');
    const showStorePhone = this.isFieldActive(section, 'f_phone');
    const showStoreEmail = this.isFieldActive(section, 'f_email');
    const showCustName = this.isFieldActive(section, 'f_cname');
    const showCustNit = this.isFieldActive(section, 'f_cnit');
    const showCustAddr = this.isFieldActive(section, 'f_caddr');
    const showCustEmail = this.isFieldActive(section, 'f_cemail');
    const showDocNum = this.isFieldActive(section, 'f_num');
    const showDocDate = this.isFieldActive(section, 'f_date');
    const showDocState = this.isFieldActive(section, 'f_state');

    return `
      <div class="print-section section-parties-grid" data-section-id="sec_parties">
        <div class="party-col party-issuer">
          <div class="party-title">EMISOR</div>
          ${showStoreName ? `<div class="party-name">${this.compiler.escapeHtml(store.legal_name || store.name)}</div>` : ''}
          ${showStoreNit ? `<div>NIT: ${this.compiler.escapeHtml(store.tax_id || 'N/A')}</div>` : ''}
          ${showStoreAddr ? `<div>${this.compiler.escapeHtml(store.address || '')}</div>` : ''}
          ${showStorePhone ? `<div>Tel: ${this.compiler.escapeHtml(store.phone || '')}</div>` : ''}
          ${showStoreEmail && store.email ? `<div>${this.compiler.escapeHtml(store.email)}</div>` : ''}
        </div>
        <div class="party-col party-client">
          <div class="party-title">CLIENTE / RECEPTOR</div>
          ${showCustName ? `<div class="party-name">${this.compiler.escapeHtml(cust.name || 'Consumidor Final')}</div>` : ''}
          ${showCustNit ? `<div>Doc: ${this.compiler.escapeHtml(cust.tax_id || '222222222222')}</div>` : ''}
          ${showCustAddr ? `<div>${this.compiler.escapeHtml(cust.address || '')}</div>` : ''}
          ${showCustEmail ? `<div>${this.compiler.escapeHtml(cust.email || '')}</div>` : ''}
        </div>
        <div class="party-col party-doc">
          <div class="party-title">DOCUMENTO</div>
          ${showDocNum ? `<div class="doc-num-highlight">#${this.compiler.escapeHtml(doc.number || '')}</div>` : ''}
          ${showDocDate ? `<div>Fecha: ${this.compiler.escapeHtml(doc.date_formatted || doc.date || '')}</div>` : ''}
          ${showDocState ? `<div>Estado: ${this.compiler.escapeHtml(doc.state_label || doc.state || '')}</div>` : ''}
        </div>
      </div>
    `;
  }

  /**
   * T150 — en rollo, ningún número ni título de la tabla se parte: devuelve el
   * estilo de cada columna (ver `fitRollTableColumns`). `null` = hoja, o todo
   * cabe con lo configurado, y la tabla sale como siempre.
   */
  private rollColumnStyles(
    columns: RollTableColumn[],
    descriptionIndex: number,
    definition: PrintFormatDefinition,
    base: { title_pt: number; body_pt: number },
  ): Array<{ width: number; th: string; td: string }> | null {
    const geometry = this.resolveDocumentGeometry(definition.paper);
    if (!geometry.is_roll) return null;
    const fit = fitRollTableColumns(columns, descriptionIndex, {
      content_width_mm: geometry.content_width_mm,
      ...base,
    });
    if (!fit) return null;
    // `!important`: el tamaño propio de la sección (`.vx-sec-size *`) también lo es.
    const size = (pt: number, basePt: number) =>
      pt === basePt ? '' : ` font-size: ${pt}pt !important;`;
    return fit.widths.map((width, i) => ({
      width,
      th: size(fit.title_pt, base.title_pt),
      td: i === descriptionIndex ? '' : size(fit.body_pt, base.body_pt),
    }));
  }

  /** Estilos de una tabla de tres columnas iguales (reembolsos, cuotas, impuestos) en rollo. */
  private rollThirdsStyles(
    titles: string[],
    rows: string[][],
    definition?: PrintFormatDefinition,
    sectionPt?: number,
  ): Array<{ th: string; td: string }> {
    if (!definition) return titles.map(() => ({ th: '', td: '' }));
    const base = definition.styles?.font_size_base_pt || 9;
    const styles = this.rollColumnStyles(
      titles.map((title, i) => ({
        width_percent: 100 / titles.length,
        title: title.toUpperCase(),
        values: i === 0 ? [] : rows.map((row) => row[i]),
      })),
      0,
      definition,
      { title_pt: sectionPt ?? base - 1, body_pt: sectionPt ?? base },
    );
    return titles.map((_, i) =>
      styles
        ? { th: ` width: ${styles[i].width}%;${styles[i].th}`, td: styles[i].td }
        : { th: '', td: '' },
    );
  }

  /** Texto de una celda de la tabla de ítems (todas menos la descripción). */
  private itemCellText(item: StandardPrintDataModel['items'][number], key: string, idx: number): any {
    switch (key) {
      case 'index':
        return item.index || idx + 1;
      case 'variant_sku':
        return item.variant_sku || '';
      case 'quantity':
        return item.quantity_formatted ?? item.quantity;
      case 'dispatched_qty':
        return item.dispatched_qty_formatted ?? item.dispatched_qty ?? '';
      case 'unit_price':
        return item.unit_price_formatted || `$${Number(item.unit_price).toLocaleString('es-CO')}`;
      case 'discount_amount':
        return item.discount_formatted || (item.discount_amount ? `-$${Number(item.discount_amount).toLocaleString('es-CO')}` : '-');
      case 'tax_rate':
        return item.tax_rate !== undefined ? `${item.tax_rate}%` : '-';
      case 'total_price':
        return item.total_price_formatted || `$${Number(item.total_price).toLocaleString('es-CO')}`;
      default:
        // Cantidades logísticas (dispatched_qty) llegan en 0 antes del
        // despacho: `??` preserva el 0 para que pinte "0" en vez de
        // celda vacía (`|| ''` lo borraba y parecía "dato faltante").
        return (item as any)[key] ?? '';
    }
  }

  private renderItemsTableSection(
    section: any,
    definition: PrintFormatDefinition,
    data: StandardPrintDataModel,
    mode: 'dummy' | 'tokenized' = 'dummy',
  ): string {
    const items = data.items || [];
    const configured = (definition.columns || []).filter((c) => c.enabled);
    const sectionPt = this.resolveSectionStyle(section)?.fontSize;
    const basePt = definition.styles?.font_size_base_pt || 9;
    // El SKU es un código, no un monto: puede bajar de renglón como la descripción.
    const wrappable = ['product_name', 'variant_sku'];
    const fitted = this.rollColumnStyles(
      configured.map((col) => ({
        width_percent: col.width_percent,
        title: String(col.label ?? '').toUpperCase(),
        values: wrappable.includes(col.key)
          ? []
          : items.map((item, idx) => String(this.itemCellText(item, col.key, idx) ?? '')),
      })),
      configured.findIndex((c) => c.key === 'product_name'),
      definition,
      { title_pt: sectionPt ?? basePt - 1, body_pt: sectionPt ?? basePt },
    );
    const columns = configured.map((col, i) => ({
      ...col,
      width_percent: fitted?.[i].width ?? col.width_percent,
      th_style: fitted?.[i].th ?? '',
      td_style: fitted?.[i].td ?? '',
    }));

    const theadThs = columns
      .map(
        (col) =>
          `<th data-column-id="${this.compiler.escapeHtml(col.id)}" data-element-id="col_${this.compiler.escapeHtml(col.id)}" style="width: ${col.width_percent}%; text-align: ${col.align}; cursor: pointer;${col.th_style}">${this.compiler.escapeHtml(col.label)}</th>`,
      )
      .join('');

    const showSku = section.show_sku !== false;
    const showVariantAttr = section.show_variant_attributes !== false;
    // Solo la comanda de cocina pinta el empaque por plato.
    const isKitchen = data.document?.is_kitchen_ticket === true;
    // Hotfix G — en la comanda la nota del plato SIEMPRE sale: apagar
    // «mostrar notas» en la plantilla no puede ocultarle al cocinero lo que
    // pidió el cliente.
    const showNotes = isKitchen || section.show_notes !== false;
    const showItemDiscounts = section.show_item_discounts !== false;
    const showItemTaxes = section.show_item_taxes !== false;
    // Con la columna «Total» encendida, el valor ya sale en ella.
    const showKitchenValue =
      definition.show_item_values === true && !configured.some((col) => col.key === 'total_price');

    let tbodyRows = '';
    if (mode === 'tokenized') {
      const tds = columns
        .map((col) => {
          let tokenPill = '';
          switch (col.key) {
            case 'product_name':
              tokenPill = '<span class="vendix-token-pill" data-token="item.product_name">&#123;&#123; item.product_name &#125;&#125;</span>';
              break;
            case 'quantity':
              tokenPill = '<span class="vendix-token-pill" data-token="item.quantity">&#123;&#123; item.quantity &#125;&#125;</span>';
              break;
            case 'unit_price':
              tokenPill = '<span class="vendix-token-pill" data-token="item.unit_price">&#123;&#123; money item.unit_price &#125;&#125;</span>';
              break;
            case 'total_price':
              tokenPill = '<span class="vendix-token-pill" data-token="item.total_price">&#123;&#123; money item.total_price &#125;&#125;</span>';
              break;
            case 'discount_amount':
              tokenPill = '<span class="vendix-token-pill" data-token="item.discount_amount">&#123;&#123; money item.discount_amount &#125;&#125;</span>';
              break;
            case 'tax_rate':
              tokenPill = '<span class="vendix-token-pill" data-token="item.tax_rate">&#123;&#123; item.tax_rate &#125;&#125;%</span>';
              break;
            default:
              tokenPill = `<span class="vendix-token-pill" data-token="item.${this.compiler.escapeHtml(col.key)}">&#123;&#123; item.${this.compiler.escapeHtml(col.key)} &#125;&#125;</span>`;
          }
          return `<td data-column-id="${this.compiler.escapeHtml(col.id)}" data-element-id="col_${this.compiler.escapeHtml(col.id)}" style="text-align: ${col.align};">${tokenPill}</td>`;
        })
        .join('');
      tbodyRows = `<tr>${tds}</tr>`;
    } else {
      if (items.length === 0) {
        tbodyRows = `<tr><td colspan="${columns.length}" class="items-empty">Sin ítems registrados</td></tr>`;
      } else {
        tbodyRows = items
          .map((item, idx) => {
            const tds = columns
              .map((col) => {
                let val: any = '';
                switch (col.key) {
                  case 'index':
                    val = item.index || idx + 1;
                    break;
                  case 'product_name': {
                    let sublines = '';
                    if (showSku && item.variant_sku) {
                      sublines += `<br><small class="item-sub item-sku">SKU: ${this.compiler.escapeHtml(item.variant_sku)}</small>`;
                    }
                    if (showVariantAttr && item.variant_attributes) {
                      sublines += `<br><small class="item-sub item-variants">${this.compiler.escapeHtml(item.variant_attributes)}</small>`;
                    }
                    if (item.package_label) {
                      sublines += `<br><small class="item-sub item-package">${this.compiler.escapeHtml(item.package_label)}</small>`;
                    }
                    if (isKitchen && item.packaging_label) {
                      sublines += `<br><strong class="item-packaging">${this.compiler.escapeHtml(String(item.packaging_label).toUpperCase())}</strong>`;
                    }
                    if (isKitchen) {
                      for (const mod of item.modifiers || []) {
                        sublines += `<br><small class="item-sub item-modifier">${this.compiler.escapeHtml(mod)}</small>`;
                      }
                    }
                    // QUI-994 — adiciones del recibo de venta; su nota sigue a `show_notes`.
                    for (const addon of item.addons || []) {
                      const addonNote = showNotes && addon.note ? ` — ${addon.note}` : '';
                      sublines += `<br><small class="item-sub item-modifier">+ ${this.compiler.escapeHtml(`${addon.name}${addonNote}`)}</small>`;
                    }
                    // QUI-1152 — la cita del servicio, sin el rótulo «Nota:».
                    if (showNotes && item.booking_summary) {
                      sublines += `<br><small class="item-sub item-booking">${this.compiler.escapeHtml(item.booking_summary)}</small>`;
                    }
                    if (showNotes && item.notes) {
                      const cleanNote = stripBookingMarker(item.notes);
                      if (cleanNote) {
                        // Hotfix G — en la comanda la nota se lee grande y en negrita.
                        const noteClass = isKitchen ? 'item-note item-note--kitchen' : 'item-note';
                        sublines += `<br><small class="${noteClass}">Nota: ${this.compiler.escapeHtml(cleanNote)}</small>`;
                      }
                    }
                    if (showItemDiscounts && item.discount_amount && Number(item.discount_amount) > 0) {
                      sublines += `<br><small class="item-sub item-discount">Desc: -${String(item.discount_formatted || `$${Number(item.discount_amount).toLocaleString('es-CO')}`).replace(/^[-−]/, '')}</small>`;
                    }
                    if (showItemTaxes && item.tax_rate !== undefined && Number(item.tax_rate) > 0) {
                      sublines += `<br><small class="item-sub item-tax">${this.resolveTaxCode(item.tax_type)}: ${item.tax_rate}%</small>`;
                    }
                    val = `${this.compiler.escapeHtml(item.product_name)}${sublines}`;
                    // QUI-1506 — a la derecha del nombre, o debajo si no caben juntos.
                    if (showKitchenValue && item.kitchen?.value !== undefined) {
                      val = `<div style="display: flex; flex-wrap: wrap; justify-content: space-between; column-gap: 2mm;"><span>${this.compiler.escapeHtml(item.product_name)}</span><span class="item-value" style="margin-left: auto; white-space: nowrap;">${this.compiler.escapeHtml(item.total_price_formatted)}</span></div>${sublines.replace(/^<br>/, '')}`;
                    }
                    return `<td data-column-id="${this.compiler.escapeHtml(col.id)}" data-element-id="col_${this.compiler.escapeHtml(col.id)}" style="text-align: ${col.align};">${val}</td>`;
                  }
                  default:
                    val = this.itemCellText(item, col.key, idx);
                }
                return `<td data-column-id="${this.compiler.escapeHtml(col.id)}" data-element-id="col_${this.compiler.escapeHtml(col.id)}" style="text-align: ${col.align};${col.td_style}">${this.compiler.escapeHtml(val)}</td>`;
              })
              .join('');

            return `<tr>${tds}</tr>`;
          })
          .join('');
      }
    }

    return `
      <div class="print-section section-items" data-section-id="sec_items">
        <table class="print-table">
          <thead>
            <tr>${theadThs}</tr>
          </thead>
          <tbody>
            ${tbodyRows}
          </tbody>
        </table>
      </div>
    `;
  }

  private renderTotalsSection(section: any, data: StandardPrintDataModel, mode: 'dummy' | 'tokenized' = 'dummy'): string {
    const totals = data.totals || ({} as any);
    const doc = data.document || ({} as any);
    // Catálogo rico: cada fila respeta `section.fields` por `id`. Sin `fields`
    // `isFieldActive` devuelve true y el papel no cambia (paridad).
    const showSub = this.isFieldActive(section, 'f_sub');
    const showDisc = this.isFieldActive(section, 'f_disc');
    const showShip = this.isFieldActive(section, 'f_ship');
    const showTax = this.isFieldActive(section, 'f_tax');
    const showReten = this.isFieldActive(section, 'f_reten');
    const showTip = this.isFieldActive(section, 'f_tip');
    const showTot = this.isFieldActive(section, 'f_tot');
    const showTipSuggested = this.isFieldActive(section, 'f_tip_suggested');
    const showTotalWithTip = this.isFieldActive(section, 'f_total_with_tip');
    const showWords = this.isFieldActive(section, 'f_words');
    const showPaym = this.isFieldActive(section, 'f_paym');
    const showRecv = this.isFieldActive(section, 'f_recv');
    const showChg = this.isFieldActive(section, 'f_chg');

    // C.3 — regla anti-huérfana (§5.3 de design-P2-presentation.md, ADR-07/12):
    // el compositor decide qué filas fiscales salen; la definición sólo puede
    // ocultar por `enabled`, nunca forzar una fila que la base no respalda.
    // R-2: `money_basis` ausente = 'taxable_base'; `prints_vat_breakdown`
    // ausente = false (fail-closed: un papel no se retracta). En `tokenized`
    // (editor) se conserva la conducta vieja para no esconderle campos.
    const isTokenized = mode === 'tokenized';
    const moneyBasis =
      (data as any).money_basis ?? 'taxable_base';
    const taxTotal = Number(totals.tax_total || 0);
    const canShowTax =
      (data as any).prints_vat_breakdown === true && taxTotal > 0;
    const showSubtotal = isTokenized
      ? showSub
      : moneyBasis === 'taxable_base' &&
        showSub &&
        (canShowTax || taxTotal === 0);
    const showTaxRow = isTokenized
      ? showTax
      : moneyBasis === 'taxable_base' && showTax && canShowTax;
    // Nota informativa, fuera de la aritmética y fuera de la tabla.
    const showVatNote =
      !isTokenized && moneyBasis === 'gross' && canShowTax;

    const subVal = mode === 'tokenized'
      ? '<span class="vendix-token-pill" data-token="order.subtotal_amount">&#123;&#123; money order.subtotal_amount &#125;&#125;</span>'
      : this.compiler.escapeHtml(totals.subtotal_formatted || `$${Number(totals.subtotal || 0).toLocaleString('es-CO')}`);

    const discVal = mode === 'tokenized'
      ? '<span class="vendix-token-pill" data-token="order.discount_amount">&#123;&#123; money order.discount_amount &#125;&#125;</span>'
      : `-${this.compiler.escapeHtml(totals.discount_total_formatted || `$${Number(totals.discount_total).toLocaleString('es-CO')}`)}`;

    const taxVal = mode === 'tokenized'
      ? '<span class="vendix-token-pill" data-token="order.tax_amount">&#123;&#123; money order.tax_amount &#125;&#125;</span>'
      : this.compiler.escapeHtml(totals.tax_total_formatted || `$${Number(totals.tax_total).toLocaleString('es-CO')}`);

    // Retención: SIEMPRE con el signo de presentación y SIEMPRE informativa —
    // no resta del total (`invoice-calculator.service.ts`). Sin pastilla de
    // token porque la fila sólo existe cuando el documento trae retención, y
    // sólo la factura fiscal la declara; los otros nueve documentos del
    // dominio no deben ver el elemento en el editor.
    const retenVal = `-${this.compiler.escapeHtml(
      totals.withholding_total_formatted ||
        `$${Number(totals.withholding_total || 0).toLocaleString('es-CO')}`,
    )}`;

    const grandVal = mode === 'tokenized'
      ? '<span class="vendix-token-pill" data-token="order.grand_total">&#123;&#123; money order.grand_total &#125;&#125;</span>'
      : this.compiler.escapeHtml(totals.grand_total_formatted || `$${Number(totals.grand_total || 0).toLocaleString('es-CO')}`);

    const recvVal = mode === 'tokenized'
      ? '<span class="vendix-token-pill" data-token="order.amount_received">&#123;&#123; money order.amount_received &#125;&#125;</span>'
      : this.compiler.escapeHtml(doc.amount_received_formatted || `$${Number(doc.amount_received || totals.grand_total).toLocaleString('es-CO')}`);

    // Lo pagado es lo que suman los cobros. Un documento que no lo declara
    // (facturas y notas) conserva la cifra de siempre.
    const paymVal =
      mode !== 'tokenized' && doc.amount_paid_formatted
        ? this.compiler.escapeHtml(doc.amount_paid_formatted)
        : recvVal;

    const tenderNote =
      mode !== 'tokenized' && doc.cash_tender_note ? ` (${doc.cash_tender_note})` : '';

    const chgVal = mode === 'tokenized'
      ? '<span class="vendix-token-pill" data-token="order.change_due">&#123;&#123; money order.change_due &#125;&#125;</span>'
      : this.compiler.escapeHtml(doc.change_due_formatted || `$${Number(doc.change_due).toLocaleString('es-CO')}`);

    const shipVal = mode === 'tokenized'
      ? '<span class="vendix-token-pill" data-token="order.shipping_total">&#123;&#123; money order.shipping_total &#125;&#125;</span>'
      : this.compiler.escapeHtml(totals.shipping_total_formatted || `$${Number(totals.shipping_total || 0).toLocaleString('es-CO')}`);
    // Propina fuera del TOTAL (factura): ver `totals.tip_outside_total`.
    const tipOutside = mode !== 'tokenized' && totals.tip_outside_total === true;
    const tipVal = mode === 'tokenized'
      ? '<span class="vendix-token-pill" data-token="order.tip_amount">&#123;&#123; money order.tip_amount &#125;&#125;</span>'
      : this.compiler.escapeHtml(totals.tip_amount_formatted || `$${Number(totals.tip_amount || 0).toLocaleString('es-CO')}`);

    // Propina SUGERIDA (informativa): sólo sin propina real cobrada. El TOTAL
    // pasa a "Total sin propina" salvo etiqueta personalizada del usuario.
    const hasSuggestedTip =
      mode !== 'tokenized' &&
      Number(totals.suggested_tip_amount) > 0 &&
      !(Number(totals.tip_amount) > 0);
    const totField = Array.isArray(section?.fields)
      ? section.fields.find((f: any) => f.id === 'f_tot' || f.key === 'f_tot')
      : null;
    const customTotLabel = totField?.custom_label && String(totField.custom_label).trim();
    const totLabel =
      hasSuggestedTip && !customTotLabel
        ? 'Total sin propina'
        : this.getFieldCustomLabel(section, 'f_tot', 'TOTAL');
    const suggestedVal = this.compiler.escapeHtml(
      totals.suggested_tip_amount_formatted ||
        `$${Number(totals.suggested_tip_amount || 0).toLocaleString('es-CO')}`,
    );
    const totalWithTipVal = this.compiler.escapeHtml(
      totals.total_with_suggested_tip_formatted ||
        `$${Number(totals.total_with_suggested_tip || 0).toLocaleString('es-CO')}`,
    );

    return `
      <div class="print-section section-totals" data-section-id="sec_totals">
        <div class="totals-table-wrapper">
          <table class="totals-table">
            ${showSubtotal ? `<tr data-element-id="f_sub" data-section-id="sec_totals" data-token="order.subtotal_amount">
              <td class="total-label">${this.compiler.escapeHtml(this.getFieldCustomLabel(section, 'f_sub', 'Subtotal'))}:</td>
              <td class="total-val">${subVal}</td>
            </tr>` : ''}
            ${showDisc && (mode === 'tokenized' || Number(totals.discount_total) > 0) ? `
            <tr data-element-id="f_disc" data-section-id="sec_totals" data-token="order.discount_amount">
              <td class="total-label">${this.compiler.escapeHtml(this.getFieldCustomLabel(section, 'f_disc', 'Descuento'))}:</td>
              <td class="total-val discount">${discVal}</td>
            </tr>` : ''}
            ${showShip && (mode === 'tokenized' || Number(totals.shipping_total) > 0) ? `
            <tr data-element-id="f_ship" data-section-id="sec_totals" data-token="order.shipping_total">
              <td class="total-label">${this.compiler.escapeHtml(this.getFieldCustomLabel(section, 'f_ship', 'Envío'))}:</td>
              <td class="total-val">${shipVal}</td>
            </tr>` : ''}
            ${showTaxRow && (mode === 'tokenized' || Number(totals.tax_total) > 0) ? `
            <tr data-element-id="f_tax" data-section-id="sec_totals" data-token="order.tax_amount">
              <td class="total-label">${this.compiler.escapeHtml(this.getFieldCustomLabel(section, 'f_tax', isTokenized ? 'Impuestos (IVA)' : this.resolveTaxTotalsLabel(data.taxes)))}:</td>
              <td class="total-val">${taxVal}</td>
            </tr>` : ''}
            ${showReten && Number(totals.withholding_total) > 0 ? `
            <tr data-element-id="f_reten" data-section-id="sec_totals" data-token="order.withholding_amount">
              <td class="total-label">${this.compiler.escapeHtml(this.getFieldCustomLabel(section, 'f_reten', 'Retención'))}:</td>
              <td class="total-val discount">${retenVal}</td>
            </tr>` : ''}
            ${showTip && !tipOutside && (mode === 'tokenized' || Number(totals.tip_amount) > 0) ? `
            <tr data-element-id="f_tip" data-section-id="sec_totals" data-token="order.tip_amount">
              <td class="total-label">${this.compiler.escapeHtml(this.getFieldCustomLabel(section, 'f_tip', 'Propina'))}:</td>
              <td class="total-val">${tipVal}</td>
            </tr>` : ''}
            ${showTot ? `<tr class="grand-total-row" data-element-id="f_tot" data-section-id="sec_totals" data-token="order.grand_total">
              <td class="total-label">${this.compiler.escapeHtml(totLabel)}:</td>
              <td class="total-val grand-total">${grandVal}</td>
            </tr>` : ''}
            ${hasSuggestedTip && showTipSuggested ? `
            <tr data-element-id="f_tip_suggested" data-section-id="sec_totals" data-token="order.suggested_tip_amount">
              <td class="total-label">${this.compiler.escapeHtml((Array.isArray(section?.fields) ? String(section.fields.find((f: any) => f.id === 'f_tip_suggested')?.custom_label || '').trim() : '') || totals.suggested_tip_label || 'Propina sugerida')}:</td>
              <td class="total-val">${suggestedVal}</td>
            </tr>` : ''}
            ${hasSuggestedTip && showTotalWithTip ? `
            <tr data-element-id="f_total_with_tip" data-section-id="sec_totals" data-token="order.total_with_suggested_tip">
              <td class="total-label">${this.compiler.escapeHtml(this.getFieldCustomLabel(section, 'f_total_with_tip', 'Total con propina'))}:</td>
              <td class="total-val">${totalWithTipVal}</td>
            </tr>` : ''}
            ${tipOutside && showTip && Number(totals.tip_amount) > 0 ? `
            <tr data-element-id="f_tip" data-section-id="sec_totals" data-token="order.tip_amount">
              <td class="total-label">${this.compiler.escapeHtml(this.getFieldCustomLabel(section, 'f_tip', 'Propina voluntaria'))}:</td>
              <td class="total-val">${tipVal}</td>
            </tr>
            <tr class="total-paid-row" data-element-id="f_total_paid" data-section-id="sec_totals">
              <td class="total-label">Total pagado:</td>
              <td class="total-val">${this.compiler.escapeHtml(totals.total_paid_formatted || `$${Number(totals.total_paid || 0).toLocaleString('es-CO')}`)}</td>
            </tr>` : ''}
            ${showWords && totals.grand_total_in_words ? `
            <tr class="total-in-words-row" data-element-id="f_words" data-section-id="sec_totals" data-token="order.grand_total_in_words">
              <td class="total-label" colspan="2">${this.compiler.escapeHtml(this.getFieldCustomLabel(section, 'f_words', 'Valor en letras'))}: ${this.compiler.escapeHtml(totals.grand_total_in_words)}</td>
            </tr>` : ''}
            ${showPaym && (mode === 'tokenized' || doc.payment_method) ? `
            <tr class="payment-info-row" data-element-id="f_paym" data-section-id="sec_totals" data-token="order.payment_method">
              <td class="total-label">${this.compiler.escapeHtml(this.getFieldCustomLabel(section, 'f_paym', 'Pago'))} (${mode === 'tokenized' ? 'Método' : this.compiler.escapeHtml(doc.payment_method)}):</td>
              <td class="total-val">${paymVal}</td>
            </tr>` : ''}
            ${showRecv && (mode === 'tokenized' || Number(doc.amount_received) > 0) ? `
            <tr class="payment-info-row" data-element-id="f_recv" data-section-id="sec_totals" data-token="order.amount_received">
              <td class="total-label">${this.compiler.escapeHtml(`${this.getFieldCustomLabel(section, 'f_recv', 'Recibido')}${tenderNote}`)}:</td>
              <td class="total-val">${recvVal}</td>
            </tr>` : ''}
            ${showChg && (mode === 'tokenized' || Number(doc.change_due) > 0) ? `
            <tr class="change-info-row" data-element-id="f_chg" data-section-id="sec_totals" data-token="order.change_due">
              <td class="total-label">${this.compiler.escapeHtml(`${this.getFieldCustomLabel(section, 'f_chg', 'Cambio')}${tenderNote}`)}:</td>
              <td class="total-val">${chgVal}</td>
            </tr>` : ''}
          </table>
        </div>
        ${showVatNote ? `<div class="vat-included-note" data-element-id="f_vat_note" data-section-id="sec_totals">${this.resolveVatNoteLabel(data.taxes)} incluido: ${taxVal}</div>` : ''}
      </div>
    `;
  }

  /**
   * CP-REFUND-FLOW-REDESIGN paso 9b — pintado de la sección Reembolsos/NC en
   * la reimpresión de `pos_sale_ticket` y `sales-order-invoice`.
   *
   * Lee `custom_variables.refunds` (paso 9) y NO toca `totals`, `items` ni
   * `taxes`: los documentos originales son inmutables y el TOTAL impreso
   * arriba queda intacto. Sin líneas reembolsadas devuelve `''` y la salida
   * queda byte-idéntica.
   *
   * Solo reusa clases CSS existentes (`section-label`, `print-table`,
   * `totals-table`, `total-label`, `total-val`, `item-sub`) y cero colores
   * inline: en rollo térmico el bloque `[tirilla-80mm-negro]` no alcanza
   * atributos `style`, así que un color inline viajaría al papel como trama.
   * El neto es derivado (`grand_total − reembolsado`, sin volver a restar lo
   * devuelto de líneas canceladas), igual que en el detalle del paso 8.
   */
  // m6 fix-forward: sin param `mode` — la sección es idéntica en ambos
  // modos (los data-token ya viajan siempre en el HTML).
  private renderRefundsSection(data: StandardPrintDataModel, definition?: PrintFormatDefinition): string {
    const refunds = (data.custom_variables as any)?.refunds as
      | ComposerRefundsSection
      | undefined;
    if (!refunds) return '';
    const lines = Array.isArray(refunds.lines) ? refunds.lines : [];
    // QUI-1300 — un reembolso solo de propina llega sin líneas pero con su
    // encabezado: la sección sale sin la tabla de productos.
    const headers = Array.isArray(refunds.refunds) ? refunds.refunds : [];
    if (lines.length === 0 && headers.length === 0) return '';

    const money = (formatted: unknown, raw: unknown): string =>
      typeof formatted === 'string' && formatted
        ? formatted
        : `$${Number(raw || 0).toLocaleString('es-CO')}`;
    const esc = (v: unknown): string => this.compiler.escapeHtml(v);

    const cells = this.rollThirdsStyles(
      ['Producto', 'Cant. devuelta', 'Monto'],
      lines.map((line) => [
        '',
        String(line.refunded_qty ?? ''),
        money(line.refunded_amount_formatted, line.refunded_amount),
      ]),
      definition,
    );
    const lineRows = lines
      .map((line) => {
        const notes = Array.isArray(line.notes) ? line.notes : [];
        const noteSublines = notes
          .map(
            (n) =>
              `<br><small class="item-sub">NC ${esc(n.invoice_number ?? `#${n.credit_note_id}`)} (${esc(n.status)})</small>`,
          )
          .join('');
        return `<tr data-element-id="rf_line_${line.order_item_id}" data-section-id="sec_refunds" data-token="custom_variables.refunds.lines">
          <td>${esc(line.product_name ?? 'Producto')}${noteSublines}</td>
          <td style="text-align: center;${cells[1].td}">${esc(line.refunded_qty)}</td>
          <td style="text-align: right;${cells[2].td}">${esc(money(line.refunded_amount_formatted, line.refunded_amount))}</td>
        </tr>`;
      })
      .join('');

    const totals = refunds.totals ?? ({} as ComposerRefundsSection['totals']);
    const refundedAmount = Number(totals.refunded_amount || 0);
    const ncCoveredAmount = Number(totals.nc_covered_amount || 0);
    const dataTotals = (data.totals as any) ?? {};
    // En órdenes facturadas con propina fuera del total fiscal (`tip_outside_total`),
    // lo cobrado al cliente es `total_paid` (factura + propina), no `grand_total`.
    const grandTotal =
      dataTotals.tip_outside_total && dataTotals.total_paid != null
        ? Number(dataTotals.total_paid || 0)
        : Number(dataTotals.grand_total || 0);
    const netTotal =
      grandTotal - (refundedAmount - Number(totals.refunded_on_cancelled_amount || 0));
    const netFormatted = `$${netTotal.toLocaleString('es-CO')}`;
    // El total impreso ya trae el descuento: se parte del valor anterior para que
    // «Reembolsado» y «Neto» sumen.
    const beforeRow = totals.discounted_from_total
      ? `<tr data-element-id="rf_before" data-section-id="sec_refunds" data-token="custom_variables.refunds.totals">
            <td class="total-label">Total antes de devoluciones:</td>
            <td class="total-val">${esc(money(undefined, netTotal + refundedAmount))}</td>
          </tr>
          `
      : '';

    const headerLines = headers
      .map((h) => {
        const reason = h.reason ? ` — ${esc(h.reason)}` : '';
        const hasSpanishMeta =
          h.state_label != null || h.refund_method_label != null;
        if (!hasSpanishMeta) {
          return `<div><small class="item-sub" data-element-id="rf_${h.id}" data-section-id="sec_refunds" data-token="custom_variables.refunds.refunds">Reembolso #${esc(h.id)} (${esc(h.state)}): ${esc(money(h.amount_formatted, h.amount))} — ${esc(h.refund_method ?? 'N/A')}${reason}</small></div>`;
        }
        const tipPart =
          Number(h.tip_refund ?? 0) > 0
            ? ` · Propina: ${esc(money(h.tip_refund_formatted, h.tip_refund))}`
            : '';
        const metaParts = [h.date_formatted, h.processed_by]
          .filter((part): part is string => !!part)
          .map((part) => esc(part))
          .join(' · ');
        const metaPart = metaParts ? ` · ${metaParts}` : '';
        return `<div><small class="item-sub" data-element-id="rf_${h.id}" data-section-id="sec_refunds" data-token="custom_variables.refunds.refunds">Reembolso #${esc(h.id)} (${esc(h.state_label ?? h.state)}): ${esc(money(h.amount_formatted, h.amount))} — ${esc(h.refund_method_label ?? h.refund_method ?? 'N/A')}${tipPart}${metaPart}${reason}</small></div>`;
      })
      .join('');

    // QUI-1300 — desglose acumulado (solo si el provider lo pobló; omite filas en 0).
    const hasBreakdownTotals =
      totals.subtotal_refund != null ||
      totals.tax_refund != null ||
      totals.shipping_refund != null ||
      totals.tip_refund != null ||
      totals.order_tip_amount != null;
    const breakdownRows: string[] = [];
    if (hasBreakdownTotals) {
      const sub = Number(totals.subtotal_refund || 0);
      const tax = Number(totals.tax_refund || 0);
      const ship = Number(totals.shipping_refund || 0);
      const tip = Number(totals.tip_refund || 0);
      const orderTip = Number(totals.order_tip_amount || 0);
      if (sub > 0) {
        breakdownRows.push(
          `<tr data-element-id="rf_subtotal" data-section-id="sec_refunds" data-token="custom_variables.refunds.totals">` +
            `<td class="total-label">Productos devueltos:</td>` +
            `<td class="total-val">${esc(money(totals.subtotal_refund_formatted, sub))}</td>` +
          `</tr>`,
        );
      }
      if (tax > 0) {
        breakdownRows.push(
          `<tr data-element-id="rf_tax" data-section-id="sec_refunds" data-token="custom_variables.refunds.totals">` +
            `<td class="total-label">Impuestos devueltos:</td>` +
            `<td class="total-val">${esc(money(totals.tax_refund_formatted, tax))}</td>` +
          `</tr>`,
        );
      }
      if (ship > 0) {
        breakdownRows.push(
          `<tr data-element-id="rf_shipping" data-section-id="sec_refunds" data-token="custom_variables.refunds.totals">` +
            `<td class="total-label">Envío devuelto:</td>` +
            `<td class="total-val">${esc(money(totals.shipping_refund_formatted, ship))}</td>` +
          `</tr>`,
        );
      }
      if (orderTip > 0 && tip < orderTip) {
        breakdownRows.push(
          `<tr data-element-id="rf_tip" data-section-id="sec_refunds" data-token="custom_variables.refunds.totals">` +
            `<td class="total-label">Propina devuelta:</td>` +
            `<td class="total-val">${esc(money(totals.tip_refund_formatted, tip))} de ${esc(money(totals.order_tip_amount_formatted, orderTip))}</td>` +
          `</tr>`,
        );
      } else if (tip > 0) {
        breakdownRows.push(
          `<tr data-element-id="rf_tip" data-section-id="sec_refunds" data-token="custom_variables.refunds.totals">` +
            `<td class="total-label">Propina devuelta:</td>` +
            `<td class="total-val">${esc(money(totals.tip_refund_formatted, tip))}</td>` +
          `</tr>`,
        );
      }
    }

    const interestRow =
      Number(totals.interest_refund || 0) > 0
        ? `
          <tr data-element-id="rf_interest" data-section-id="sec_refunds" data-token="custom_variables.refunds.totals">
            <td class="total-label">Intereses devueltos:</td>
            <td class="total-val">-${esc(money(totals.interest_refund_formatted, totals.interest_refund))}</td>
          </tr>`
        : '';

    // Con líneas la salida es byte-idéntica a la de siempre (fixtures de paridad).
    const productsTable =
      lines.length > 0
        ? `<table class="print-table">
          <thead>
            <tr><th style="text-align: left;${cells[0].th}">Producto</th><th style="text-align: center;${cells[1].th}">Cant. devuelta</th><th style="text-align: right;${cells[2].th}">Monto</th></tr>
          </thead>
          <tbody>${lineRows}</tbody>
        </table>
        `
        : '';

    return `
      <div class="print-section section-refunds" data-section-id="sec_refunds">
        <div class="section-label">REEMBOLSOS</div>
        ${productsTable}${headerLines}
        <table class="totals-table">
          ${breakdownRows.length > 0 ? `${breakdownRows.join('')}\n          ` : ''}${beforeRow}<tr data-element-id="rf_refunded" data-section-id="sec_refunds" data-token="custom_variables.refunds.totals">
            <td class="total-label">Reembolsado:</td>
            <td class="total-val discount">-${esc(money(totals.refunded_amount_formatted, refundedAmount))}</td>
          </tr>
          ${
            ncCoveredAmount > 0
              ? `<tr data-element-id="rf_nc_covered" data-section-id="sec_refunds" data-token="custom_variables.refunds.totals">
            <td class="total-label">Cubierto por NC:</td>
            <td class="total-val">${esc(money(totals.nc_covered_amount_formatted, ncCoveredAmount))}</td>
          </tr>`
              : ''
          }
          <tr data-element-id="rf_net" data-section-id="sec_refunds" data-token="custom_variables.refunds.totals">
            <td class="total-label">Neto:</td>
            <td class="total-val">${esc(netFormatted)}</td>
          </tr>${interestRow}
        </table>
      </div>
    `;
  }

  /**
   * QUI-979 — pintado de la sección Crédito en la reimpresión de
   * `pos_sale_ticket`.
   *
   * Lee `custom_variables.credit` y NO toca `totals`, `items` ni `taxes`: el
   * TOTAL impreso arriba es el de la venta y queda intacto — el «Total del
   * crédito» de esta sección es la obligación (con intereses cuando aplica).
   * Sin la llave `credit` devuelve `''` y la salida queda byte-idéntica.
   *
   * Solo reusa clases CSS existentes (`section-label`, `print-table`,
   * `totals-table`, `total-label`, `total-val`, `item-sub`) y cero colores
   * inline: en rollo térmico el bloque `[tirilla-80mm-negro]` no alcanza
   * atributos `style`, así que un color inline viajaría al papel como trama.
   *
   * Geometría (vendix-print-geometry): sin anchos fijos — la sección hereda
   * el del wrapper `.vx-print-root`; nombres largos con `anywhere`, nunca
   * `overflow: hidden` (corta en silencio).
   */
  private renderCreditSection(data: StandardPrintDataModel, definition?: PrintFormatDefinition): string {
    const credit = (data.custom_variables as any)?.credit as
      | ComposerCreditSection
      | undefined;
    if (!credit) return '';

    const money = (formatted: unknown, raw: unknown): string =>
      typeof formatted === 'string' && formatted
        ? formatted
        : `$${Number(raw || 0).toLocaleString('es-CO')}`;
    const esc = (v: unknown): string => this.compiler.escapeHtml(v);

    const installmentsTotal = Number(credit.installments_total || 0);
    const installmentsPaid = Number(credit.installments_paid || 0);
    const quotaNote =
      installmentsTotal > 0
        ? ` <small class="item-sub">(Cuotas ${esc(installmentsPaid)} de ${esc(installmentsTotal)})</small>`
        : '';

    const last = credit.last_payment;
    const lastLine = last
      ? `<tr data-element-id="cr_last" data-section-id="sec_credit" data-token="custom_variables.credit.last_payment">
            <td class="total-label">Último abono:</td>
            <td class="total-val">${esc(money(last.amount_formatted, last.amount))} <small class="item-sub">${esc(last.date_formatted ?? '')}</small></td>
          </tr>`
      : '';

    const payments = Array.isArray(credit.payments) ? credit.payments : [];
    const historyLines = payments
      .map((p, idx) => {
        const initial = p.is_initial ? ' (inicial)' : '';
        return `<div><small class="item-sub" data-element-id="cr_pay_${idx}" data-section-id="sec_credit" data-token="custom_variables.credit.payments">${esc(p.date_formatted ?? '')} · ${esc(p.method ?? 'Abono')}${esc(initial)}: ${esc(money(p.amount_formatted, p.amount))}</small></div>`;
      })
      .join('');

    const pending = Array.isArray(credit.pending_installments)
      ? credit.pending_installments
      : [];
    const stateLabel = (state: unknown): string =>
      state === 'partial'
        ? ' (parcial)'
        : state === 'overdue'
          ? ' (vencida)'
          : '';
    const cells = this.rollThirdsStyles(
      ['Cuota pendiente', 'Vence', 'Saldo'],
      pending.map((p) => ['', String(p.due_date_formatted ?? ''), money(p.balance_formatted, p.balance)]),
      definition,
    );
    const pendingRows = pending
      .map(
        (p) => `<tr data-element-id="cr_inst_${p.number}" data-section-id="sec_credit" data-token="custom_variables.credit.pending_installments">
          <td>Cuota ${esc(p.number)}${esc(stateLabel(p.state))}</td>
          <td style="text-align: center;${cells[1].td}">${esc(p.due_date_formatted ?? '')}</td>
          <td style="text-align: right;${cells[2].td}">${esc(money(p.balance_formatted, p.balance))}</td>
        </tr>`,
      )
      .join('');
    const pendingTable =
      pendingRows.length > 0
        ? `<table class="print-table">
          <thead>
            <tr><th style="text-align: left;${cells[0].th}">Cuota pendiente</th><th style="text-align: center;${cells[1].th}">Vence</th><th style="text-align: right;${cells[2].th}">Saldo</th></tr>
          </thead>
          <tbody>${pendingRows}</tbody>
        </table>`
        : '';

    return `
      <div class="print-section section-credit" data-section-id="sec_credit">
        <div class="section-label">CRÉDITO</div>
        <table class="totals-table">
          <tr data-element-id="cr_total" data-section-id="sec_credit" data-token="custom_variables.credit">
            <td class="total-label">Total del crédito:</td>
            <td class="total-val">${esc(money(credit.total_formatted, credit.total))}</td>
          </tr>
          <tr data-element-id="cr_paid" data-section-id="sec_credit" data-token="custom_variables.credit">
            <td class="total-label">Abonado:</td>
            <td class="total-val">${esc(money(credit.paid_total_formatted, credit.paid_total))}${quotaNote}</td>
          </tr>
          <tr data-element-id="cr_balance" data-section-id="sec_credit" data-token="custom_variables.credit">
            <td class="total-label">Saldo pendiente:</td>
            <td class="total-val">${esc(money(credit.balance_formatted, credit.balance))}</td>
          </tr>
          ${lastLine}
        </table>
        ${historyLines}
        ${pendingTable}
      </div>
    `;
  }

  /** Bloque aditivo antes de los productos; sin ellos, antes de los totales o del pie. */
  private insertBeforeItems(
    rendered: Array<{ section: any; html: string }>,
    type: string,
    html: string,
  ): void {
    const before = ['items_table', 'totals_summary', 'footer']
      .map((t) => rendered.findIndex((r) => r.section?.type === t))
      .find((idx) => idx >= 0);
    rendered.splice(before ?? rendered.length, 0, { section: { type }, html });
  }

  /**
   * QUI-1536 — «Orden POS: #…» de la factura. No se repite si la tienda ya puso
   * la variable `document.order_reference` en el contenido propio de una sección.
   */
  private renderOrderReference(
    data: StandardPrintDataModel,
    rendered: Array<{ section: any; html: string }>,
  ): string {
    const reference = data.document?.order_reference;
    if (!reference) return '';
    if (rendered.some((r) => /\bdocument\.order_reference\b/.test(r.section?.custom_content ?? ''))) return '';
    return `
      <div class="print-section section-order-reference" data-section-id="sec_order_reference">
        <div class="field-row" data-element-id="f_order_reference" data-section-id="sec_order_reference" data-token="document.order_reference"><span class="field-val">${this.compiler.escapeHtml(reference)}</span></div>
      </div>
    `;
  }

  /**
   * QUI-1526 — bloque ENVÍO: a nombre de quién, dirección, ciudad y teléfono.
   * `rendered` es lo ya compuesto: no se repite lo que dice el bloque del
   * cliente ni los datos que la tienda puso en una sección. Solo reusa clases
   * CSS existentes (el texto largo se ajusta al rollo).
   */
  private renderOrderShippingSection(
    data: StandardPrintDataModel,
    rendered: Array<{ section: any; html: string }>,
  ): string {
    const doc = data.document;
    if (!doc?.shipping_address_line1) return '';
    const esc = (v?: string): string | undefined => (v ? this.compiler.escapeHtml(v) : undefined);
    const shipping = {
      shipping_name: esc(doc.shipping_name),
      shipping_address_line1: esc(doc.shipping_address_line1),
      shipping_address_line2: esc(doc.shipping_address_line2),
      shipping_city: esc(doc.shipping_city),
      shipping_phone: esc(doc.shipping_phone),
    };
    const omitted = new Set(shippingKeysInSections(rendered));
    // Si el bloque del cliente ya trae la dirección, queda solo el teléfono, y
    // únicamente cuando ese bloque no lo muestra (la factura de venta de fábrica).
    const printed = rendered.map((r) => r.html).join('\n');
    if (shippingAddressAlreadyPrinted(shipping, printed)) {
      for (const key of ['shipping_address_line1', 'shipping_address_line2', 'shipping_city']) omitted.add(key);
      if (shipping.shipping_phone && printed.includes(shipping.shipping_phone)) omitted.add('shipping_phone');
    }

    const row = (key: keyof typeof shipping, label: string): string =>
      shipping[key] && !omitted.has(key)
        ? `<div class="field-row" data-element-id="f_${key}" data-section-id="sec_order_shipping" data-token="document.${key}"><span class="field-label">${label}:</span> <span class="field-val">${shipping[key]}</span></div>`
        : '';
    const rows = [
      row('shipping_name', 'Entregar a'),
      row('shipping_address_line1', 'Dirección'),
      row('shipping_address_line2', 'Complemento'),
      row('shipping_city', 'Ciudad'),
      row('shipping_phone', 'Tel'),
    ].filter(Boolean);
    if (rows.length === 0) return '';

    return `
      <div class="print-section section-order-shipping" data-section-id="sec_order_shipping">
        <div class="section-label">DATOS DE ENVÍO</div>
        ${rows.join('\n        ')}
      </div>
    `;
  }

  /**
   * S7 (abono general): pintado de ABONO y SALDO de la venta abonada.
   *
   * Lee `custom_variables.partial_payment` y NO toca `totals`, `items` ni
   * `taxes`: el TOTAL impreso arriba es el de la venta. Sin la llave devuelve
   * `''` y la salida queda byte-idéntica. Solo reusa clases CSS existentes y
   * cero colores inline (ver `renderCreditSection`).
   */
  private renderPartialPaymentSection(data: StandardPrintDataModel): string {
    const partial = (data.custom_variables as any)?.partial_payment as
      | {
          is_partial?: boolean;
          status_label?: string;
          amount_paid: number;
          amount_paid_formatted?: string;
          balance_due: number;
          balance_due_formatted?: string;
        }
      | undefined;
    if (!partial?.is_partial) return '';

    const money = (formatted: unknown, raw: unknown): string =>
      typeof formatted === 'string' && formatted
        ? formatted
        : `$${Number(raw || 0).toLocaleString('es-CO')}`;
    const esc = (v: unknown): string => this.compiler.escapeHtml(v);

    return `
      <div class="print-section section-partial-payment" data-section-id="sec_partial_payment">
        <div class="section-label">${esc(partial.status_label || 'ABONADA')}</div>
        <table class="totals-table">
          <tr data-element-id="pp_paid" data-section-id="sec_partial_payment" data-token="custom_variables.partial_payment.amount_paid_formatted">
            <td class="total-label">ABONO:</td>
            <td class="total-val">${esc(money(partial.amount_paid_formatted, partial.amount_paid))}</td>
          </tr>
          <tr data-element-id="pp_balance" data-section-id="sec_partial_payment" data-token="custom_variables.partial_payment.balance_due_formatted">
            <td class="total-label">SALDO:</td>
            <td class="total-val">${esc(money(partial.balance_due_formatted, partial.balance_due))}</td>
          </tr>
        </table>
      </div>
    `;
  }

  private renderCufeBoxSection(data: StandardPrintDataModel, mode: 'dummy' | 'tokenized' = 'dummy'): string {
    const fiscal = data.fiscal;
    if (mode !== 'tokenized' && !fiscal?.cufe && !fiscal?.cude) return '';
    const codeLabel = fiscal?.cufe ? 'CUFE' : 'CUDE';
    const codeVal = mode === 'tokenized'
      ? '<span class="vendix-token-pill" data-token="fiscal.cufe">&#123;&#123; fiscal.cufe &#125;&#125;</span>'
      : this.compiler.escapeHtml(fiscal?.cufe || fiscal?.cude || '');

    return `
      <div class="print-section section-cufe-box" data-section-id="sec_cufe">
        <div class="cufe-label">${codeLabel}:</div>
        <div class="cufe-value" data-element-id="f_cufe" data-token="fiscal.cufe">${codeVal}</div>
      </div>
    `;
  }

  /**
   * QUI-890 — código corto del tributo (IVA/INC/ICA/…): del `tax_type`
   * tipado; sin tipo = 'IVA' por contrato fiscal (sin tipo, IVA). Ya NO se
   * deriva del nombre: "Impoconsumo 8%" sin tipo imprime "IVA", no
   * "IMPOCONSUMO".
   */
  private resolveTaxCode(taxType?: string): string {
    return (taxType || '').trim().toUpperCase() || 'IVA';
  }

  /**
   * QUI-890 — códigos distintos presentes en el desglose `taxes`. Fila sin
   * tipo = IVA por contrato fiscal (sin tipo, IVA). Vacío = sin filas.
   */
  private resolveTaxCodes(
    taxes: Array<{ tax_type?: string }> | undefined,
  ): string[] {
    const codes = new Set(
      (taxes || []).map((t) => (t?.tax_type || 'iva').trim().toUpperCase()),
    );
    return [...codes];
  }

  /**
   * QUI-890 — etiqueta de la nota de precio bruto ("X incluido"): el código
   * único del desglose o 'IVA' (mixto, vacío o histórico).
   */
  private resolveVatNoteLabel(
    taxes: Array<{ tax_type?: string }> | undefined,
  ): string {
    const codes = this.resolveTaxCodes(taxes);
    return codes.length === 1 ? codes[0] : 'IVA';
  }

  /**
   * QUI-890 — título de la fila de totales: un solo tipo → "Impuestos (INC)";
   * mixto → "Impuestos"; sin filas → default histórico "Impuestos (IVA)".
   */
  private resolveTaxTotalsLabel(
    taxes: Array<{ tax_type?: string }> | undefined,
  ): string {
    if (!taxes || taxes.length === 0) return 'Impuestos (IVA)';
    const codes = this.resolveTaxCodes(taxes);
    if (codes.length === 1) return `Impuestos (${codes[0]})`;
    return 'Impuestos';
  }

  /**
   * F-102 — el modo `tokenized` (editor de formatos) no fabrica datos: cada
   * campo pinta un `vendix-token-pill` ligado a un token real, y para filas
   * repetidas la convención del archivo es UNA fila-plantilla con pills sin
   * importar cuántas filas reales existan (ver `renderItemsTableSection`,
   * que en tokenized ignora `data.items` por completo). Esta sección era la
   * única excepción: inyectaba un tributo concreto —`IVA`, `19%`, base
   * `$100.000`, cuota `$19.000`— como si fuera un dato real, sobre
   * documentos (remisión, ticket de cocina, certificados de retención...)
   * cuyo provider nunca puebla `taxes[]` y cuyo papel real JAMÁS imprime
   * esta sección (el `return ''` de la línea de abajo se lo come siempre en
   * modo real). El comerciante diseñaba el formato viendo una tarifa que el
   * papel no reproduce nunca.
   *
   * El render real (`mode !== 'tokenized'`) no cambia: sigue descartando la
   * sección completa cuando no hay tributos, que es lo correcto para un
   * documento que estructuralmente no los declara. Lo que cambia es que el
   * editor deja de afirmar una tarifa y un importe que nadie calculó.
   */
  private renderTaxBreakdownSection(
    section: PrintSectionDefinition,
    definition: PrintFormatDefinition,
    data: StandardPrintDataModel,
    mode: 'dummy' | 'tokenized' = 'dummy',
  ): string {
    const taxes = data.taxes || [];
    if (mode !== 'tokenized' && taxes.length === 0) return '';

    const amounts = taxes.map((t) => [
      '',
      t.base_formatted || `$${Number(t.base_amount).toLocaleString('es-CO')}`,
      t.tax_formatted || `$${Number(t.tax_amount).toLocaleString('es-CO')}`,
    ]);
    const cells = this.rollThirdsStyles(
      ['Tarifa', 'Base', 'Impuesto'],
      amounts,
      definition,
      this.resolveSectionStyle(section)?.fontSize,
    );

    const rows = mode === 'tokenized'
      ? `<tr>
        <td><span class="vendix-token-pill" data-token="tax.name">&#123;&#123; tax.name &#125;&#125;</span> (<span class="vendix-token-pill" data-token="tax.rate">&#123;&#123; tax.rate &#125;&#125;</span>%)</td>
        <td style="text-align: right;"><span class="vendix-token-pill" data-token="tax.base_amount">&#123;&#123; money tax.base_amount &#125;&#125;</span></td>
        <td style="text-align: right;"><span class="vendix-token-pill" data-token="tax.tax_amount">&#123;&#123; money tax.tax_amount &#125;&#125;</span></td>
      </tr>`
      : taxes
          .map(
            (t, i) => `
      <tr>
        <td>${this.compiler.escapeHtml(t.name)} (${t.rate}%)</td>
        <td style="text-align: right;${cells[1].td}">${this.compiler.escapeHtml(amounts[i][1])}</td>
        <td style="text-align: right;${cells[2].td}">${this.compiler.escapeHtml(amounts[i][2])}</td>
      </tr>`,
          )
          .join('');

    return `
      <div class="print-section section-taxes" data-section-id="sec_taxes">
        <div class="section-label">DISCRIMINACIÓN DE IMPUESTOS</div>
        <table class="tax-breakdown-table">
          <thead>
            <tr><th${cells[0].th ? ` style="${cells[0].th.trim()}"` : ''}>Tarifa</th><th style="text-align: right;${cells[1].th}">Base</th><th style="text-align: right;${cells[2].th}">Impuesto</th></tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    `;
  }

  private renderQrSection(data: StandardPrintDataModel, mode: 'dummy' | 'tokenized' = 'dummy'): string {
    const fiscal = data.fiscal;
    if (mode !== 'tokenized' && !fiscal?.qr_code_png_base64 && !fiscal?.qr_code_content) return '';

    const qrImg = fiscal?.qr_code_png_base64
      ? `<img src="data:image/png;base64,${fiscal.qr_code_png_base64}" alt="QR Fiscal" style="width: min(210px, 100%); max-width: 100%; height: auto; aspect-ratio: 1 / 1; image-rendering: pixelated;" />`
      : `<div class="qr-placeholder"><span class="vendix-token-pill" data-token="fiscal.qr_code">&#123;&#123; QR Fiscal &#125;&#125;</span></div>`;

    return `
      <div class="print-section section-qr-fiscal" data-section-id="sec_qr" style="text-align: center; margin-top: 10px;">
        ${qrImg}
        <div class="qr-caption">Validación DIAN de Documento Electrónico</div>
      </div>
    `;
  }

  private renderSignaturesSection(mode: 'dummy' | 'tokenized' = 'dummy'): string {
    return `
      <div class="print-section section-signatures" data-section-id="sec_signatures" style="display: flex; justify-content: space-between; margin-top: 35px; padding-top: 15px;">
        <div style="width: 45%; border-top: 1px solid #000; text-align: center; font-size: 8pt;">
          Entregado por / Conductor
        </div>
        <div style="width: 45%; border-top: 1px solid #000; text-align: center; font-size: 8pt;">
          Recibido a conformidad (Firma y C.C.)
        </div>
      </div>
    `;
  }

  private renderFooterSection(section: any, data: StandardPrintDataModel, mode: 'dummy' | 'tokenized' = 'dummy'): string {
    const receipts = (data as any).receipts || ({} as any);
    const showMsg = this.isFieldActive(section, 'f_msg');
    const showPowered = this.isFieldActive(section, 'f_powered');
    const msgVal = mode === 'tokenized'
      ? '<span class="vendix-token-pill" data-token="receipts.receipt_footer">&#123;&#123; receipts.receipt_footer &#125;&#125;</span>'
      : (receipts.receipt_footer ? this.compiler.escapeHtml(receipts.receipt_footer) : '¡Gracias por su compra!');
    const poweredVal = mode === 'tokenized'
      ? '<span class="vendix-token-pill" data-token="system.powered_by">&#123;&#123; system.powered_by &#125;&#125;</span>'
      : 'Generado por Vendix';
    // CP-853-fix (paso 2): `f_disclaimer` se excluye del render genérico de
    // `renderExtraSectionFields` porque ya tiene su propio bloque dedicado
    // (`legendLine` abajo); sin este exclude, un formato con `f_disclaimer`
    // en `section.fields` pintaba la leyenda dos veces.
    const extraFooter = this.renderExtraSectionFields(section, data, mode, [
      'f_msg', 'f_powered', 'f_disclaimer',
    ]);

    // Domiciliario del despacho vía gateway: la plantilla maestra
    // dispatch_ticket declara su `sec_footer` de tipo 'footer' (render
    // genérico), así que nunca pasa por `renderDispatchTicketSection`,
    // que es el único que pintaba al courier. Solo el provider
    // dispatch_ticket publica `custom_variables.courier_name`, de modo
    // que ningún otro formato cambia; sin nombre la salida queda
    // idéntica a la histórica.
    const courierRaw = (data.custom_variables as any)?.courier_name;
    const courierName =
      typeof courierRaw === 'string' ? courierRaw.trim() : '';
    const courierHtml =
      mode === 'tokenized'
        ? ' <span class="vendix-token-pill" data-token="custom_variables.courier_name">{{ courier_name }}</span>'
        : courierName
          ? ` ${this.compiler.escapeHtml(courierName)}`
          : '';
    const courierLine =
      mode === 'tokenized' || courierName
        ? `<div class="dt-dispatched-by" data-element-id="f_courier" data-section-id="sec_footer" data-token="custom_variables.courier_name">Despachado por:${courierHtml}</div>`
        : '';
    // QUI-1022 — ruta y placa del transportador (solo dispatch_ticket las
    // publica); sin ruta la salida queda idéntica a la histórica.
    const routeLine = this.renderDispatchRouteLine(data, mode, { requireCourierSignal: true });

    // Leyenda no fiscal fija del tiquete POS (espejo `courier_name`): solo
    // `pos_sale_ticket` publica `document.non_fiscal_disclaimer`, así que
    // ningún otro formato cambia un byte; sin leyenda la salida queda idéntica.
    const legendRaw = (data.document as any)?.non_fiscal_disclaimer;
    const legendText =
      typeof legendRaw === 'string' ? legendRaw.trim() : '';
    const legendHtml =
      mode === 'tokenized'
        ? ' <span class="vendix-token-pill" data-token="document.non_fiscal_disclaimer">{{ non_fiscal_disclaimer }}</span>'
        : legendText
          ? ` ${this.compiler.escapeHtml(legendText)}`
          : '';
    // CP-853-fix (paso 2): la leyenda solo se pinta si `f_disclaimer` sigue
    // activo en la definición (0 ocurrencias cuando el comercio lo deshabilita
    // en el Hub), y como máximo 1 vez (ver exclude de `f_disclaimer` arriba).
    const isDisclaimerActive = this.isFieldActive(section, 'f_disclaimer');
    const legendLine =
      isDisclaimerActive && (mode === 'tokenized' || legendText)
        ? `<div class="footer-disclaimer" data-element-id="f_disclaimer" data-section-id="sec_footer" data-token="document.non_fiscal_disclaimer">${legendHtml}</div>`
        : '';

    // QUI-1015 — política de cancelación del anticipo (pedido programado):
    // solo `pos_sale_ticket` la publica y solo si la tienda la activó; sin
    // texto la salida queda idéntica a la histórica.
    const policyRaw = (data.document as any)?.cancellation_policy_text;
    const policyText = typeof policyRaw === 'string' ? policyRaw.trim() : '';
    const policyLine = policyText
      ? `<div class="footer-cancellation-policy" data-element-id="f_cancellation_policy" data-section-id="sec_footer" data-token="document.cancellation_policy_text">${this.compiler.escapeHtml(policyText)}</div>`
      : '';

    // QUI-1492 — tarjeta de fidelidad: sin dato la salida queda idéntica.
    const loyaltyText = data.document?.loyalty_text;
    const loyaltyLine = loyaltyText
      ? `<div class="footer-msg" data-element-id="f_loyalty" data-section-id="sec_footer" data-token="document.loyalty_text">${this.compiler.escapeHtml(loyaltyText)}</div>`
      : '';

    return `
      <div class="print-section section-footer" data-section-id="sec_footer">
        ${showMsg ? `<div class="footer-msg" data-element-id="f_msg" data-section-id="sec_footer" data-token="receipts.receipt_footer">${msgVal}</div>` : ''}
        ${extraFooter}${loyaltyLine ? `\n        ${loyaltyLine}` : ''}${courierLine ? `\n        ${courierLine}` : ''}${routeLine ? `\n        ${routeLine}` : ''}${policyLine ? `\n        ${policyLine}` : ''}${legendLine ? `\n        ${legendLine}` : ''}
        ${showPowered ? `<div class="powered-by" data-element-id="f_powered" data-section-id="sec_footer" data-token="system.powered_by">${poweredVal}</div>` : ''}
      </div>
    `;
  }

  /**
   * QUI-1022 — "Ruta: <n> · Placa: <p>" del tiquete de despacho, desde
   * `custom_variables.route_number` / `vehicle_plate` (mismo resolvedor que la
   * remisión). Vacío cuando no llega ninguno de los dos: ningún otro formato
   * ni tiquete sin ruta cambia un byte.
   */
  private renderDispatchRouteLine(
    data: StandardPrintDataModel,
    mode: 'dummy' | 'tokenized',
    options: { requireCourierSignal?: boolean } = {},
  ): string {
    const vars = (data.custom_variables as any) || {};
    // En el pie genérico la línea solo puede venir del tiquete: `courier_name`
    // lo publica únicamente él (la remisión usa `shipping_carrier` y la planilla
    // de ruta publica `vehicle_plate`), así que sin esa señal se colaría en el
    // pie de la planilla de ruta.
    if (options.requireCourierSignal && typeof vars.courier_name !== 'string') return '';
    const clean = (v: unknown): string =>
      typeof v === 'string' ? v.trim() : '';
    const route = clean(vars.route_number);
    const plate = clean(vars.vehicle_plate);
    if (!route && !plate) return '';
    const value = (path: string, token: string, raw: string): string =>
      mode === 'tokenized'
        ? `<span class="vendix-token-pill" data-token="custom_variables.${path}">{{ ${token} }}</span>`
        : this.compiler.escapeHtml(raw);
    const parts: string[] = [];
    if (route) parts.push(`Ruta: ${value('route_number', 'route_number', route)}`);
    if (plate) parts.push(`Placa: ${value('vehicle_plate', 'vehicle_plate', plate)}`);
    return `<div class="dt-dispatch-route" data-element-id="f_route" data-section-id="sec_footer" data-token="custom_variables.route_number">${parts.join(' · ')}</div>`;
  }

  /**
   * Variante, caja, adiciones y nota bajo el nombre, con las mismas banderas
   * que la tabla genérica de productos. Sin datos devuelve '' (línea de hoy).
   */
  private renderDispatchItemDetails(
    section: any,
    item: StandardPrintDataModel['items'][number],
  ): string {
    const showNotes = section?.show_notes !== false;
    const lines = [
      section?.show_variant_attributes !== false ? item.variant_attributes : undefined,
      item.package_label,
      ...(item.addons ?? []).map(
        (addon) => `+ ${addon.name}${showNotes && addon.note ? ` — ${addon.note}` : ''}`,
      ),
      showNotes && item.notes ? `Nota: ${item.notes}` : undefined,
    ];
    return lines
      .filter((line): line is string => !!line)
      .map((line) => `<div class="item-sub item-note">${this.compiler.escapeHtml(line)}</div>`)
      .join('');
  }

  private renderDispatchTicketSection(
    section: any,
    data: StandardPrintDataModel,
    mode: 'dummy' | 'tokenized' = 'dummy',
  ): string {
    // Paridad térmica: el SKU se apaga por bandera (`show_sku: false` en la
    // sección), igual que el renderer genérico; ausente = visible.
    const showSku = section?.show_sku !== false;
    const store = data.store || ({} as any);
    const customer = data.customer || ({} as any);
    const doc = data.document || ({} as any);
    const items = data.items || [];

    // `store.logo_url` ya llega firmado desde `dispatch-ticket.provider.ts`
    // (nunca la KEY desnuda de S3). El `text-align: center` inline es
    // redundante con `.section-dispatch-ticket .dt-header { text-align:
    // center }` de más abajo, pero se deja explícito aquí — igual que en
    // `renderHeaderSection` — para no depender silenciosamente de un ancestro
    // que otro cambio de CSS podría mover.
    const logo = store.logo_url
      ? `<div class="dt-logo" style="text-align: center;"><img src="${this.compiler.escapeHtml(store.logo_url)}" alt="Logo" /></div>`
      : '';
    const header = `
      <div class="dt-header">
        ${logo}
        <div class="dt-store-name">${this.compiler.escapeHtml(store.name || 'Vendix')}</div>
        <div class="dt-doc-number">Tiquete #${this.compiler.escapeHtml(String(doc.number || ''))}</div>
        <div class="dt-doc-date">${this.compiler.escapeHtml(doc.date_formatted || doc.date || '')}${doc.time ? ' ' + this.compiler.escapeHtml(doc.time) : ''}</div>
      </div>
    `;

    const customerBlock = `
      <div class="dt-customer">
        <div class="dt-section-label">CLIENTE</div>
        <div class="dt-customer-name">${this.compiler.escapeHtml(customer.name || 'Cliente')}</div>
        ${customer.address_line1 ? `<div class="dt-addr-line">${this.compiler.escapeHtml(customer.address_line1)}</div>` : ''}
        ${customer.address_line2 ? `<div class="dt-addr-line">${this.compiler.escapeHtml(customer.address_line2)}</div>` : ''}
        ${customer.city ? `<div class="dt-addr-city">${this.compiler.escapeHtml(customer.city)}</div>` : ''}
      </div>
    `;

    const itemsTable = items.length === 0
      ? '<div class="dt-empty">Sin productos registrados</div>'
      : `
        <table class="dt-items">
          <thead>
            <tr>
              <th class="col-idx">#</th>
              <th class="col-desc">SKU / Descripción</th>
              <th class="col-qty">Cant. Pedida</th>
              <th class="col-qty">Cant. Despachada</th>
            </tr>
          </thead>
          <tbody>
            ${items
              .map(
                (it) => `
              <tr>
                <td class="col-idx">${this.compiler.escapeHtml(String(it.index ?? ''))}</td>
                <td class="col-desc">
                  ${it.variant_sku && showSku ? `<div class="dt-sku">${this.compiler.escapeHtml(it.variant_sku)}</div>` : ''}
                  <div>${this.compiler.escapeHtml(it.product_name || '')}</div>${this.renderDispatchItemDetails(section, it)}
                </td>
                <td class="col-qty">${this.compiler.escapeHtml(String(it.quantity_formatted ?? it.quantity ?? 0))}</td>
                <td class="col-qty">${this.compiler.escapeHtml(String(it.dispatched_qty_formatted ?? it.dispatched_qty ?? 0))}</td>
              </tr>`,
              )
              .join('')}
          </tbody>
        </table>
      `;

    // Domiciliario de la entrega rápida (plan despacho-rapido-domiciliario):
    // `dispatch-ticket.provider.ts` lo publica en
    // `custom_variables.courier_name` desde la ÚLTIMA remisión no anulada.
    // Sin nombre el footer queda idéntico al histórico (solo la etiqueta).
    const courierRaw = (data.custom_variables as any)?.courier_name;
    const courierName =
      typeof courierRaw === 'string' ? courierRaw.trim() : '';
    const courierHtml =
      mode === 'tokenized'
        ? ' <span class="vendix-token-pill" data-token="custom_variables.courier_name">{{ courier_name }}</span>'
        : courierName
          ? ` ${this.compiler.escapeHtml(courierName)}`
          : '';

    const routeLine = this.renderDispatchRouteLine(data, mode);

    const footer = `
      <div class="dt-footer">
        <div class="dt-dispatched-by">Despachado por:${courierHtml}</div>${routeLine ? `\n        ${routeLine}` : ''}
        <div class="dt-signature"></div>
        <div class="dt-powered">Generado por Vendix</div>
      </div>
    `;

    return `
      <div class="print-section section-dispatch-ticket" data-section-id="sec_dispatch_ticket">
        ${header}
        ${customerBlock}
        ${itemsTable}
        ${footer}
      </div>
    `;
  }

  /**
   * Cuerpo del reporte de cierre de caja (`cash_session_close`). Espejo en
   * backend de `CashSessionReportPrintService.buildBody` (frontend): mismos
   * bloques y textos, con el rediseño (consolidado + desglose de efectivo) y
   * el respaldo legacy cuando el backend no manda esos bloques. NO recalcula:
   * pinta lo que trae `custom_variables.cash_report`.
   *
   * Cada bloque es una tabla (fija por el reset global `table-layout: fixed`)
   * con la etiqueta a la izquierda y el monto en una columna porcentual
   * `nowrap` (`.csr-amt`), de modo que nada excede el ancho imprimible.
   */
  private renderCashSessionReportSection(
    section: any,
    data: StandardPrintDataModel,
  ): string {
    const r = (data.custom_variables as any)?.cash_report;
    if (!r || typeof r !== 'object') return '';
    const esc = (v: unknown): string => this.compiler.escapeHtml(v);
    const sid = section?.id || 'sec_cash_report';
    const symbol: string = r.currency?.symbol || '$';
    const fmt = (n: unknown): string => {
      const v = Number(n ?? 0) || 0;
      const abs = Math.abs(v).toLocaleString('es-CO', {
        minimumFractionDigits: 0,
        maximumFractionDigits: 2,
      });
      return esc(`${v < 0 ? '-' : ''}${symbol}${abs}`);
    };
    const num = (n: unknown): string => esc(String(Number(n ?? 0) || 0));
    // QUI-543: etiquetas compartidas con el reporte «Arqueo de caja».
    const method = (m: string): string => cashMethodLabel(m);
    const outflowLabels: Record<string, string> = {
      refund: 'Reembolso',
      cancellation: 'Anulación',
      withdrawal: 'Retiro',
    };
    const diffLabel = (d: number | null | undefined): string =>
      d == null ? 'Diferencia' : d > 0 ? 'Sobrante' : d < 0 ? 'Faltante' : 'Diferencia';

    const row = (label: string, amount: string, cls = ''): string =>
      `<tr class="${cls}"><td class="csr-label">${esc(label)}</td><td class="csr-amt">${amount}</td></tr>`;
    const table = (rows: string): string =>
      rows ? `<table class="csr-table">${rows}</table>` : '';
    const empty = (text: string): string =>
      `<div class="csr-empty">${esc(text)}</div>`;
    // Mantener alineado con `cashMovementDetail` del frontend
    // (apps/frontend/.../pos/components/cash-session-report.component.ts).
    const joinDetail = (parts: Array<unknown>): string => {
      const seen = new Set<string>();
      const out: string[] = [];
      for (const p of parts) {
        const t = String(p ?? '').trim();
        if (t && !seen.has(t)) {
          seen.add(t);
          out.push(t);
        }
      }
      return out.join(' · ');
    };
    const block = (title: string, inner: string): string =>
      `<div class="csr-title">${esc(title)}</div>${inner}`;

    const s = r.session || {};
    const sl = r.sales_summary ?? r.sales ?? {};
    const hasSplit = sl.product_taxes != null;
    const taxProduct = hasSplit ? Number(sl.product_taxes) : Number(sl.taxes ?? 0);
    const taxShipping = Number(sl.shipping_taxes ?? 0);
    const cancelled = r.sales_summary?.cancelled;

    const sales = table(
      row('Órdenes', num(sl.orders_count)) +
        row('Pagos', num(sl.payments_count)) +
        row('Subtotal', fmt(sl.subtotal)) +
        row('Descuentos', fmt(sl.discounts)) +
        row(hasSplit ? 'Impuestos productos' : 'Impuestos', fmt(taxProduct)) +
        (taxShipping > 0 ? row('Impuesto domicilios', fmt(taxShipping)) : '') +
        row('Envíos', fmt(sl.shipping)) +
        row('Propinas', fmt(sl.tips)) +
        row('Total cobrado', fmt(sl.grand_total), 'csr-strong') +
        row('Ticket promedio', fmt(sl.average_ticket)) +
        (cancelled && cancelled.count > 0
          ? row(
              `${r.reversals ? 'Cobradas y luego anuladas' : 'Canceladas / reembolsadas'} (${cancelled.count})`,
              fmt(cancelled.total),
            )
          : ''),
    );

    const header =
      `<div class="csr-h1">CIERRE DE CAJA</div>` +
      `<div class="csr-meta">${esc(s.register?.name || 'Caja')} · Sesión #${esc(s.id)}</div>` +
      `<div class="csr-meta">Abrió: ${esc(s.opened_by?.name || '—')} · ${esc(s.opened_at_formatted || '')}</div>` +
      `<div class="csr-meta">Cerró: ${esc(s.closed_by?.name || '—')} · ${s.closed_at_formatted ? esc(s.closed_at_formatted) : '—'}</div>` +
      (s.closing_notes ? `<div class="csr-notes">${esc(s.closing_notes)}</div>` : '');

    let top: string;
    if (r.consolidated && r.cash_breakdown) {
      const c = r.consolidated;
      const b = r.cash_breakdown;
      const consolidated =
        (c.rows || [])
          .map((m: any) => {
            const dif = m.difference;
            return (
              table(row(method(m.method), fmt(m.expected), 'csr-strong')) +
              `<div class="csr-empty">Entró ${fmt(m.entered)} · Salió ${fmt(m.exited)}</div>` +
              (m.counted != null
                ? `<div class="csr-empty">Contado ${fmt(m.counted)}${dif != null ? ` · ${esc(diffLabel(dif))} ${fmt(dif)}` : ''}</div>`
                : '')
            );
          })
          .join('') +
        table(row('TOTAL', fmt(c.totals?.expected), 'csr-strong')) +
        `<div class="csr-empty">Entró ${fmt(c.totals?.entered)} · Salió ${fmt(c.totals?.exited)}</div>`;

      const integrity =
        r.integrity && r.integrity.sales_match === false
          ? `<div class="csr-note">${(Array.isArray(r.integrity.notes) && r.integrity.notes.length > 0
              ? r.integrity.notes
              : ['Las ventas no cuadran con los pagos de la sesión.']
            )
              .map((n: string) => esc(n))
              .join('<br>')}</div>`
          : '';

      const lines: Array<{ label: string; amount: number; sign: string }> = [
        { label: 'Base de apertura', amount: b.opening, sign: '+' },
        { label: 'Ventas en efectivo', amount: b.sales, sign: '+' },
        { label: 'Ingresos manuales', amount: b.cash_in, sign: '+' },
        { label: 'Reembolsos', amount: b.refunds, sign: '−' },
        { label: 'Anulaciones / cancelaciones', amount: b.cancellations, sign: '−' },
        { label: 'Retiros', amount: b.withdrawals, sign: '−' },
      ];
      const breakdown = table(
        lines
          .filter((l, i) => i === 0 || Number(l.amount) !== 0)
          .map((l) => row(`${l.sign} ${l.label}`, fmt(l.amount)))
          .join('') +
          row('= Debe tener', fmt(b.expected), 'csr-strong') +
          (b.counted != null ? row('Contado', fmt(b.counted), 'csr-strong') : '') +
          (b.difference != null ? row(diffLabel(b.difference), fmt(b.difference), 'csr-strong') : ''),
      );

      const outflows: any[] = Array.isArray(r.outflows) ? r.outflows : [];
      const outflowsHtml =
        outflows.length > 0
          ? outflows
              .map((o) => {
                const ord = o.order_number ? ` #${o.order_number}` : o.order_id ? ` #${o.order_id}` : '';
                const detail = joinDetail([o.reason, o.reference, o.notes, o.user_name]);
                return (
                  table(
                    row(
                      `${o.at_formatted || ''} ${outflowLabels[o.kind] ?? o.kind}${ord}`.trim(),
                      fmt(o.amount),
                    ),
                  ) +
                  `<div class="csr-empty">${esc(method(o.payment_method))}${detail ? ` · ${esc(detail)}` : ''}</div>`
                );
              })
              .join('')
          : empty('Sin salidas');

      const inflows: any[] = Array.isArray(r.inflows) ? r.inflows : [];
      const inflowsHtml =
        inflows.length > 0
          ? inflows
              .map((i) => {
                const detail = joinDetail([i.reference, i.notes, i.user_name]);
                return (
                  table(
                    row(`${i.at_formatted || ''} Entrada`.trim(), fmt(i.amount)),
                  ) +
                  `<div class="csr-empty">${esc(method(i.payment_method))}${detail ? ` · ${esc(detail)}` : ''}</div>`
                );
              })
              .join('')
          : empty('Sin entradas');

      top =
        block('Lo que debe haber', consolidated) +
        integrity +
        block('Cómo se llega al efectivo', breakdown) +
        block('Entradas de la sesión', inflowsHtml) +
        block('Salidas de la sesión', outflowsHtml) +
        // QUI-1463: informativo, no entra al arqueo.
        (r.transfers
          ? block(
              'Transferencias',
              table(
                row(`Confirmadas (${r.transfers.confirmed.count})`, fmt(r.transfers.confirmed.total)) +
                  row(`Faltan por confirmar (${r.transfers.missing.count})`, fmt(r.transfers.missing.total)),
              ) + '<div class="csr-notes">Así estaban al generar este reporte. Solo ventas de este turno.</div>',
            )
          : '') +
        block('Ventas', sales);
    } else {
      // Respaldo legacy (backend sin consolidado / desglose).
      const pms: any[] = Array.isArray(r.payment_methods) ? r.payment_methods : [];
      const methods =
        pms.length > 0
          ? table(pms.map((m) => row(`${method(m.method)} (${m.count})`, fmt(m.total))).join(''))
          : empty('Sin pagos registrados');
      const cash = r.cash || {};
      const diff = cash.difference;
      const cashHtml = table(
        row('Apertura', fmt(cash.opening)) +
          row('Ventas en efectivo', fmt(cash.cash_sales)) +
          row(`Entradas (${cash.cash_in?.count ?? 0})`, fmt(cash.cash_in?.total)) +
          row(`Salidas (${cash.cash_out?.count ?? 0})`, fmt(cash.cash_out?.total)) +
          row(`Reembolsos en efectivo (${cash.cash_refunds?.count ?? 0})`, fmt(cash.cash_refunds?.total)) +
          row('Esperado', fmt(cash.expected), 'csr-strong') +
          (cash.declared != null ? row('Declarado', fmt(cash.declared), 'csr-strong') : '') +
          (diff != null ? row(diffLabel(diff), fmt(Math.abs(diff)), 'csr-strong') : ''),
      );
      const ret = r.returns;
      const refundsCount = ret?.refunds_count ?? r.refunds?.count ?? 0;
      const refundsTotal = ret?.refunds_total ?? r.refunds?.total ?? 0;
      const refundsTax = ret?.refunds_tax ?? 0;
      const cancelledCount = ret?.payments_cancelled_count ?? r.refunds?.payment_cancellations?.count ?? 0;
      const cancelledTotal = ret?.payments_cancelled_total ?? r.refunds?.payment_cancellations?.total ?? 0;
      const hasReturns =
        refundsCount > 0 || refundsTotal > 0 || refundsTax > 0 || cancelledCount > 0 || cancelledTotal > 0;
      const returnsHtml = hasReturns
        ? block(
            'Devoluciones',
            table(
              row(`Reembolsos (${refundsCount})`, fmt(refundsTotal)) +
                (r.refunds?.by_method || [])
                  .map((m: any) => row(`${method(m.method)} (${m.count})`, fmt(m.total), 'csr-sub'))
                  .join('') +
                row('Impuesto reembolsado', fmt(refundsTax)) +
                row(`Pagos anulados (${cancelledCount})`, fmt(cancelledTotal)),
            ),
          )
        : '';
      const netHtml = r.net
        ? block(
            'Neto',
            table(
              row('Ventas netas', fmt(r.net.net_sales), 'csr-strong') +
                row('Impuesto neto', fmt(r.net.net_taxes)),
            ),
          )
        : '';
      const pc = r.pending_collection;
      const pendingHtml =
        pc && pc.count > 0
          ? `<div class="csr-notes"><b>${esc(
              `${pc.count} ${pc.count === 1 ? 'orden entregada o despachada con saldo por cobrar' : 'órdenes entregadas o despachadas con saldo por cobrar'}: `,
            )}${fmt(pc.total)}</b></div>`
          : '';
      top =
        block('Métodos de pago', methods) +
        block('Efectivo', cashHtml) +
        block('Ventas cobradas', sales) +
        returnsHtml +
        netHtml +
        pendingHtml;
    }

    const d = r.discounts || { orders_with_discount: 0, total: 0, promotions: [], coupons: [], other: { count: 0, total: 0 } };
    const promotions: any[] = d.promotions || [];
    const coupons: any[] = d.coupons || [];
    const discounts =
      table(
        row(`Total (${d.orders_with_discount ?? 0} órdenes)`, fmt(d.total), 'csr-strong') +
          promotions.map((p) => row(`Promoción: ${p.name} (${p.count})`, fmt(p.total), 'csr-sub')).join('') +
          coupons.map((c) => row(`Cupón: ${c.code} (${c.count})`, fmt(c.total), 'csr-sub')).join('') +
          (d.other?.count > 0 ? row(`Otros descuentos (${d.other.count})`, fmt(d.other.total), 'csr-sub') : ''),
      ) +
      (promotions.length === 0 ? empty('Sin promociones') : '') +
      (coupons.length === 0 ? empty('Sin cupones') : '');

    // QUI-1288 — «Productos vendidos» solo llega con la opción de la tienda
    // activa (`products_sold`); sin ella el cierre no cambia. Cantidad y
    // nombre a la izquierda (se parten en 58 mm), monto neto a la derecha.
    const ps = r.products_sold;
    const qty = (n: unknown, unit: unknown): string => {
      const v = Number(n ?? 0) || 0;
      const t = v.toLocaleString('es-CO', { maximumFractionDigits: 3 });
      return unit ? `${t} ${String(unit)}` : t;
    };
    const productsHtml =
      ps && Array.isArray(ps.rows)
        ? block(
            'Productos vendidos',
            ps.rows.length > 0
              ? table(
                  ps.rows
                    .map((p: any) => row(`${qty(p.net_quantity, p.unit)} ${p.name ?? ''}`, fmt(p.net_amount)))
                    .join('') +
                    row('Total productos', fmt(ps.totals?.net_amount), 'csr-strong'),
                )
              : empty('Sin productos vendidos'),
          )
        : '';

    // QUI-1378 — en 0 si no hubo nada cancelado ni devuelto; no llega si
    // no se pudo leer. Mantener alineado con `reversalsSection` del frontend
    // (apps/frontend/.../pos/services/cash-session-report-print.service.ts).
    const rv = r.reversals;
    const reversalRows = (kind: string): string =>
      rv.rows
        .filter((o: any) => o.kind === kind)
        .map(
          (o: any) =>
            table(row(`${o.unexplained > 0 ? '(!) ' : ''}#${o.order_number}`, fmt(o.total))) +
            `<div class="csr-empty">${esc(o.reason || 'Sin motivo')}${o.unexplained > 0 ? ' · Sin explicación' : ''}</div>`,
        )
        .join('');
    const reversalGroup = (label: string, group: any, kind: 'cancellation' | 'refund'): string =>
      group.count > 0
        ? table(
            row(`${label} (${group.count})`, fmt(group.total), 'csr-strong') +
              row('Impuesto', fmt(group.tax), 'csr-sub'),
          ) + (rv.show_detail ? reversalRows(kind) : '')
        : rv.uncertain?.includes(kind)
          ? empty(uncertainNote(kind, rv.refunds_elsewhere))
          : table(row(`${label} (0)`, fmt(0), 'csr-strong'));
    const reversalsHtml = rv
      ? block(
          'Canceladas y devueltas',
          reversalGroup('Canceladas', rv.cancellations, 'cancellation') +
            reversalGroup('Devueltas', rv.refunds, 'refund') +
            (rv.show_detail && rv.more > 0 ? empty(`y ${rv.more} más`) : '') +
            (rv.in_both > 0 ? empty(inBothGroupsNote(rv.in_both)) : '') +
            (rv.unassigned > 0 ? empty(unassignedNote(rv.unassigned)) : '') +
            table(
              (rv.money.cash_out > 0
                ? row('Salió de la caja en efectivo', fmt(rv.money.cash_out))
                : '') +
                (rv.money.other_out > 0
                  ? row('Devuelto por otros medios', fmt(rv.money.other_out))
                  : '') +
                (rv.money.cash_due > 0
                  ? row('Efectivo por salir de caja', fmt(rv.money.cash_due))
                  : '') +
                (rv.money.to_return > 0
                  ? row('Pendiente por devolver', fmt(rv.money.to_return))
                  : '') +
                (rv.money.unrecorded_cash > 0
                  ? row('Efectivo devuelto sin salida de caja registrada', fmt(rv.money.unrecorded_cash))
                  : '') +
                (rv.money.never_entered > 0
                  ? row('Cancelado sin cobrar (nunca entró)', fmt(rv.money.never_entered))
                  : ''),
            ) +
            (rv.unexplained.count > 0
              ? `<div class="csr-note">${esc(
                  `(!) ${rv.unexplained.count} ${rv.unexplained.count === 1 ? 'entregado' : 'entregados'} sin explicación: `,
                )}${fmt(rv.unexplained.total)}</div>`
              : ''),
        )
      : r.reversals_failed
        ? block('Canceladas y devueltas', empty(REVERSALS_FAILED_NOTE))
        : '';

    return `
      <div class="print-section section-cash-session-report" data-section-id="${esc(sid)}">
        ${header}
        ${top}${reversalsHtml}${productsHtml}
        ${block('Descuentos', discounts)}
        <div class="csr-meta csr-printed">Impreso: ${esc(r.printed_at_formatted || '')}</div>
        <div class="csr-sign"><div>Firma cajero</div><div>Firma supervisor</div></div>
      </div>
    `;
  }

  /**
   * C.3 QUI-733 — render propio de la sección `table_info` ("Mesa, Mesero y
   * Turno"). Lee `document.table_number` / `document.waiter_name` del modelo
   * de impresión (los providers ya los pueblan) y los muestra como bloque de
   * texto legible. No depende de `section.fields` — la plantilla la declara
   * sin ninguna key, así que el `default` (renderGenericFieldsSection) la
   * renderizaba como cadena vacía. Maneja campos ausentes: si no hay mesa ni
   * mesero, la sección no emite nada (misma degradación que la genérica).
   */
  private renderTableInfoSection(section: any, data: StandardPrintDataModel, mode: 'dummy' | 'tokenized' = 'dummy'): string {
    const doc = data.document || ({} as any);
    const tableNumber = doc.table_number;
    const waiterName = doc.waiter_name;

    if (mode !== 'tokenized' && doc.is_kitchen_ticket === true) {
      return this.renderKitchenTableInfo(section, doc);
    }

    if (mode !== 'tokenized' && !tableNumber && !waiterName) return '';

    const tableVal = mode === 'tokenized'
      ? '<span class="vendix-token-pill" data-token="document.table_number">&#123;&#123; document.table_number &#125;&#125;</span>'
      : this.compiler.escapeHtml(tableNumber || '');
    const waiterVal = mode === 'tokenized'
      ? '<span class="vendix-token-pill" data-token="document.waiter_name">&#123;&#123; document.waiter_name &#125;&#125;</span>'
      : this.compiler.escapeHtml(waiterName || '');

    const rows = [
      tableNumber || mode === 'tokenized'
        ? `<div class="field-row" data-element-id="f_table" data-section-id="${this.compiler.escapeHtml(section.id || section.type)}" data-token="document.table_number"><span class="field-label">Mesa:</span> <span class="field-val">${tableVal}</span></div>`
        : '',
      waiterName || mode === 'tokenized'
        ? `<div class="field-row" data-element-id="f_waiter" data-section-id="${this.compiler.escapeHtml(section.id || section.type)}" data-token="document.waiter_name"><span class="field-label">Mesero:</span> <span class="field-val">${waiterVal}</span></div>`
        : '',
    ]
      .filter((s) => s.length > 0)
      .join('');

    if (rows.length === 0) return '';
    return `<div class="print-section section-table-info" data-section-id="${this.compiler.escapeHtml(section.id || section.type)}">${rows}</div>`;
  }

  /**
   * `table_info` de la comanda de cocina: Orden #, Comanda #, servicio, mesa,
   * cliente y mesero. Solo pinta las líneas con valor.
   */
  private renderKitchenTableInfo(section: any, doc: any): string {
    const sid = this.compiler.escapeHtml(section.id || section.type);
    const line = (id: string, label: string, val: unknown): string => {
      const text = val === undefined || val === null ? '' : String(val).trim();
      if (!text || text === '0') return '';
      return `<div class="field-row" data-element-id="${id}" data-section-id="${sid}"><span class="field-label">${label}:</span> <span class="field-val">${this.compiler.escapeHtml(text)}</span></div>`;
    };
    const rows = [
      line('f_order_number', 'Orden #', doc.order_number),
      line('f_daily_number', 'Comanda #', doc.daily_number),
      line('f_service', 'Servicio', doc.service_type_label),
      // Si el servicio ya es "Mesa X" la mesa no se repite.
      doc.service_type_label === doc.table_number
        ? ''
        : line('f_table', 'Mesa', doc.table_number),
      line('f_customer', 'Cliente', doc.customer_name),
      line('f_waiter', 'Mesero', doc.waiter_name),
    ].join('');
    if (!rows) return '';
    return `<div class="print-section section-table-info" data-section-id="${sid}">${rows}</div>`;
  }

  /**
   * `custom_notes` — nota al cliente y términos y condiciones, en prosa.
   *
   * La plantilla declara la sección sin `fields` (así la siembra
   * `print-templates.seed.ts` para `quotation`), de modo que sin este render
   * la nota guardada en `quotations.notes` y la letra pequeña de
   * `terms_and_conditions` desaparecían del papel sin error ni log.
   *
   * No usa `field-row` (`Etiqueta: valor` en una línea) como la sección
   * genérica: una nota es un párrafo, puede traer saltos de línea escritos
   * por el vendedor, y en una línea etiquetada se colapsan. De ahí
   * `white-space: pre-wrap` en el cuerpo.
   *
   * Si la plantilla SÍ trae `fields` configurados desde el editor, manda esa
   * configuración y la sección vuelve a la ruta genérica. Y si no hay ningún
   * dato que pintar no emite nada — ni el título — para que una cotización
   * sin nota no saque un recuadro vacío.
   */
  private renderNotesSection(section: any, data: StandardPrintDataModel, mode: 'dummy' | 'tokenized' = 'dummy'): string {
    // Hotfix G — en la comanda la nota de la orden y la de la mesa siempre
    // salen con su rótulo y sus saltos de línea, aunque la plantilla traiga
    // `fields` del editor (la ruta genérica podía omitirlas o aplanarlas).
    // Los demás campos que la tienda configuró en la sección se respetan.
    const isKitchenPrint =
      mode !== 'tokenized' && data.document?.is_kitchen_ticket === true;
    const configuredFields = (section.fields || []) as Array<{ key?: string }>;
    if (configuredFields.length > 0 && !isKitchenPrint) {
      return this.renderGenericFieldsSection(section, data, mode);
    }
    const ownedKeys = new Set(['document.notes', 'document.table_note', 'document.terms_and_conditions']);
    const storeFields = configuredFields.filter((f) => !ownedKeys.has(String(f.key ?? '')));
    const storeFieldsHtml = storeFields.length
      ? this.renderGenericFieldsSection({ ...section, fields: storeFields }, data, mode)
      : '';

    const doc = data.document || ({} as any);
    const notes = doc.notes;
    const terms = doc.terms_and_conditions;
    // Nota informal de la mesa (QUI-898): solo en la comanda de cocina.
    const tableNote =
      mode !== 'tokenized' && doc.is_kitchen_ticket === true ? doc.table_note : undefined;

    if (mode !== 'tokenized' && !notes && !terms && !tableNote) return storeFieldsHtml;

    const blocks: string[] = [];
    const notesLabel =
      mode !== 'tokenized' && doc.is_kitchen_ticket === true
        ? 'Nota de la orden'
        : 'Notas';

    if (notes || mode === 'tokenized') {
      const val = mode === 'tokenized'
        ? '<span class="vendix-token-pill" data-token="document.notes">&#123;&#123; document.notes &#125;&#125;</span>'
        : this.compiler.escapeHtml(notes);
      blocks.push(
        `<div class="notes-block" data-element-id="f_notes" data-token="document.notes"><div class="notes-label">${notesLabel}</div><div class="notes-body">${val}</div></div>`,
      );
    }

    if (tableNote) {
      blocks.push(
        `<div class="notes-block" data-element-id="f_table_note" data-token="document.table_note"><div class="notes-label">Nota de la mesa</div><div class="notes-body">${this.compiler.escapeHtml(tableNote)}</div></div>`,
      );
    }

    if (terms || mode === 'tokenized') {
      const val = mode === 'tokenized'
        ? '<span class="vendix-token-pill" data-token="document.terms_and_conditions">&#123;&#123; document.terms_and_conditions &#125;&#125;</span>'
        : this.compiler.escapeHtml(terms);
      blocks.push(
        `<div class="notes-block" data-element-id="f_terms" data-token="document.terms_and_conditions"><div class="notes-label">Términos y Condiciones</div><div class="notes-body">${val}</div></div>`,
      );
    }

    if (blocks.length === 0) return storeFieldsHtml;

    // El `section.title` de la plantilla NO se pinta aquí: la sembrada se
    // llama "Términos y Condiciones", que es exactamente la etiqueta del
    // segundo bloque, y usarla como encabezado dejaba el título repetido dos
    // veces y rotulaba la nota del cliente como si fuera la letra pequeña.
    // Cada bloque lleva su propia etiqueta, que es lo que el lector necesita.
    return `${storeFieldsHtml}<div class="print-section section-notes" data-section-id="${this.compiler.escapeHtml(section.id || section.type)}">${blocks.join('')}</div>`;
  }

  /**
   * `validity_banner` — vigencia de la oferta y estado del documento.
   *
   * Misma razón de existir que `renderNotesSection`: la plantilla de
   * cotización declara `sec_validity` sin `fields`, y una cotización cuyo
   * papel no dice hasta cuándo valen los precios no es una oferta, es un
   * listado. `valid_until_formatted` lo produce el proveedor (ya en zona
   * horaria de presentación); aquí no se vuelve a formatear ninguna fecha.
   */
  private renderValiditySection(section: any, data: StandardPrintDataModel, mode: 'dummy' | 'tokenized' = 'dummy'): string {
    if ((section.fields || []).length > 0) {
      return this.renderGenericFieldsSection(section, data, mode);
    }

    const doc = data.document || ({} as any);
    const validUntil = doc.valid_until_formatted;
    const stateLabel = doc.state_label;

    if (mode !== 'tokenized' && !validUntil && !stateLabel) return '';

    const rows: string[] = [];

    if (validUntil || mode === 'tokenized') {
      const val = mode === 'tokenized'
        ? '<span class="vendix-token-pill" data-token="document.valid_until_formatted">&#123;&#123; document.valid_until_formatted &#125;&#125;</span>'
        : this.compiler.escapeHtml(validUntil);
      rows.push(
        `<div class="field-row" data-element-id="f_valid_until" data-token="document.valid_until_formatted"><span class="field-label">Oferta válida hasta:</span> <span class="field-val">${val}</span></div>`,
      );
    }

    if (stateLabel || mode === 'tokenized') {
      const val = mode === 'tokenized'
        ? '<span class="vendix-token-pill" data-token="document.state_label">&#123;&#123; document.state_label &#125;&#125;</span>'
        : this.compiler.escapeHtml(stateLabel);
      rows.push(
        `<div class="field-row" data-element-id="f_state" data-token="document.state_label"><span class="field-label">Estado:</span> <span class="field-val">${val}</span></div>`,
      );
    }

    if (rows.length === 0) return '';
    return `<div class="print-section section-validity" data-section-id="${this.compiler.escapeHtml(section.id || section.type)}">${rows.join('')}</div>`;
  }

  /**
   * `shipping_info` — qué remisión es, de quién y para dónde va (QUI-1455).
   *
   * La plantilla de fábrica trae la sección SIN `fields` y salía vacía: el
   * cliente firmaba un papel sin su nombre ni el número. Como en el bloque del
   * cliente, estos datos salen siempre salvo que la tienda apague alguno, y lo
   * que ya imprime otra sección de la plantilla no se repite.
   */
  private renderShippingSection(
    section: any,
    definition: PrintFormatDefinition,
    data: StandardPrintDataModel,
    mode: 'dummy' | 'tokenized' = 'dummy',
  ): string {
    const printed = new Set(
      (definition.sections || []).filter((s) => s.enabled).map((s) => s.type as string),
    );
    const inParties = printed.has('parties_info');
    const fixed = [
      ...(inParties || printed.has('document_info')
        ? []
        : [
            ['f_num', 'document.number', 'Remisión'],
            ['f_date', 'document.date_formatted', 'Fecha'],
          ]),
      ...(inParties || printed.has('customer_info')
        ? []
        : [
            ['f_cname', 'customer.name', 'Cliente'],
            ['f_cnit', 'customer.tax_id', 'NIT / CC'],
            ['f_cphone', 'customer.phone', 'Teléfono'],
            ['f_caddr', 'customer.address', 'Dirección'],
          ]),
      ['f_carrier', 'document.shipping_carrier', 'Transportadora'],
      ['f_tracking', 'document.shipping_tracking_number', 'Guía'],
      ...(printed.has('custom_notes') ? [] : [['f_notes', 'document.notes', 'Notas']]),
    ];
    const configured: any[] = section.fields || [];
    const isConfigured = (id: string, key: string) =>
      configured.some((f) => f.id === id || f.key === key);
    const fields = [
      ...fixed
        .filter(([id, key]) => !isConfigured(id, key))
        .map(([id, key, label]) => ({ id, key, label, enabled: true })),
      ...configured,
    ];
    const rows = this.renderExtraSectionFields({ fields }, data, mode);
    if (!rows) return '';
    return `<div class="print-section section-generic" data-section-id="${this.compiler.escapeHtml(section.id || section.type)}">${rows}</div>`;
  }

  private renderGenericFieldsSection(section: any, data: StandardPrintDataModel, mode: 'dummy' | 'tokenized' = 'dummy'): string {
    const fields = (section.fields || []).filter((f: any) => f.enabled);
    if (fields.length === 0) return '';

    const fieldsHtml = fields
      .map((f: any) => {
        const val = this.compiler.resolvePath(data, f.key);
        if (mode !== 'tokenized' && (val === undefined || val === null)) return '';
        const valHtml = mode === 'tokenized'
          ? `<span class="vendix-token-pill" data-token="${this.compiler.escapeHtml(f.key)}">&#123;&#123; ${this.compiler.escapeHtml(f.key)} &#125;&#125;</span>`
          : this.compiler.escapeHtml(val);
        return `<div class="field-row" data-element-id="${this.compiler.escapeHtml(f.id || f.key)}" data-token="${this.compiler.escapeHtml(f.key)}"><span class="field-label">${this.compiler.escapeHtml(f.label)}:</span> <span class="field-val">${valHtml}</span></div>`;
      })
      .join('');

    return `<div class="print-section section-generic" data-section-id="${this.compiler.escapeHtml(section.id || section.type)}">${fieldsHtml}</div>`;
  }

  /**
   * Geometría efectiva del documento. Delega en el kernel puro; sólo el
   * formato legado 'custom' (que el registro canónico no conoce) se resuelve
   * aquí con sus width/height propios y la misma regla de márgenes.
   */
  private resolveDocumentGeometry(
    paper: PrintFormatDefinition['paper'],
  ): PrintGeometry {
    if (paper.format !== 'custom') return resolvePrintGeometry(paper);
    const isRoll = !!paper.is_roll;
    const w = Number(paper.width_mm) || 80;
    const h = Number(paper.height_mm) || w;
    const landscape = !isRoll && paper.orientation === 'landscape';
    const pw = landscape ? h : w;
    const ph = landscape ? w : h;
    const def = isRoll ? 1.5 : 10;
    // Rollo custom: misma regla que el kernel — imprimible acotado a
    // [ancho - 16, ancho - 4] (por defecto ancho - 8) y lateral nunca menor
    // que (ancho - imprimible) / 2 + ROLL_TEXT_MARGIN_MM. Hoja: mínimo 5 mm por lado.
    const printable = isRoll
      ? Math.min(
          Math.max(Number(paper.printable_width_mm) || w - 8, w - 16),
          w - 4,
        )
      : 0;
    const lateralFloor = isRoll ? Math.ceil(((w - printable) / 2 + ROLL_TEXT_MARGIN_MM) * 100) / 100 : 5;
    const verticalFloor = isRoll ? 0 : 5;
    const side = (v: number | undefined, floor: number) =>
      Math.max(v ?? paper.margin_mm ?? def, floor);
    const margins = {
      top: side(paper.margin_top_mm, verticalFloor),
      right: side(paper.margin_right_mm, lateralFloor),
      bottom: side(paper.margin_bottom_mm, verticalFloor),
      left: side(paper.margin_left_mm, lateralFloor),
    };
    const content = Math.round((pw - margins.left - margins.right) * 100) / 100;
    return {
      is_roll: isRoll,
      format: 'custom',
      page_size: isRoll ? `${w}mm auto` : `${pw}mm ${ph}mm`,
      margins,
      paper_width_mm: pw,
      printable_width_mm: isRoll ? printable : content,
      content_width_mm: content,
    };
  }

  private wrapInHtmlDocument(
    definition: PrintFormatDefinition,
    bodyContent: string,
    fiscal = false,
    kitchenCss = '',
  ): string {
    const paper = definition.paper;
    const styles = definition.styles || {};
    // La térmica de 80mm no imprime color: quema puntos. Un gris o un azul de
    // marca se resuelve como trama y el papel térmico barato se la come, así
    // que en rollo el color de marca deja de tener efecto aunque la plantilla
    // lo traiga configurado — el fallback cae a negro pleno en vez de al
    // "casi negro" #111827 que usan las hojas. El bloque al final de esta
    // hoja de estilos (ver más abajo) es la garantía real; esto es defensa en
    // profundidad para cuando ese bloque no alcanza a una regla (p. ej. si
    // alguien lo retira sin querer).
    const isRoll = this.resolveDocumentGeometry(paper).is_roll;
    const primaryColor = isRoll ? '#000000' : (styles.primary_color || '#111827');
    const bodyTextColor = isRoll ? '#000000' : '#111827';
    // En rollo se ignora styles.font_family aunque la plantilla lo traiga
    // configurado (hoy casi todas traen 'Courier New', Courier, monospace):
    // una monoespaciada de asta fina se rasteriza a puntos discontinuos en
    // el cabezal térmico y se lee peor que una sans de palo grueso. En hoja
    // el comportamiento no cambia: gana styles.font_family si viene, con el
    // mismo fallback de siempre.
    const font = isRoll
      ? 'Arial, Helvetica, sans-serif'
      : (safeFontFamily(styles.font_family) || "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif");
    const fontSize = styles.font_size_base_pt || (isRoll ? 9 : 10);

    // Geometría única (kernel puro): márgenes efectivos, @page size y ancho de
    // contenido explícito. Nada aquí depende del driver de impresión.
    const geometry = this.resolveDocumentGeometry(paper);
    const { margins } = geometry;
    const contentWidth = geometry.content_width_mm;
    const pageSize = geometry.page_size;
    // QUI-1199: with asymmetric side margins the print box already
    // starts at the left margin (the container is as wide as the page content),
    // but a screen preview has no @page margins and `margin: 0 auto` would
    // centre it by (left - right) / 2 mm. Screen only; symmetric margins keep
    // the exact output of before.
    const screenMarginCss =
      margins.left !== margins.right
        ? `\n    @media screen { .print-container { margin: 0 0 0 ${margins.left}mm; } }`
        : '';
    // QUI-1508 — cierre de caja en rollo: `table-layout: auto` y sin recorte. Un
    // valor largo agranda su columna y el nombre baja de renglón; con la tabla
    // fija se salía por la derecha y `overflow: hidden` le quitaba dígitos.
    const sectionCss =
      this.sectionStyleCss(definition) + this.imageSectionCss(definition) + this.watermarkCss(definition, fiscal);

    return `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="utf-8">
  <title></title>
  <style>
    @page {
      size: ${pageSize};
      margin: ${margins.top}mm ${margins.right}mm ${margins.bottom}mm ${margins.left}mm;
    }
    @media print {
      body { -webkit-print-color-adjust: exact; print-color-adjust: exact; background: #fff !important; }
    }
    *, *::before, *::after { box-sizing: border-box; }
    table { table-layout: fixed; width: 100%; max-width: 100%; border-collapse: collapse; }
    td, th, p, div, span, h1, h2, h3, h4, h5, h6, .field-row, dd, dt {
      overflow-wrap: anywhere;
      word-break: normal;
    }
    img, svg, canvas { max-width: 100%; height: auto; }
    pre { white-space: pre-wrap; }
    body {
      font-family: ${font};
      font-size: ${fontSize}pt;
      color: ${bodyTextColor};
      margin: 0;
      padding: 0;
      background: #fff;
      line-height: 1.35;
    }
    .print-container {
      width: ${contentWidth}mm;
      max-width: ${contentWidth}mm;
      box-sizing: border-box;
      margin: 0 auto;
      padding: 0;
    }${screenMarginCss}
    @media print {
      body { padding: 0; }
      .print-container { padding: 0; }
    }${sectionCss}
    .company-block {
      margin-top: 4px;
      font-size: ${fontSize - 1}pt;
      line-height: 1.3;
    }
    .company-block .company-field {
      display: block;
    }
    .company-block .label {
      font-weight: 600;
      color: ${primaryColor};
      margin-right: 4px;
    }
    .company-block .value {
      color: ${bodyTextColor};
    }
    .print-section {
      margin-bottom: 8px;
    }
    /* Nota al cliente y términos (sección custom_notes). El cuerpo conserva
       los saltos de línea que escribió el vendedor: una nota de dos párrafos
       impresa en una sola línea deja de ser legible. En rollo no se pinta
       fondo ni borde de color —la térmica los resuelve como trama— y se marca
       con una línea punteada, igual que el resto de bloques de tirilla. */
    .section-notes {
      ${isRoll ? 'border-top: 1px dashed #000; padding-top: 4px;' : `border-left: 3px solid ${primaryColor}; padding: 6px 0 6px 8px;`}
    }
    .notes-block + .notes-block {
      margin-top: 5px;
    }
    .notes-label {
      font-weight: 600;
      font-size: ${fontSize - 1}pt;
      color: ${primaryColor};
      margin-bottom: 2px;
    }
    .notes-body {
      white-space: pre-wrap;
      line-height: 1.35;
      color: ${bodyTextColor};
    }
    .section-header {
      text-align: ${styles.header_alignment || (isRoll ? 'center' : 'left')};
      border-bottom: ${isRoll ? '1px dashed #000' : `2px solid ${primaryColor}`};
      padding-bottom: 8px;
    }
    .fiscal-header-container {
      ${isRoll ? '' : 'display: flex; justify-content: space-between; align-items: flex-start; gap: 16px;'}
    }
    .fiscal-header-emitter {
      ${isRoll ? 'text-align: center;' : 'flex: 1 1 auto; min-width: 0; text-align: left;'}
    }
    .fiscal-doc-card {
      ${isRoll ? `
        border-top: 1px dashed #000;
        margin-top: 6px;
        padding-top: 4px;
        text-align: center;
      ` : `
        border: 1.5px solid ${primaryColor};
        border-radius: 4px;
        padding: 8px 12px;
        text-align: center;
        min-width: 0;
        max-width: min(280px, 100%);
        background: #fafafa;
      `}
    }
    .fiscal-doc-title {
      font-weight: bold;
      font-size: ${fontSize + 1}pt;
      ${isRoll ? 'color: #000;' : `color: ${primaryColor};`}
      margin-bottom: 4px;
      text-transform: uppercase;
    }
    .fiscal-doc-num {
      font-weight: bold;
      font-size: ${fontSize + 2}pt;
      margin-bottom: 4px;
    }
    .fiscal-doc-date, .fiscal-doc-meta {
      font-size: ${fontSize - 1}pt;
      color: ${isRoll ? '#000' : '#374151'};
      margin-bottom: 2px;
    }
    .fiscal-resolution-text {
      font-size: 7.5pt;
      color: ${isRoll ? '#000' : '#4b5563'};
      margin-top: 4px;
      padding-top: 4px;
      ${isRoll ? 'border-top: 1px dashed #000;' : 'border-top: 1px dashed #d1d5db;'}
      line-height: 1.3;
    }
    .store-name {
      margin: 2px 0;
      font-size: ${fontSize + 3}pt;
      font-weight: bold;
      color: ${primaryColor};
    }
    .doc-number {
      font-weight: bold;
      font-size: ${fontSize + 2}pt;
    }
    .print-table, .tax-breakdown-table {
      width: 100%;
      border-collapse: collapse;
      margin: 6px 0;
    }
    .print-table th, .tax-breakdown-table th {
      border-bottom: 1px solid #111827;
      padding: 4px 2px;
      font-size: ${fontSize - 1}pt;
      text-transform: uppercase;
      overflow-wrap: anywhere;
    }
    .print-table td, .tax-breakdown-table td {
      border-bottom: 1px solid #e5e7eb;
      padding: 4px 2px;
    }
    .totals-table {
      width: ${isRoll ? '100%' : 'min(260px, 100%)'};
      margin-left: auto;
      table-layout: auto;
      border-collapse: collapse;
    }
    .totals-table td {
      padding: 3px 0;
    }
    .total-label { text-align: left; min-width: 0; flex: 1 1 auto; }
    .total-val { white-space: nowrap; }
    .total-val { text-align: right; font-weight: 500; }
    .grand-total { font-weight: bold; font-size: ${fontSize + 2}pt; color: ${primaryColor}; }
    .total-in-words {
      clear: both;
      margin-top: 6px;
      font-size: ${fontSize - 1}pt;
      line-height: 1.35;
      text-align: right;
    }
    .total-in-words-label { text-transform: uppercase; color: #6b7280; }
    .total-in-words-value { font-weight: 600; }
    .section-cufe-box {
      background: #f3f4f6;
      padding: 6px;
      border-radius: 4px;
      font-size: 7.5pt;
      word-break: break-all;
    }
    /* CP-POLLO-ARABE-727 ADR-7 — la sub-línea de variante que emite la tabla de
       ítems (small.item-sub.item-variants). Sin esta regla cae al default de
       <small> (~83%) sobre una base de 9pt en rollo ≈ 7.5pt, el mismo tamaño
       que la letra menuda DIAN. Se la hace legible en el tamaño de la base del
       documento con peso medio. */
    .item-variants {
      font-size: ${fontSize}pt;
      font-weight: 600;
      color: ${primaryColor};
    }
    /* Hotfix G — nota del ítem para cocina (comanda y tickets): conserva los
       saltos de línea que escribió el mesero, parte textos largos sin
       espacios al ancho del papel (la regla global de overflow-wrap) y se lee
       al tamaño de la base, no como letra menuda de <small>. */
    .item-note {
      white-space: pre-line;
      overflow-wrap: anywhere;
    }
    .item-note--kitchen {
      font-size: ${fontSize}pt;
      font-weight: 700;
    }
    /* [tirilla-80mm-negro] — color de las sublíneas de ítem y del placeholder
       de tabla vacía: antes vivían pegados al atributo style del elemento,
       lo que le habría exigido !important al bloque de negro de rollo (ver
       final de esta hoja) para poder alcanzarlos. Sacados a clase, el bloque
       de rollo los gana por cascada sin tocar el atributo style. */
    .item-discount {
      color: #ef4444;
    }
    .item-tax {
      color: #6b7280;
    }
    .items-empty {
      text-align: center;
      padding: 8px;
      color: #888;
    }
    .qr-placeholder {
      display: inline-block;
      width: 100px;
      height: 100px;
      border: 1px dashed #3b82f6;
      line-height: 100px;
      font-size: 10px;
      color: #3b82f6;
    }
    .qr-caption {
      font-size: 8pt;
      color: #666;
      margin-top: 4px;
    }
    .section-footer {
      text-align: center;
      font-size: ${fontSize - 1.5}pt;
      color: #6b7280;
      margin-top: 12px;
      border-top: 1px dashed #e5e7eb;
      padding-top: 6px;
    }
    .section-parties-grid {
      display: flex;
      ${isRoll ? 'flex-direction: column;' : 'flex-wrap: wrap;'}
      justify-content: space-between;
      gap: 12px;
      background: #f9fafb;
      padding: 10px;
      border-radius: 6px;
      font-size: ${fontSize - 0.5}pt;
    }
    .party-col { flex: 1 1 0; min-width: 0; }
    .party-title { font-weight: bold; color: ${primaryColor}; font-size: ${fontSize - 1}pt; margin-bottom: 3px; }
    .section-dispatch-ticket .dt-header {
      text-align: center;
      border-bottom: 1px dashed #000;
      padding-bottom: 4px;
      margin-bottom: 6px;
    }
    .section-dispatch-ticket .dt-logo img {
      max-height: 30mm;
      max-width: 100%;
      display: block;
      margin: 0 auto 2px;
    }
    .section-dispatch-ticket .dt-store-name {
      font-size: 11pt;
      font-weight: bold;
      overflow-wrap: anywhere;
    }
    .section-dispatch-ticket .dt-doc-number,
    .section-dispatch-ticket .dt-doc-date {
      font-size: 8pt;
    }
    .section-dispatch-ticket .dt-customer {
      margin: 6px 0;
      font-size: 8pt;
    }
    .section-dispatch-ticket .dt-section-label {
      font-weight: bold;
      font-size: 7pt;
      letter-spacing: 0.5px;
      border-bottom: 1px solid #000;
      margin-bottom: 2px;
    }
    .section-dispatch-ticket .dt-customer-name {
      font-weight: bold;
      font-size: 9pt;
    }
    .section-dispatch-ticket .dt-addr-line,
    .section-dispatch-ticket .dt-addr-city {
      font-size: 8pt;
    }
    .section-dispatch-ticket table.dt-items {
      width: 100%;
      table-layout: fixed;
      border-collapse: collapse;
      margin-top: 4px;
    }
    .section-dispatch-ticket table.dt-items th,
    .section-dispatch-ticket table.dt-items td {
      border: 1px solid #000;
      padding: 1px 3px;
      font-size: 7.5pt;
      vertical-align: top;
    }
    .section-dispatch-ticket table.dt-items th {
      background: #f0f0f0;
      font-weight: bold;
      text-align: center;
    }
    .section-dispatch-ticket .col-idx { width: 8%; text-align: center; }
    .section-dispatch-ticket .col-desc { width: 54%; text-align: left; }
    .section-dispatch-ticket .col-qty { width: 19%; text-align: center; }
    .section-dispatch-ticket .dt-sku {
      font-size: 7pt;
      color: #444;
    }
    .section-dispatch-ticket .dt-footer {
      margin-top: 10px;
      padding-top: 6px;
      border-top: 1px dashed #000;
      font-size: 7.5pt;
    }
    .section-dispatch-ticket .dt-dispatched-by {
      font-weight: bold;
      margin-bottom: 18px;
    }
    .section-dispatch-ticket .dt-signature {
      display: inline-block;
      width: 90%;
      border-top: 1px solid #000;
      margin-top: 16px;
    }
    .section-dispatch-ticket .dt-powered {
      text-align: center;
      font-size: 7pt;
      color: #6b7280;
      margin-top: 6px;
    }
    .section-dispatch-ticket .dt-empty {
      text-align: center;
      font-size: 8pt;
      color: #6b7280;
      margin: 6px 0;
    }

    /* Reporte de cierre de caja: tablas fijas, monto nowrap en columna % */
    .section-cash-session-report .csr-h1 { font-size: 11pt; font-weight: bold; text-align: center; letter-spacing: 1px; margin: 0 0 2px; }
    .section-cash-session-report .csr-meta { font-size: 7.5pt; text-align: center; margin: 2px 0; }
    .section-cash-session-report .csr-title { font-size: 8pt; font-weight: bold; text-transform: uppercase; margin: 8px 0 2px; padding-top: 4px; border-top: 1px dashed #000; }
    .section-cash-session-report table.csr-table { width: 100%; table-layout: ${isRoll ? 'auto' : 'fixed'}; border-collapse: collapse; margin: 0; }
    .section-cash-session-report table.csr-table td { padding: 1px 0; vertical-align: top; overflow-wrap: anywhere; border: 0; }
    .section-cash-session-report td.csr-amt { width: 40%; text-align: right; white-space: nowrap; ${isRoll ? '' : 'overflow: hidden; '}padding-left: 6px; }
    .section-cash-session-report .csr-sub td.csr-label { padding-left: 8px; }
    .section-cash-session-report .csr-strong td { font-weight: bold; }
    .section-cash-session-report .csr-empty { font-size: 7.5pt; overflow-wrap: anywhere; }
    .section-cash-session-report .csr-note { font-size: 7.5pt; border: 1px solid #000; padding: 2px 4px; margin-top: 4px; overflow-wrap: anywhere; }
    .section-cash-session-report .csr-notes { font-size: 7.5pt; font-style: italic; margin-top: 4px; overflow-wrap: anywhere; }
    .section-cash-session-report .csr-printed { margin-top: 8px; }
    .section-cash-session-report .csr-sign { margin-top: 26px; }
    .section-cash-session-report .csr-sign div { border-top: 1px solid #000; text-align: center; font-size: 7.5pt; margin-top: 26px; padding-top: 2px; }

    /* Token pills and interactive canvas outline styles */
    .vendix-token-pill {
      display: inline-block;
      background: #eff6ff;
      color: #1d4ed8;
      border: 1px dashed #3b82f6;
      border-radius: 4px;
      padding: 1px 5px;
      font-size: 8pt;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-weight: 600;
      white-space: nowrap;
      cursor: pointer;
    }
    .vendix-token-pill:hover {
      background: #dbeafe;
      border-color: #2563eb;
    }
    [data-element-id] {
      position: relative;
      cursor: pointer;
      transition: outline 0.15s ease-in-out, background-color 0.15s ease-in-out;
    }
    [data-element-id]:hover {
      outline: 1.5px dashed #3b82f6 !important;
      outline-offset: 1px;
    }
    ${isRoll ? `
    /* [tirilla-80mm-negro] — Bloque único de negro absoluto para rollo
       térmico, al final de la hoja para ganar por orden de cascada. La
       térmica de 80mm quema puntos: no tiene tonos, así que cualquier gris o
       color de marca que llegue aquí se imprime como trama sucia y el papel
       térmico barato termina de comérsela. Este bloque es el ÚNICO lugar del
       archivo con !important nuevo — a propósito: tiene que ganar sobre
       CUALQUIER regla de arriba, incluida una sección que alguien agregue
       mañana con un gris heredado de un formato de hoja (ver Objetivo
       específico 4 del plan). No compite con ningún atributo style: esos
       ya se sacaron a clases más arriba, así que este !important no se
       esparce por el archivo, vive sólo aquí.
       La jerarquía que antes sostenía el color (nombre de tienda, número de
       documento, gran total, títulos de sección, encabezados de tabla) pasa
       a sostenerla el peso: 700 para esos, 600 para rótulos y sublíneas.
       Los formatos de hoja (carta/A4) no entran a este bloque — is_roll los
       deja fuera y conservan su color de marca intacto. */
    body.print-roll,
    body.print-roll * {
      color: #000 !important;
      background-color: #fff !important;
      border-color: #000 !important;
      /* Base legible por defecto: semibold + sin antialiasing subpixel.
         La térmica de 80mm rasteriza a puntos discontinuos; un peso normal
         (400) se lava y el suavizado subpixel del renderer de Chromium
         agrega grises que el cabezal no reproduce, dejando un trazo sucio.
         Es la BASE, no la última palabra: su especificidad es (0,1,1) y la
         lista de 700 de abajo es (0,2,1), así que la jerarquía sigue ganando
         y los títulos salen en bold. El orden en la hoja NO es lo que
         decide, de modo que esta regla puede vivir antes o después sin
         cambiar el resultado; se deja primero por legibilidad (base
         primero, refinamientos después). */
      font-weight: 600 !important;
      -webkit-font-smoothing: none;
    }
    body.print-roll .store-name,
    body.print-roll .doc-number,
    body.print-roll .grand-total,
    body.print-roll .section-label,
    body.print-roll .party-title,
    body.print-roll .dt-section-label,
    body.print-roll .item-note--kitchen,
    body.print-roll th {
      font-weight: 700 !important;
    }
    /* Esta lista quedó redundante frente al font-weight: 600 !important de
       la regla base de arriba (mismo valor, especificidad (0,2,1) > (0,1,1)
       así que de todas formas ganaría). Se conserva a propósito: nombra
       explícitamente qué elementos el diseño quiere en semibold, así que si
       mañana alguien cambia el peso de la regla base a otro valor, estos
       elementos NO degradan en silencio con él. */
    body.print-roll .field-label,
    body.print-roll .item-sub,
    body.print-roll .total-label,
    body.print-roll .customer-name,
    body.print-roll .dt-customer-name,
    body.print-roll .doc-cashier,
    body.print-roll .doc-terminal,
    body.print-roll .cufe-label,
    body.print-roll .total-in-words-label {
      font-weight: 600 !important;
    }
    ` : ''}${kitchenCss}
  </style>
</head>
<body class="${isRoll ? 'print-roll' : 'print-sheet'}">
  ${bodyContent}
  <script>
    document.addEventListener('click', function(e) {
      var target = e.target;
      var el = target.closest('[data-element-id]');
      var sec = target.closest('[data-section-id]');
      var tokenEl = target.closest('[data-token]');
      if (el || sec || tokenEl) {
        var payload = {
          type: 'VENDIX_PRINT_ELEMENT_CLICKED',
          elementId: el ? el.getAttribute('data-element-id') : null,
          sectionId: sec ? sec.getAttribute('data-section-id') : null,
          token: tokenEl ? tokenEl.getAttribute('data-token') : null,
          columnId: el ? el.getAttribute('data-column-id') : null
        };
        window.parent.postMessage(payload, '*');
      }
    });
  </script>
</body>
</html>`;
  }
}
