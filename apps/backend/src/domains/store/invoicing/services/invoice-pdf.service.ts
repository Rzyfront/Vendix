import {
  ORDER_SHIPPING_SELECT,
  invoiceShippingFields,
} from '../../print-formats/lib/order-shipping-address';
import {
  ORDER_REFERENCE_SELECT,
  invoiceOrderReferenceText,
} from '../../print-formats/lib/order-reference';
import { Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import type { print_format_type_enum } from '@prisma/client';
import { OnEvent } from '@nestjs/event-emitter';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { S3Service } from '../../../../common/services/s3.service';
import { QrService } from '../../../../common/services/qr.service';
import { InvoicePdfBuilder, InvoicePdfData } from './invoice-pdf.builder';
import { resolveAcquirerIdentity } from '../utils/acquirer-identity.resolver';
import {
  PRINT_FORMATS,
  PrintFormat,
} from '../../settings/interfaces/store-settings.interface';
import {
  resolveTenantFiscalIdentity,
  tryResolveTenantFiscalIdentity,
} from '@common/helpers/fiscal-identity.helper';
import { RESOLUTION_PUBLIC_SELECT } from '../utils/technical-key.util';
import { resolveFiscalQualitiesLine } from '../../print-formats/services/fiscal-issuer-identity';
import {
  DEFAULT_STORE_TIMEZONE,
  formatStoreDate,
  resolveStoreTimezone,
} from '../../../../common/utils/store-timezone.util';
import { rntFromSettings } from '../../print-formats/lib/print-rnt';
import {
  PdfPrintDesign,
  PdfPrintDesignResolver,
  withPdfPrintDesign,
} from '../../print-formats/lib/pdf-print-design';
import { resolvePaperDefinition } from '../../print-formats/print-templates/paper-defaults';
import {
  PRINTED_STORE_ADDRESS_WHERE,
  declaresSellingStore,
  formatEstablishmentAddress,
  resolvePrintedSellingAddress,
} from '../utils/establishment-address.util';

/**
 * El PDF no publica la fila de la resolución —devuelve un buffer—, así que esto
 * no cerraba una fuga: cargaba un secreto que nunca usa. Se estrecha igual, por
 * el principio de mínimo privilegio, para que la ClTec no entre en memoria en un
 * camino que no la necesita ni podría usarla.
 *
 * Los siete campos que el PDF sí lee —`resolution_number`, `prefix`,
 * `range_from`, `range_to`, `resolution_date`, `valid_from` y `valid_to`, entre
 * este servicio y `invoice-pdf.builder.ts`— están todos en la lista blanca.
 */
const INVOICE_PDF_INCLUDE = {
  invoice_items: true,
  invoice_taxes: true,
  resolution: { select: RESOLUTION_PUBLIC_SELECT },
  organization: {
    select: {
      id: true,
      name: true,
      legal_name: true,
      tax_id: true,
      phone: true,
      email: true,
      logo_url: true,
      fiscal_scope: true,
      addresses: { take: 1 },
      organization_settings: { select: { settings: true } },
    },
  },
  // The graphic representation must show the issuer that actually signed the
  // XML. Under `fiscal_scope = STORE` that identity lives in the store's
  // `fiscal_data`, not in the organization row, so both are loaded and the
  // scope decides. The store also carries the print format.
  store: {
    select: {
      id: true,
      name: true,
      legal_name: true,
      logo_url: true,
      // Sin `take`: con NIT de la organización se elige la del local que vende.
      addresses: {
        where: PRINTED_STORE_ADDRESS_WHERE,
        orderBy: [{ is_primary: 'desc' }, { id: 'asc' }],
      },
      store_settings: { select: { settings: true } },
    },
  },
  // Propina, envío y código de la orden (informativos en el PDF).
  order: {
    select: { tip_amount: true, ...ORDER_SHIPPING_SELECT, ...ORDER_REFERENCE_SELECT },
  },
  // Factura de cuenta dividida: la propina es la de ESA cuenta, no la de la orden origen.
  financial_account: { select: { tip_amount: true } },
  customer: {
    select: {
      id: true,
      first_name: true,
      last_name: true,
      legal_name: true,
      email: true,
      document_type: true,
      verification_digit: true,
    },
  },
};

/** Un documento soporte y su nota de ajuste no se titulan como factura. */
function supportDocumentLabels(
  invoice_type: string,
): Pick<
  InvoicePdfData,
  'document_title' | 'counterparty_title' | 'document_key_label'
> {
  if (!['support_document', 'support_adjustment_note'].includes(invoice_type)) {
    return {};
  }
  return {
    document_title:
      invoice_type === 'support_document'
        ? 'DOCUMENTO SOPORTE EN ADQUISICIONES A NO OBLIGADOS A FACTURAR'
        : 'NOTA DE AJUSTE AL DOCUMENTO SOPORTE',
    counterparty_title: 'DATOS DEL PROVEEDOR',
    document_key_label: 'CUDS',
  };
}

@Injectable()
export class InvoicePdfService {
  private readonly logger = new Logger(InvoicePdfService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly s3_service: S3Service,
    private readonly event_emitter: EventEmitter2,
    private readonly qr_service: QrService,
    // QUI-1200 P8 — para encontrar `PdfPrintDesignResolver` sin importar
    // `PrintFormatsModule` (este servicio vive en varios módulos).
    @Optional() private readonly module_ref?: ModuleRef,
  ) {}

  /**
   * QUI-1200 P8 (D11) — the print format that prints this invoice
   * (`fiscal_electronic_invoice` or `fiscal_credit_note`) and its design:
   * exact logo, gallery images and watermark. Best effort: no resolver, a
   * debit note or any failure leaves the PDF exactly as it always was.
   */
  private async resolvePrintDesign(
    store_id: number,
    invoice: { id: number; invoice_type: string },
  ): Promise<PdfPrintDesign | undefined> {
    const format_type: print_format_type_enum | null =
      invoice.invoice_type === 'credit_note'
        ? 'fiscal_credit_note'
        : ['sales_invoice', 'export_invoice', 'support_document', 'pos_equivalent_document'].includes(invoice.invoice_type)
          ? 'fiscal_electronic_invoice'
          : null;
    if (!format_type || !this.module_ref) return undefined;
    try {
      const resolver = this.module_ref.get(PdfPrintDesignResolver, { strict: false });
      return await resolver.resolveDocumentPdfPrintDesign(store_id, format_type, invoice.id);
    } catch (error) {
      this.logger.warn(`Invoice PDF ${invoice.id}: print design not applied: ${(error as Error)?.message}`);
      return undefined;
    }
  }

  /**
   * Renders the persisted QR content as a scannable PNG for the graphic
   * representation.
   *
   * SE CODIFICA EL VALOR PERSISTIDO TAL CUAL, sin recomponerlo. `invoices.qr_code`
   * guarda el contenido que se transmitió —las once líneas del Anexo Técnico 1.9
   * §11.7, o una URL suelta en los documentos anteriores a ese cambio— y la
   * representación gráfica debe mostrar eso y no una reconstrucción: un QR armado
   * aquí con otros datos diría de la factura algo distinto de lo que la DIAN
   * validó. `qrcode` codifica el bloque multilínea sin tratamiento especial.
   *
   * Returns `undefined` instead of throwing: the QR is an aid on the paper, not
   * a condition of the invoice's validity, so a rendering failure must never
   * abort an emission that the DIAN already accepted. The builder falls back to
   * printing the catalogue URL as text.
   */
  private async renderVerificationQr(
    qr_content?: string | null,
  ): Promise<Buffer | undefined> {
    if (!qr_content) return undefined;
    try {
      // 320 px keeps the code crisp once pdfkit scales it down to the ~84 pt a
      // thermal roll allows; a 200 px source visibly degrades at that size.
      return await this.qr_service.generateBuffer(qr_content, 320);
    } catch (error) {
      this.logger.warn(
        `No se pudo generar el QR de verificacion: ${(error as Error)?.message}`,
      );
      return undefined;
    }
  }

  /**
   * Generates a PDF for an invoice, uploads to S3, and updates the invoice record.
   */
  async generatePdf(invoice_id: number): Promise<{ key: string; url: string }> {
    const invoice = await this.prisma.invoices.findFirst({
      where: { id: invoice_id },
      include: INVOICE_PDF_INCLUDE,
    });

    if (!invoice) {
      throw new NotFoundException('Invoice not found');
    }

    const org = invoice.organization;
    const store = invoice.store;
    // B17 — `formatDate` mostraba las fechas con los componentes LOCALES del
    // contenedor (`d.getDate()`), no la zona de la tienda.
    const tz = await resolveStoreTimezone(this.prisma, store.id);

    // DOCUMENTO ELECTRÓNICO vs RECIBO INTERNO — decide la severidad del emisor.
    //
    // `dian_status = 'not_applicable'` (el default de la columna) significa que
    // esta factura NO es un documento electrónico: nunca se transmitió, no tiene
    // CUFE y no hay XML firmado con el que el PDF deba cuadrar. Es un recibo
    // interno, y negarle la impresión por falta de municipio DIAN es una
    // regresión sin justificación fiscal.
    //
    // Medido en producción antes de este cambio: de 48 tiendas con `fiscal_data`
    // cargado, UNA tiene municipio fiscal resoluble. Siete tiendas con alcance
    // STORE y facturas ya emitidas —cinco de ellas SIN configuración DIAN, o sea
    // con facturas que no son documentos electrónicos— habrían dejado de poder
    // generar el PDF de facturas que ya existen.
    //
    // Cuando sí hay documento electrónico (pending/accepted/rejected/error), el
    // PDF acompaña un XML firmado y debe declarar lo mismo que él: ahí el
    // estricto es correcto y fallar antes de imprimir un dato fabricado es más
    // barato que imprimirlo. Ver la nota de asimetría en `fiscal-identity.helper.ts`.
    const is_electronic_document = invoice.dian_status !== 'not_applicable';
    const issuer = this.resolveIssuer(
      org,
      store,
      is_electronic_document,
      declaresSellingStore(invoice.invoice_type),
      invoice.xml_document,
    );

    // Optionally download logo
    const logo_url = issuer.logo_url;
    let logo_buffer: Buffer | undefined;
    if (logo_url) {
      try {
        logo_buffer = await this.s3_service.downloadImage(logo_url);
      } catch {
        this.logger.warn('Could not download issuer logo for invoice PDF');
      }
    }

    // Build customer address string from JSON
    const customer_address = this.formatCustomerAddress(
      invoice.customer_address,
    );

    // Build customer name
    const customer = invoice.customer;
    const customer_name =
      invoice.customer_name ||
      (customer
        ? `${customer.first_name} ${customer.last_name}`
        : 'Consumidor Final');

    // Identidad efectiva del adquiriente — MISMA función y MISMA precedencia
    // (ficha → snapshot) que `invoice-flow.service.ts` usa para validar y
    // emitir. Antes el PDF sólo sabía imprimir «NIT/CC» a secas, sin el tipo
    // real ni el DV, e ignoraba el correo persistido en el snapshot cuando la
    // factura no tenía `customer` vinculado.
    const acquirer_identity = resolveAcquirerIdentity({
      snapshot: invoice,
      customer: customer ?? undefined,
    });

    const resolution = invoice.resolution;

    const pdf_data: InvoicePdfData = {
      // Emisor
      company_name: issuer.legal_name,
      company_nit: issuer.nit,
      company_rnt: rntFromSettings(store?.store_settings?.settings) ?? undefined,
      company_address: issuer.address_line,
      company_phone: issuer.phone,
      company_email: issuer.email,
      company_logo_buffer: logo_buffer,
      company_trade_name: issuer.trade_name,
      company_fiscal_qualities: issuer.fiscal_qualities,
      company_tax_responsibilities: issuer.tax_responsibilities,

      // Paper format configured for this store.
      format: this.resolveInvoiceFormat(store),
      // B17 — sello "Documento generado el ..." del pie, en la zona de la tienda.
      tz,

      // Resolucion
      resolution_number: resolution?.resolution_number,
      resolution_date: resolution?.resolution_date
        ? this.formatDate(resolution.resolution_date, tz)
        : undefined,
      resolution_range_from: resolution?.range_from,
      resolution_range_to: resolution?.range_to,
      resolution_prefix: resolution?.prefix,
      resolution_valid_from: resolution?.valid_from
        ? this.formatDate(resolution.valid_from, tz)
        : undefined,
      resolution_valid_to: resolution?.valid_to
        ? this.formatDate(resolution.valid_to, tz)
        : undefined,

      // Cliente
      customer_name,
      customer_tax_id: invoice.customer_tax_id || undefined,
      customer_document_type: acquirer_identity.document_type_literal ?? undefined,
      customer_verification_digit: acquirer_identity.verification_digit ?? undefined,
      customer_address,
      customer_email: acquirer_identity.email ?? undefined,
      ...invoiceShippingFields(invoice),

      // Factura
      invoice_number: invoice.invoice_number,
      invoice_type: invoice.invoice_type,
      order_reference: invoiceOrderReferenceText(invoice),
      ...supportDocumentLabels(invoice.invoice_type),
      issue_date: this.formatDate(invoice.issue_date, tz),
      due_date: invoice.due_date
        ? this.formatDate(invoice.due_date, tz)
        : undefined,
      payment_date: invoice.payment_date
        ? this.formatDate(invoice.payment_date, tz)
        : undefined,
      currency: invoice.currency || 'COP',
      notes: invoice.notes?.trim() || undefined,

      // Pago
      //
      // La representación gráfica tiene que decir lo MISMO que el XML que la
      // acompaña: es el mismo documento fiscal en dos soportes, y un PDF que
      // calla la forma de pago mientras el XML declara crédito deja al cliente
      // sin la única constancia impresa de que la venta fue a plazo.
      //
      // Estas dos asignaciones no existían: el bloque «INFORMACION DE PAGO» del
      // builder nunca recibía dato y por eso jamás se pintaba, aunque las
      // columnas estuvieran pobladas. Se entregan los CÓDIGOS crudos ('1'/'2' y
      // '10'/'48'/…), no etiquetas ya traducidas — traducir es trabajo del
      // builder, que es quien conoce la convención sin acentos del PDF.
      payment_form: invoice.payment_form || undefined,
      payment_method: invoice.payment_means_code || undefined,

      // Items
      items: (invoice.invoice_items || []).map((item: any) => ({
        description: item.description,
        quantity: Number(item.quantity),
        unit_price: Number(item.unit_price),
        discount_amount: Number(item.discount_amount),
        tax_amount: Number(item.tax_amount),
        total_amount: Number(item.total_amount),
        // "Empaque por tarifa" snapshot — tier label + stock units consumed.
        applied_price_tier_name: item.applied_price_tier_name ?? null,
        stock_units_consumed:
          typeof item.stock_units_consumed === 'number'
            ? item.stock_units_consumed
            : null,
        // Serial number(s) snapshot (CSV) for serialized products (QUI-431).
        serial_numbers_snapshot: item.serial_numbers_snapshot ?? null,
      })),

      // Taxes
      taxes: (invoice.invoice_taxes || []).map((tax: any) => ({
        tax_name: tax.tax_name,
        tax_rate: Number(tax.tax_rate),
        taxable_amount: Number(tax.taxable_amount),
        tax_amount: Number(tax.tax_amount),
      })),

      // Totals
      subtotal_amount: Number(invoice.subtotal_amount),
      discount_amount: Number(invoice.discount_amount),
      tax_amount: Number(invoice.tax_amount),
      withholding_amount: Number(invoice.withholding_amount),
      total_amount: Number(invoice.total_amount),
      // Propina voluntaria de la orden origen: solo facturas de venta.
      tip_amount:
        (invoice.invoice_type === 'sales_invoice' ||
          invoice.invoice_type === 'pos_equivalent_document') &&
        (invoice.financial_account || invoice.order)
          ? Number((invoice.financial_account ?? invoice.order)!.tip_amount) || 0
          : 0,

      // DIAN
      cufe: invoice.cufe || undefined,
      qr_code: invoice.qr_code || undefined,
      qr_code_buffer: await this.renderVerificationQr(invoice.qr_code),
    };

    // QUI-1200 P8 — logo exacto, imágenes y contramarca del formato de
    // impresión de la tienda (en rollo, en escala de grises).
    const print_design = await this.resolvePrintDesign(store.id, invoice);
    const pdf_buffer = await InvoicePdfBuilder.generate(
      await withPdfPrintDesign(
        pdf_data,
        print_design,
        resolvePaperDefinition(pdf_data.format).is_roll,
      ),
    );

    // Upload to S3
    const s3_key = `stores/${invoice.store_id}/invoices/${invoice.id}/invoice-${invoice.invoice_number}.pdf`;
    await this.s3_service.uploadFile(pdf_buffer, s3_key, 'application/pdf');

    // Persist S3 key on the invoice
    await this.prisma.invoices.update({
      where: { id: invoice_id },
      data: { pdf_url: s3_key },
    });

    const url = await this.s3_service.getPresignedUrl(s3_key);

    this.logger.log(
      `PDF generated for invoice #${invoice.invoice_number} (${s3_key})`,
    );

    return { key: s3_key, url };
  }

  /**
   * Renders a sample invoice in the requested format so the merchant can see how
   * their paper choice looks before saving it.
   *
   * Deliberately built from fabricated document data — never from a real sale and
   * never through the invoice pipeline — so previewing cannot consume resolution
   * numbering, hit the DIAN, or persist anything. The issuer block IS real,
   * because the point of the preview is checking that the store's own legal data
   * fits the chosen format.
   */
  async previewPdf(format: PrintFormat): Promise<Buffer> {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;
    const organization_id = context?.organization_id;

    const store = store_id
      ? await this.prisma.withoutScope().stores.findFirst({
          where: { id: store_id },
          select: {
            id: true,
            name: true,
            legal_name: true,
            logo_url: true,
            addresses: {
              where: PRINTED_STORE_ADDRESS_WHERE,
              orderBy: [{ is_primary: 'desc' }, { id: 'asc' }],
            },
            store_settings: { select: { settings: true } },
          },
        })
      : null;

    const org = organization_id
      ? await this.prisma.withoutScope().organizations.findFirst({
          where: { id: organization_id },
          select: {
            id: true,
            name: true,
            legal_name: true,
            tax_id: true,
            phone: true,
            email: true,
            logo_url: true,
            fiscal_scope: true,
            addresses: { take: 1 },
            organization_settings: { select: { settings: true } },
          },
        })
      : null;

    // Vista previa de plantilla, no emisión: identidad incompleta debe RENDERIZAR
    // con los huecos visibles, no lanzar. Ver `resolveIssuer`.
    const issuer = this.resolveIssuer(org, store, false);

    let logo_buffer: Buffer | undefined;
    if (issuer.logo_url) {
      try {
        logo_buffer = await this.s3_service.downloadImage(issuer.logo_url);
      } catch {
        this.logger.warn('Could not download issuer logo for PDF preview');
      }
    }

    const today = this.formatDate(new Date());
    const sample_qr_url =
      'https://catalogo-vpfe.dian.gov.co/document/searchqr?documentkey=MUESTRA';

    return InvoicePdfBuilder.generate({
      company_name: issuer.legal_name,
      company_nit: issuer.nit,
      company_rnt: rntFromSettings(store?.store_settings?.settings) ?? undefined,
      company_address: issuer.address_line,
      company_phone: issuer.phone,
      company_email: issuer.email,
      company_logo_buffer: logo_buffer,
      company_trade_name: issuer.trade_name,
      company_fiscal_qualities: issuer.fiscal_qualities,
      company_tax_responsibilities: issuer.tax_responsibilities,

      format,

      resolution_number: '00000000000',
      resolution_date: today,
      resolution_prefix: 'MUESTRA',
      resolution_range_from: 1,
      resolution_range_to: 1000,
      resolution_valid_from: today,
      resolution_valid_to: today,

      customer_name: 'CLIENTE DE MUESTRA S.A.S.',
      customer_tax_id: '900000000-0',
      customer_address: 'Direccion del cliente',
      customer_email: 'cliente@ejemplo.com',

      invoice_number: 'MUESTRA-0001',
      invoice_type: 'invoice',
      issue_date: today,
      currency: 'COP',
      notes: 'Documento de muestra: no corresponde a una venta real.',

      items: [
        {
          description: 'Producto de ejemplo con nombre largo para ver el ajuste',
          quantity: 2,
          unit_price: 50000,
          discount_amount: 5000,
          tax_amount: 18050,
          total_amount: 113050,
        },
        {
          description: 'Servicio de ejemplo',
          quantity: 1,
          unit_price: 120000,
          discount_amount: 0,
          tax_amount: 22800,
          total_amount: 142800,
        },
      ],
      taxes: [
        {
          tax_name: 'IVA',
          tax_rate: 19,
          taxable_amount: 215000,
          tax_amount: 40850,
        },
      ],
      subtotal_amount: 220000,
      discount_amount: 5000,
      tax_amount: 40850,
      withholding_amount: 0,
      total_amount: 255850,

      cufe: 'MUESTRA0000000000000000000000000000000000000000000000000000000000000000000000000000',
      qr_code: sample_qr_url,
      // The preview exists so the merchant can judge their paper choice, and the
      // QR is the block most likely to be too tight on a roll — a preview that
      // omits it would hide exactly what needs judging.
      qr_code_buffer: await this.renderVerificationQr(sample_qr_url),
      // Los MISMOS códigos DIAN que trae una factura real ('1' contado, '10'
      // efectivo), no las etiquetas ya traducidas que había antes ('cash',
      // 'Efectivo'). La muestra existe para que el comerciante juzgue su papel:
      // si le alimenta un dominio que ninguna factura usa, deja de ejercitar la
      // traducción del builder y una etiqueta rota se vería bien en la muestra
      // y mal en la factura.
      payment_form: '1',
      payment_method: '10',
    });
  }

  /**
   * Gets the PDF URL for an invoice. Generates lazily if not yet created.
   */
  async getPdf(invoice_id: number): Promise<string> {
    const invoice = await this.prisma.invoices.findFirst({
      where: { id: invoice_id },
      select: { id: true, pdf_url: true },
    });

    if (!invoice) {
      throw new NotFoundException('Invoice not found');
    }

    // If PDF already exists, return a fresh signed URL
    if (invoice.pdf_url) {
      return this.s3_service.getPresignedUrl(invoice.pdf_url);
    }

    // Generate on demand
    const result = await this.generatePdf(invoice_id);
    return result.url;
  }

  /**
   * Automatically generates invoice PDF when an invoice is accepted.
   */
  @OnEvent('invoice.accepted')
  async onInvoiceAccepted(payload: { invoice_id: number }): Promise<void> {
    try {
      const result = await this.generatePdf(payload.invoice_id);
      this.logger.log(
        `Auto-generated PDF for accepted invoice #${payload.invoice_id}`,
      );

      // Emit event so downstream listeners (e.g. email) know the PDF is ready
      this.event_emitter.emit('invoice.pdf.generated', {
        invoice_id: payload.invoice_id,
        pdf_key: result.key,
      });
    } catch (error) {
      this.logger.error(
        `Failed to auto-generate PDF for invoice #${payload.invoice_id}: ${error.message}`,
      );
    }
  }

  /**
   * Automatically generates invoice PDF when an invoice is sent to DIAN.
   * This ensures PDF is available even before acceptance.
   */
  @OnEvent('invoice.sent')
  async onInvoiceSent(payload: { invoice_id: number }): Promise<void> {
    try {
      // Only generate if not already generated
      const invoice = await this.prisma.invoices.findFirst({
        where: { id: payload.invoice_id },
        select: { id: true, pdf_url: true },
      });

      if (invoice && !invoice.pdf_url) {
        await this.generatePdf(payload.invoice_id);
        this.logger.log(
          `Auto-generated PDF for sent invoice #${payload.invoice_id}`,
        );
      }
    } catch (error) {
      this.logger.error(
        `Failed to auto-generate PDF for invoice #${payload.invoice_id}: ${error.message}`,
      );
    }
  }

  // ─── Private Helpers ─────────────────────────────────────────────

  /**
   * Legal identity of whoever issues this invoice. Pasa por el resolvedor único
   * (`resolveTenantFiscalIdentity`) — el mismo que consumen `dian-direct` y
   * `dian-test` — para que la razón social y el NIT impresos en el PDF sean
   * exactamente los que firmó el XML. Antes esta función duplicaba la cascada
   * y podía imprimir un NIT rancio o 'N/A' si `fiscal_data` no estaba cargado,
   * además de leer `nit_dv` directamente del JSON (que es una columna derivada).
   *
   * `strict` distingue los tres casos, y la distinción NO es cosmética:
   *
   * - `generatePdf` de un DOCUMENTO ELECTRÓNICO (`dian_status !== 'not_applicable'`)
   *   → `strict: true`. El PDF acompaña un XML firmado y debe declarar lo mismo
   *   que él; fallar antes de imprimir un dato fabricado es más barato.
   * - `generatePdf` de un RECIBO INTERNO (`dian_status = 'not_applicable'`, el
   *   default) → `strict: false`. No hay XML, no hay CUFE, no hay nada con lo que
   *   cuadrar: negar el recibo por falta de municipio DIAN es una regresión sin
   *   justificación fiscal.
   * - `previewPdf` → `strict: false`. Vista previa de la PLANTILLA en
   *   configuración: no consume numeración, no toca la DIAN, no persiste nada, y
   *   existe justamente para que el comerciante compruebe si sus datos legales
   *   caben en el formato. Con el resolvedor estricto, el tenant que aún no ha
   *   cargado su identidad fiscal —el que más necesita esta pantalla— recibía
   *   «No hay municipio DIAN para el NIT …» en vez de la vista previa.
   *
   * Ver la nota de asimetría lectura/emisión en `fiscal-identity.helper.ts`.
   */
  private resolveIssuer(
    org: any,
    store: any,
    strict = true,
    /** QUI-1451 · `false` en documento soporte: es una compra, no una venta. */
    selling_store_address = true,
    signed_xml?: string | null,
  ) {
    const scope: string = org?.fiscal_scope ?? 'STORE';
    const scoped_settings =
      scope === 'STORE'
        ? store?.store_settings?.settings
        : org?.organization_settings?.settings;
    // `settings` is a Prisma Json column, untyped at runtime.
    const fiscal = ((scoped_settings as any)?.fiscal_data ?? null) as
      | Record<string, unknown>
      | null;

    const owner = scope === 'STORE' ? store : org;
    const address = owner?.addresses?.[0] ?? org?.addresses?.[0];

    // El resolvedor es la ÚNICA fuente en los dos modos: ambos deciden las mismas
    // precedencias y solo difieren ante un campo obligatorio ausente.
    const source = {
      nit: org?.tax_id || store?.tax_id || '',
      fiscal_data: fiscal,
      entity: org
        ? { legal_name: org.legal_name, name: org.name }
        : null,
      organization: org
        ? {
            legal_name: org.legal_name,
            name: org.name,
            email: org.email,
            phone: org.phone,
            document_type: org.document_type,
            person_type: org.person_type,
          }
        : null,
      address: address
        ? {
            address_line1: address.address_line1,
            city: address.city,
            state_province: address.state_province,
            municipality_code: address.municipality_code,
            postal_code: address.postal_code,
            phone_number: address.phone_number,
          }
        : null,
      email: org?.email,
    };

    const identity = strict
      ? resolveTenantFiscalIdentity(source)
      : tryResolveTenantFiscalIdentity(source).identity;

    // QUI-1451 · NIT único de la organización: la dirección impresa es la de la
    // tienda que vende, la misma que declara el documento firmado.
    const selling =
      selling_store_address && scope === 'ORGANIZATION'
        ? resolvePrintedSellingAddress(signed_xml, store?.addresses)
        : null;
    const address_line = selling
      ? (formatEstablishmentAddress(selling) ?? undefined)
      : identity.fiscal_address && (identity.city || identity.department)
        ? [identity.fiscal_address, identity.city, identity.department]
            .filter(Boolean)
            .join(', ')
        : identity.fiscal_address || undefined;

    const nit = identity.nit
      ? identity.nit_dv
        ? `${identity.nit}-${identity.nit_dv}`
        : identity.nit
      : 'N/A';

    return {
      legal_name: identity.legal_name,
      nit,
      trade_name: owner?.name || undefined,
      address_line,
      phone: identity.phone,
      email: identity.email || org?.email || undefined,
      logo_url: store?.logo_url || org?.logo_url || undefined,
      // Num. 12 art. 11 Res. 000165/2023 — NO el régimen. Esta lectura directa
      // de `tax_regime` ignoraba las responsabilidades del RUT y ya había
      // divergido de la del gateway HTML: el mismo emisor imprimía una etiqueta
      // distinta según la superficie. Hoy ambas llaman a la MISMA función.
      fiscal_qualities: resolveFiscalQualitiesLine(
        identity.tax_responsibilities,
      ),
      tax_responsibilities: identity.tax_responsibilities,
    };
  }

  /**
   * Paper format for the graphic representation. Always the store's setting —
   * printing is a per-store concern even when the fiscal identity is the
   * organization's. Falls back to `letter`, the historical hardcoded layout.
   */
  private resolveInvoiceFormat(store: any): PrintFormat {
    const receipts = (store?.store_settings?.settings as any)?.receipts;
    const format = receipts?.invoice_format;
    return PRINT_FORMATS.includes(format) ? format : 'letter';
  }

  /**
   * Formats a Date as DD/MM/YYYY in the store's timezone (B17).
   *
   * Used to read `d.getDate()`/`getMonth()`/`getFullYear()` — the
   * CONTAINER's local components, not the store's. `resolveStoreTimezone`
   * defaults to `DEFAULT_STORE_TIMEZONE` when no `tz` is passed (the
   * `previewPdf()` sample path has no invoice/store to resolve one from).
   */
  private formatDate(date: Date, tz?: string): string {
    return formatStoreDate(new Date(date), tz ?? DEFAULT_STORE_TIMEZONE);
  }

  /** Extracts a displayable address from the customer_address JSON field. */
  private formatCustomerAddress(address: any): string | undefined {
    if (!address) return undefined;

    if (typeof address === 'string') return address;

    if (typeof address === 'object') {
      const parts: string[] = [];
      if (address.address_line1) parts.push(address.address_line1);
      if (address.address_line2) parts.push(address.address_line2);
      if (address.city) parts.push(address.city);
      if (address.state) parts.push(address.state);
      if (address.state_province) parts.push(address.state_province);
      if (address.country) parts.push(address.country);
      return parts.length > 0 ? parts.join(', ') : undefined;
    }

    return undefined;
  }
}
