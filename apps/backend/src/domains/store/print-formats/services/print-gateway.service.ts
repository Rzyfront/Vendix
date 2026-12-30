import { Injectable, Logger, Optional } from '@nestjs/common';
import { isAlwaysActiveFormat } from '../lib/always-active-formats';
import { print_format_type_enum } from '@prisma/client';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { DocumentDataProviderRegistry } from '../providers/document-data-provider.registry';
import { PrintLayoutComposerService } from './print-layout-composer.service';
import { FISCAL_FORMATS, PrintFiscalValidatorService } from './print-fiscal-validator.service';
// ADR-15 §4 (unificación remisión-gateway) — el gateway ya no inyecta
// `FiscalInvoicePdfRenderService` directo: consulta este registro, que
// también sirve `dispatch_note` con un motor distinto sin que el gateway
// necesite conocer esa distinción. `FiscalInvoicePdfRenderService` sigue
// siendo el renderizador registrado para los dos formatos fiscales — sin
// tocar ese archivo — así que su comportamiento no cambia.
import { DocumentPdfRendererRegistry } from '../providers/document-pdf-renderer.registry';
// [print-editor-dsk P2.2] — Single render path service. Wraps the
// composer's HTML with explicit pixel dimensions so the preview no longer
// relies on `srcdoc` + `doc.write` double-render or magic `3.78` math.
import { PrintDocumentRendererService } from './print-document-renderer.service';
// [print-editor-dsk P9] — Prometheus instrumentation: histogram of render
// duration, labeled by `format_type` / `engine` / `organization_id`. The
// service is a thin adapter (see `print-gateway.metrics.ts`); the gateway
// owns the timer and the `organization_id` resolution so the metric line
// and the existing logger line stay co-located.
import { PrintGatewayMetricsService } from './print-gateway.metrics';
import { S3Service } from '../../../../common/services/s3.service';
import { resolvePrintGeometry } from '../lib/print-geometry';
import { validatePrintFormatDefinition } from '../schemas/ajv-instance';
import { normalizeDefinition } from '../schemas/definition-normalizer';
import { normalizeRollPaper, normalizeTemplateDefinition } from '../lib/normalize-roll-paper';
import { signStoreLogoUrl } from '../lib/print-logo.util';
import { startEarly } from '../lib/early-read.util';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { fitRollPaper } from '../lib/fit-roll-paper';
import { printedItemsKey } from '../lib/printed-items-key';
import {
  PdfPrintDesign,
  PdfPrintDesignResolver,
  attachPdfPrintDesignMedia,
  pdfPrintDesignMediaIds,
  planPdfPrintDesign,
} from '../lib/pdf-print-design';
import {
  PrintImageRenderContext,
  ResolvedPrintImage,
  collectPrintImageMediaIds,
  imageSectionsOf,
} from '../lib/print-image';
import {
  PrintColumnDefinition,
  PrintFormatDefinition,
  PrintSectionDefinition,
  PrintTokenDefinition,
} from '../interfaces/print-format.interface';
import { StandardPrintDataModel } from '../interfaces/standard-print-data.model';
import {
  DEFAULT_STORE_TIMEZONE,
  readStoreTimezoneAndSettings,
} from '../../../../common/utils/store-timezone.util';
import { describeDefinitionErrors } from '../schemas/describe-definition-errors';
import { isPrintFormatCustomized } from '../lib/print-format-customization';
import { withTicketLogoDefault } from '../lib/print-logo-size';
import { RNT_PRINT_FORMATS, printsRnt, rntFromSettings, withStoreRnt } from '../lib/print-rnt';
import { resolveKitchenSheetMerge } from '../lib/kitchen-sheet-definition';
import { projectPrintSampleToFormat } from '../../templates/variables/print-variables.catalog';

export interface RenderResult {
  format_type: print_format_type_enum;
  html?: string;
  /**
   * [print-fiscal-gate P7.2] — Cuando el caller pidió `body_only=true`,
   * `html`` contiene SOLO el contenido interior del `<body>`. Cuando pidió
   * `body_only=false` (default), contiene el documento HTML completo.
   * Misma key para no romper el shape histórico; el caller decide cómo
   * envolver.
   */
  body_only?: boolean;
  /**
   * PDF bajo demanda — E.11 casilla 4, slice 1. Declarado desde el día uno y
   * JAMÁS lleno hasta ahora: `engine:'pdf'` se aceptaba en el DTO y el cuerpo
   * lo ignoraba.
   *
   * Hoy se llena SÓLO para `fiscal_electronic_invoice`, llamando al builder
   * pdfkit existente como MOTOR (`FiscalInvoicePdfRenderService` →
   * `InvoicePdfBuilder`) sobre el ensamblador propio del builder — NUNCA sobre
   * el `StandardPrintDataModel`, que medido pierde la retención y puede
   * imprimir un NIT que discrepe del XML. SIN persistencia: sin S3, sin
   * `pdf_url`, sin eventos — eso sigue siendo carril exclusivo de
   * `generatePdf`. El Buffer es de render, no un artefacto archivado.
   */
  pdf_buffer?: Buffer;
  copies: number;
  is_roll: boolean;
  /** Ancho del papel (mm). Sin cambios: aditivo respecto de los nuevos campos. */
  width_mm: number;
  /** Ancho imprimible del cabezal/hoja (mm), del kernel `resolvePrintGeometry`. */
  printable_width_mm: number;
  /** Ancho de contenido efectivo (mm) = el `.print-container` del composer. */
  content_width_mm: number;
  /** Solo Vendix Print (con `rollWidthMm`): huella de las líneas de la hoja. */
  items_key?: string;
}

export interface PreviewResult {
  html: string;
  width_mm: number;
  printable_width_mm: number;
  content_width_mm: number;
  is_roll: boolean;
  definition: PrintFormatDefinition;
  /**
   * QUI-1199 (D105) · Additive. Present only when the preview of a real
   * document is drawn with the template that document reprints with (the one
   * its invoice profile froze), not with the store's current one.
   */
  template_source?: 'document_profile';
  /** Name of that template, when known. */
  template_name?: string | null;
  /**
   * QUI-1199 · Additive. Present (true) only when a real document was
   * asked for and could not be read (deleted, not of this store): the preview
   * shows the sample data instead, and the editor says so.
   */
  sample_fallback?: true;
}

/** `S3Service.signUrl` signs for 24 h: a cached URL is handed out for 12 h at most. */
const PRINT_IMAGE_URL_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const PRINT_IMAGE_URL_CACHE_MAX = 500;

@Injectable()
export class PrintGatewayService implements PdfPrintDesignResolver {
  private readonly logger = new Logger(PrintGatewayService.name);
  /**
   * QUI-1200 r1 H8 — signed URL of each gallery object, reused while it has
   * plenty of validity left: the same URL on every ticket lets the browser
   * keep the image it already downloaded instead of fetching it per print.
   * The row is still looked up per render (store scope, D4); only the
   * signature of an object key the store owns is reused.
   */
  private readonly signedImageUrls = new Map<string, { url: string; until: number }>();

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly registry: DocumentDataProviderRegistry,
    private readonly composer: PrintLayoutComposerService,
    private readonly fiscalValidator: PrintFiscalValidatorService,
    // ADR-15 §4 — registro de renderizadores PDF (fiscal_electronic_invoice,
    // fiscal_credit_note, dispatch_note...). `print-formats.module.ts` lo
    // puebla en `onModuleInit`. Marcado `@Optional()` por la MISMA razón que
    // `metrics`/`s3Service` abajo: los specs que construyen el gateway a mano
    // (profile-template, merge-definition) no ejercitan `engine:'pdf'` y no
    // necesitan wirear este registro.
    @Optional()
    private readonly pdfRendererRegistry?: DocumentPdfRendererRegistry,
    // [print-editor-dsk P9] — Injected via constructor; `print-formats.module.ts`
    // provides it. Marked `@Optional()` so existing unit tests that build the
    // gateway manually (engine-pdf, profile-template, merge-definition specs)
    // do not need to wire a Prometheus stub. Production deployments always
    // register the provider via the module.
    @Optional()
    private readonly metrics?: PrintGatewayMetricsService,
    // Firma el logo en `enrichDataWithStoreIdentity` (preview del Hub). Sin
    // esto el preview pisaba el `logo_url` YA firmado que devolvía el
    // provider con la KEY cruda de S3 (ver `signStoreLogoUrl`).
    @Optional()
    private readonly s3Service?: S3Service,
  ) {}

  /**
   * Zona horaria de la tienda para el helper `{{date}}` del compositor
   * (Step 8) y su RNT (QUI-1441), de una sola lectura: viven en la misma fila
   * y cada impresión tiene tope de consultas. Nunca lanza: los specs que
   * construyen este gateway a mano (engine-pdf, profile-template,
   * dispatch-note-pdf) mockean
   * `PrintLayoutComposerService` entero y no siempre traen `store_settings`
   * en su doble de `prisma`, así que una resolución fallida degrada al
   * default, sin RNT, en vez de romper el render.
   */
  private async readStorePrintSettings(storeId: number): Promise<{ timezone: string; rnt: string | null }> {
    try {
      const { timezone, settings } = await readStoreTimezoneAndSettings(this.prisma, storeId);
      return { timezone, rnt: rntFromSettings(settings) };
    } catch (error) {
      this.logger.warn(
        `PrintGateway: no se pudieron leer los ajustes de la tienda ${storeId}: ${(error as Error)?.message}`,
      );
      return { timezone: DEFAULT_STORE_TIMEZONE, rnt: null };
    }
  }

  /**
   * QUI-1441 — RNT que este formato imprime hoy; `null` si la tienda no tiene o
   * lo apagó en la plantilla. Lo usa el ticket de una cuenta dividida, que se
   * arma en el navegador.
   */
  async resolvePrintedRnt(
    storeId: number,
    formatType: print_format_type_enum,
    definition: PrintFormatDefinition,
  ): Promise<string | null> {
    if (!RNT_PRINT_FORMATS.has(formatType) || !printsRnt(definition)) return null;
    return (await this.readStorePrintSettings(storeId)).rnt;
  }

  /**
   * QUI-1199 (P9, D13) · The one place a document becomes HTML, for the
   * render and for the editor preview alike: same composer, same store time
   * zone (Step 8). Lo que se imprime coincide con la vista previa because
   * there is no second path.
   */
  private async composeForStore(
    storeId: number,
    definition: PrintFormatDefinition,
    data: StandardPrintDataModel,
    formatType: print_format_type_enum,
    mode: 'dummy' | 'tokenized' = 'dummy',
    preview = false,
    storeSettings = this.readStorePrintSettings(storeId),
  ): Promise<string> {
    const [{ timezone: tz, rnt }, images] = await Promise.all([
      storeSettings,
      this.resolvePrintImages(storeId, definition, preview, FISCAL_FORMATS.has(formatType as string)),
    ]);
    const printData = RNT_PRINT_FORMATS.has(formatType) ? withStoreRnt(data, rnt) : data;
    const printed = withTicketLogoDefault(definition, formatType, printData?.store?.logo_url);
    return images
      ? this.composer.compose(printed, printData, mode, tz, images)
      : this.composer.compose(printed, printData, mode, tz);
  }

  /**
   * QUI-1200 (S3, D4) — gallery images of the definition's `image` blocks,
   * looked up ONLY among the printing store's rows (`store_id` + the scoped
   * client) and signed for this render. Rows deleted logically still print
   * what was saved. Another store's id, a missing row or a failed signature
   * resolves to nothing (the composer then prints nothing for that block).
   * `null` when the definition has no `image` block: the composer is then
   * called exactly as before (D13).
   */
  private async resolvePrintImages(
    storeId: number,
    definition: PrintFormatDefinition,
    preview: boolean,
    fiscal: boolean,
  ): Promise<PrintImageRenderContext | null> {
    if (definition.custom_template?.trim() || imageSectionsOf(definition).length === 0) return null;
    const ids = collectPrintImageMediaIds(definition);
    const media = new Map<number, ResolvedPrintImage>();
    if (ids.length > 0 && this.s3Service) {
      try {
        const rows = await this.findStoreImageRows(storeId, ids);
        await Promise.all(
          rows.map(async (row) => {
            try {
              const url = await this.signPrintImage(row.s3_key);
              if (url) media.set(row.id, { url, width: row.width, height: row.height });
            } catch (error) {
              this.logger.warn(`PrintGateway: no se pudo firmar la imagen ${row.id} de la tienda ${storeId}: ${(error as Error)?.message}`);
            }
          }),
        );
      } catch (error) {
        this.logger.warn(`PrintGateway: no se pudieron resolver las imágenes de la tienda ${storeId}: ${(error as Error)?.message}`);
      }
    }
    return { media, ...(preview ? { preview: true } : {}), ...(fiscal ? { fiscal: true } : {}) };
  }

  /** Signed URL of a gallery object, cached half its 24 h validity (see `signedImageUrls`). */
  private async signPrintImage(key: string): Promise<string | undefined> {
    const now = Date.now();
    const cached = this.signedImageUrls.get(key);
    if (cached && cached.until > now) return cached.url;
    const url = await this.s3Service!.signUrl(key);
    if (!url) return undefined;
    if (this.signedImageUrls.size >= PRINT_IMAGE_URL_CACHE_MAX) {
      // Oldest insertion first (Map keeps insertion order).
      const oldest = this.signedImageUrls.keys().next().value;
      if (oldest !== undefined) this.signedImageUrls.delete(oldest);
    }
    this.signedImageUrls.delete(key);
    this.signedImageUrls.set(key, { url, until: now + PRINT_IMAGE_URL_CACHE_TTL_MS });
    return url;
  }

  /**
   * Gallery rows of THIS store only (`store_id` + the scoped client, D4),
   * logically deleted ones included so what was saved keeps printing.
   */
  private findStoreImageRows(storeId: number, ids: number[]) {
    return this.prisma.store_app_media.findMany({
      where: { store_id: storeId, id: { in: ids }, kind: 'image' },
      select: { id: true, s3_key: true, width: true, height: true },
    });
  }

  /**
   * QUI-1200 P8 (D11) — the design the pdfkit builders draw for this
   * definition (`planPdfPrintDesign`), with the gallery bytes downloaded from
   * this store's rows only. `undefined` when the definition has nothing for
   * pdfkit (the PDF is then exactly the one of always). Never throws: an
   * image that cannot be fetched is simply not drawn, the legal PDF prints.
   */
  private async loadPdfPrintDesign(
    storeId: number,
    formatType: print_format_type_enum,
    definition: PrintFormatDefinition,
  ): Promise<PdfPrintDesign | undefined> {
    const plan = planPdfPrintDesign(definition, { fiscal: FISCAL_FORMATS.has(formatType as string) });
    if (!plan) return undefined;
    const media = new Map<number, Buffer>();
    const ids = pdfPrintDesignMediaIds(plan);
    if (ids.length > 0 && this.s3Service) {
      try {
        const rows = await this.findStoreImageRows(storeId, ids);
        await Promise.all(
          rows.map(async (row) => {
            try {
              media.set(row.id, await this.s3Service!.downloadImage(row.s3_key));
            } catch (error) {
              this.logger.warn(`PrintGateway: no se pudo descargar la imagen ${row.id} de la tienda ${storeId} para el PDF: ${(error as Error)?.message}`);
            }
          }),
        );
      } catch (error) {
        this.logger.warn(`PrintGateway: no se pudieron resolver las imágenes del PDF de la tienda ${storeId}: ${(error as Error)?.message}`);
      }
    }
    return attachPdfPrintDesignMedia(plan, media);
  }

  /**
   * QUI-1200 P8 — design of the format that prints this document (the same
   * effective definition `renderDocument` uses: the template frozen in the
   * invoice profile, else the store's), for the PDF persisted outside the
   * gateway (`InvoicePdfService.generatePdf`). Resolves without seeding a
   * config row; any failure yields `undefined` and the PDF of always.
   */
  async resolveDocumentPdfPrintDesign(
    storeId: number,
    formatType: print_format_type_enum,
    documentId: number,
  ): Promise<PdfPrintDesign | undefined> {
    try {
      const profileTemplateId = await this.resolveProfileTemplateId(storeId, formatType, documentId);
      const effective = await this.resolveEffectiveConfig(storeId, formatType, profileTemplateId, { seed: false });
      return await this.loadPdfPrintDesign(storeId, formatType, effective.definition);
    } catch (error) {
      this.logger.warn(`PrintGateway: sin diseño para el PDF de ${formatType} ${documentId} (tienda ${storeId}): ${(error as Error)?.message}`);
      return undefined;
    }
  }

  /**
   * Resuelve la configuración efectiva de un formato para una tienda
   */
  async resolveEffectiveConfig(
    storeId: number,
    formatType: print_format_type_enum,
    templateIdOverride?: number | null,
    options: { seed?: boolean } = {},
  ): Promise<{
    configId?: number;
    definition: PrintFormatDefinition;
    is_active: boolean;
    gateway_enabled: boolean;
    is_customized: boolean;
  }> {
    // 1. Buscar configuración guardada de la tienda
    let storeConfig = await this.prisma.store_print_format_configs.findFirst({
      where: {
        store_id: storeId,
        format_type: formatType,
      },
      include: {
        template: true,
      },
    });

    // 1.b. Auto-siembra — primera vez que la tienda renderiza un formato que
    //     nunca configuró en el Hub. Sin esto, una tienda que abre sin tocar
    //     la pantalla de impresión recibe PRINT_FORMAT_NOT_FOUND_001 al primer
    //     tiquete de la primera venta — un 500 silencioso disfrazado de error
    //     de aplicación. La fila se crea en estado por-defecto del sistema:
    //     `is_active=true`, `gateway_enabled=false` (= usa plantilla del
    //     sistema, NO legacy), `overrides=null`. El motor nuevo es el único
    //     que imprime; el flag ya no decide "qué motor", sólo "qué plantilla".
    //
    //     `templateIdOverride` BYPASA la auto-siembra: si el caller pasó una
    //     plantilla específica, esa fila debe existir primero (la crea el Hub),
    //     y sembrar una por defecto competiría con la elección explícita.
    //
    // QUI-1199 (D108): `options.seed === false` resolves the same
    //     effective config in memory without that insert. The editor preview
    //     and its list thumbnails pass it: looking must not write.
    if (!storeConfig && !templateIdOverride && options.seed !== false) {
      storeConfig = await this.ensureStorePrintConfig(storeId, formatType);
    }

    let baseDefinition: PrintFormatDefinition | null = null;

    // 0. Plantilla EXPLÍCITA (la que congeló el perfil de facturación).
    //
    // Va antes de la de la tienda a propósito: el documento se imprime con el
    // diseño que su perfil eligió, no con el que la tienda tenga activo hoy.
    //
    // Dos decisiones que no son cosméticas:
    //
    // a) La consulta filtra por `format_type` Y por dueño. Sin el filtro de
    //    dueño, un id de plantilla convertido en parámetro sería un IDOR entre
    //    organizaciones; sin el de `format_type`, una factura se podría
    //    renderizar con la plantilla de una comanda de cocina y el validador
    //    fiscal la rechazaría por ausencias que nadie relacionaría con esto.
    //
    // b) Si la plantilla no aparece NO se lanza: se cae a la cadena normal y se
    //    deja advertencia. Una plantilla borrada después de timbrar la factura
    //    no puede volver imposible reimprimir un documento ya emitido.
    if (templateIdOverride) {
      const owned = await this.resolveOwnedTemplate(storeId, formatType, templateIdOverride);
      if (owned) {
        baseDefinition = owned as unknown as PrintFormatDefinition;
      } else {
        this.logger.warn(
          `PrintGateway: la plantilla ${templateIdOverride} no existe para ${formatType} en la tienda ${storeId}; se usa la plantilla activa de la tienda.`,
        );
      }
    }

    if (baseDefinition) {
      // Los `overrides` de la tienda se escribieron CONTRA OTRA base. Aplicarlos
      // sobre esta plantilla mezclaría dos diseños y produciría un documento que
      // nadie diseñó. Con plantilla explícita se imprime la plantilla, limpia.
      return {
        configId: storeConfig?.id,
        definition: baseDefinition,
        is_active: isAlwaysActiveFormat(formatType) || (storeConfig?.is_active ?? true),
        gateway_enabled: storeConfig?.gateway_enabled ?? false,
        is_customized: true,
      };
    }

    if (storeConfig?.template?.definition) {
      baseDefinition = storeConfig.template.definition as unknown as PrintFormatDefinition;
    } else {
      // 2. Buscar plantilla del sistema para este tipo
      const systemTemplate = await this.prisma.print_templates.findFirst({
        where: {
          is_system: true,
          format_type: formatType,
        },
      });

      if (systemTemplate?.definition) {
        baseDefinition = systemTemplate.definition as unknown as PrintFormatDefinition;
      }
    }

    if (!baseDefinition) {
      throw new VendixHttpException(
        ErrorCodes.PRINT_FORMAT_NOT_FOUND_001,
        `No se encontró plantilla base para el formato: ${formatType}`,
      );
    }

    // 3. Aplicar overrides si existen
    const overrides = (storeConfig?.overrides as Record<string, any>) || {};
    const effectiveDefinition = this.mergeDefinition(baseDefinition, overrides);

    return {
      configId: storeConfig?.id,
      definition: effectiveDefinition,
      is_active: isAlwaysActiveFormat(formatType) || (storeConfig?.is_active ?? true),
      gateway_enabled: storeConfig?.gateway_enabled ?? false,
      is_customized: isPrintFormatCustomized(storeConfig),
    };
  }

  /**
   * Renderiza un documento completo a través del Gateway
   *
   * La plantilla NO llega del cliente: se lee del perfil que la factura
   * congeló al emitirse. Que el cliente la pudiera elegir significaría que dos
   * impresiones del MISMO documento fiscal pueden verse distintas, y una
   * reimpresión debe ser idéntica a la primera.
   *
   * E.11 casilla 4 (slice 1) — `engine` ya no es decoración:
   *
   * - `'html'` (default): el HTML compuesto con la plantilla congelada del
   *   perfil, como siempre.
   * - `'pdf'`: además del HTML, llena `RenderResult.pdf_buffer` llamando al
   *   builder pdfkit existente como MOTOR (`FiscalInvoicePdfRenderService`),
   *   SIN persistir en S3 — el carril de S3 sigue siendo `generatePdf`. Sólo
   *   para `fiscal_electronic_invoice`: pedirlo para otro formato es un 422,
   *   no un HTML que hace pasar por PDF.
   *
   * Reparto plantilla/motor (decisión E.11): en HTML la plantilla manda sobre
   * el contenido; en PDF el builder manda POR FIDELIDAD — rollo medido, sello
   * QR §11.7 por página y tipografía escalada no tienen equivalente CSS fiel.
   * El acople fino template→pdfkit es el slice 2; hoy el PDF sale del mismo
   * ensamblador que produce el artefacto legal, así que los importes, el CUFE
   * y las letras cuadran con el XML por construcción (paridad verificada en
   * spec). El HTML sigue componiéndose también en el carril pdf: viaja junto
   * al Buffer como evidencia de la plantilla elegida y soporte de la paridad.
   */
  async renderDocument(
    storeId: number,
    formatType: print_format_type_enum,
    documentId: number | string,
    engine: 'html' | 'pdf' = 'html',
    bodyOnly: boolean = false,
    /** Vendix Print: rollo de la impresora de destino. Solo afecta al HTML. */
    rollWidthMm?: number,
  ): Promise<RenderResult> {
    const start = Date.now();
    // ADR-15 §4 — el registro (no una lista literal aparte) decide qué
    // formatos tienen motor PDF. `getSupportedFormats()` vacío (registro
    // ausente, sólo en specs viejos que no ejercitan `engine:'pdf'`) rechaza
    // todo por igual, que es el comportamiento seguro.
    const pdfSupportedFormats = this.pdfRendererRegistry?.getSupportedFormats() ?? [];
    if (engine === 'pdf' && !pdfSupportedFormats.includes(formatType)) {
      // Dejar de mentir incluye negarse: devolver HTML cuando pidieron PDF fue
      // exactamente el defecto de origen («aceptado e ignorado»).
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        `El motor 'pdf' no está disponible para el formato ${formatType}; formatos con motor PDF: ${pdfSupportedFormats.join(', ')}.`,
      );
    }
    // QUI-1396 — los datos del documento no dependen de la plantilla: se leen a
    // la vez. Se esperan más abajo, así que un formato apagado o una plantilla
    // sin conformidad fiscal siguen respondiendo antes que un documento ausente.
    const dataRead = startEarly(async () =>
      this.registry.getProvider(formatType).fetchDocumentData(storeId, documentId),
    );
    const storeSettings = this.readStorePrintSettings(storeId);
    const profileTemplateId = await this.resolveProfileTemplateId(
      storeId,
      formatType,
      documentId,
    );
    const effective = await this.resolveEffectiveConfig(
      storeId,
      formatType,
      profileTemplateId,
    );

    // F-101/ADR-15 §4 (unificación remisión-gateway) — `dispatch_note` en
    // motor PDF ignora el flag `is_active` de la config de tienda a propósito.
    // El riel que este endpoint reemplaza (`DispatchNotePdfService.generatePdf`
    // llamado directo desde el controller) NUNCA consultó este flag; en
    // cambio, `is_active` SÍ es un toggle real y alcanzable por el comerciante
    // hoy (Configuración → Plantillas, `print-templates-list.page.ts` —
    // «Activar / Desactivar» opera sobre el mismo campo). Una tienda que hubiera desactivado
    // "Remisión" en el Hub (por la razón que fuera: nunca usó el render HTML
    // de ese formato, o lo apagó en un "Desactivar todos" masivo) descargaba
    // su PDF de remisión sin problema hasta hoy porque ese riel nunca miraba
    // el flag. Unificar el transporte NO puede retirar de golpe esa
    // capacidad: el requisito duro es que ninguna tienda pierda la
    // posibilidad de imprimir una remisión. El flag sigue rigiendo, sin
    // cambios, el render HTML de `dispatch_note` (riel A) y los dos formatos
    // fiscales en cualquier motor.
    const isActiveGateAppliesHere = !(engine === 'pdf' && formatType === 'dispatch_note');
    if (
      isActiveGateAppliesHere &&
      !isAlwaysActiveFormat(formatType) &&
      !effective.is_active
    ) {
      throw new VendixHttpException(
        ErrorCodes.SYS_FORBIDDEN_001,
        'El formato de impresión se encuentra desactivado para esta tienda.',
      );
    }

    // Validar conformidad fiscal si aplica
    this.fiscalValidator.assertFiscalCompliance(formatType, effective.definition);

    let pdf_buffer: Buffer | undefined;
    if (engine === 'pdf') {
      try {
        // ADR-15 §4 — el registro resuelve el motor por `formatType`. Para
        // los dos formatos fiscales sigue siendo la MISMA instancia de
        // `FiscalInvoicePdfRenderService` que antes se inyectaba directo
        // (registrada en `print-formats.module.ts`), así que la llamada de
        // abajo es bit-a-bit la misma que hacía el gateway antes de esta
        // unificación. Pasamos `formatType` para que ese motor distinga
        // `fiscal_electronic_invoice` de `fiscal_credit_note` por la columna
        // `invoices.invoice_type`, evitando que un id de factura renderice
        // con la etiqueta de nota (o viceversa).
        const renderer = this.pdfRendererRegistry?.getRenderer(formatType);
        if (!renderer) {
          // Inalcanzable en teoría: `pdfSupportedFormats` ya filtró arriba.
          // Defensa en profundidad si el registro cambiara entre ambos puntos.
          throw new VendixHttpException(
            ErrorCodes.PRINT_GATEWAY_RENDER_FAILED_001,
            `No hay renderizador PDF registrado para el formato ${formatType}.`,
          );
        }
        // QUI-1200 P8 — logo exacto, imágenes y contramarca de la misma
        // definición efectiva; sin ellos la llamada es la de siempre.
        const design = await this.loadPdfPrintDesign(storeId, formatType, effective.definition);
        pdf_buffer = design
          ? await renderer.renderBuffer(storeId, documentId, formatType, design)
          : await renderer.renderBuffer(storeId, documentId, formatType);
        // TODO(integration-slice-4): thread `paper_definition` from caller
        //   - Cuando `RenderPrintDocumentDto` extienda `paper_format`
        //     (opción B del plan E.11), pasarlo aquí a `renderBuffer` por
        //     una segunda sobrecarga o por un tercer argumento opcional.
        //   - El fallback natural es `effective.definition.paper.format`
        //     (la plantilla congelada del perfil), NO el setting de tienda
        //     (`receipts.invoice_format`) que hoy manda dentro del render —
        //     eso es lo que ata el PDF al MISMO formato que eligió el
        //     perfil, y es lo que hace que dos reimpresiones del mismo
        //     documento sean idénticas.
        //   - Slice 3 ya cablea `resolvePaperDefinition` en
        //     `FiscalInvoicePdfRenderService` (territorio del propio
        //     render), así que este TODO es PURO para slice 4: traer el
        //     override desde el gateway, no añadirlo aquí.
      } catch (error) {
        // Los errores de dominio ya tipados (documento ausente, identidad
        // fiscal incompleta) conservan su código y su HTTP status; lo que se
        // degrada es el fallo anónimo del motor.
        if (error instanceof VendixHttpException) throw error;
        throw new VendixHttpException(
          ErrorCodes.PRINT_GATEWAY_RENDER_FAILED_001,
          `Falló el render PDF del documento ${documentId}: ${(error as Error)?.message}`,
        );
      }
    }

    // Obtener datos del provider
    const data = await dataRead;

    const definition = fitRollPaper(effective.definition, rollWidthMm);
    const html = await this.composeForStore(
      storeId,
      definition,
      data,
      formatType,
      'dummy',
      false,
      storeSettings,
    );

    const elapsed = Date.now() - start;
    this.logger.log(
      `PrintGateway rendered ${formatType} for doc ${documentId} (store ${storeId}, engine ${engine}) in ${elapsed}ms`,
    );

    // [print-editor-dsk P9] — Prometheus observation. We resolve the
    // `organization_id` here (best-effort) so the histogram carries the
    // tenant label. The lookup is a single-row findFirst on the PK of
    // `stores` (the same row the gateway already loaded indirectly via the
    // provider's `fetchDocumentData`); it does not introduce a new join.
    // On failure (deleted store, AsyncLocalStorage drift) we emit under a
    // sentinel label so the metric is never silently dropped.
    let organizationId = 'unknown';
    try {
      // The request already knows the organization of its own store.
      const context = RequestContextService.getContext();
      const known = context?.store_id === storeId ? context.organization_id : null;
      const owner =
        known ??
        (
          await this.prisma.stores.findFirst({
            where: { id: storeId },
            select: { organization_id: true },
          })
        )?.organization_id;
      if (owner != null) organizationId = String(owner);
    } catch {
      // Swallow — Prometheus must NEVER break a render.
    }
    this.metrics?.observe({
      format_type: formatType,
      engine,
      organization_id: organizationId,
      duration_seconds: elapsed / 1000,
    });

    const geometry = resolvePrintGeometry(definition.paper);
    return {
      format_type: formatType,
      html: bodyOnly ? this.extractBodyContent(html) : html,
      pdf_buffer,
      body_only: bodyOnly,
      copies: definition.paper.copies || 1,
      is_roll: definition.paper.is_roll,
      // Papel conocido: el ancho sale del formato, no de un width_mm rancio del merge.
      width_mm:
        definition.paper.format === 'custom'
          ? definition.paper.width_mm
          : geometry.paper_width_mm,
      printable_width_mm: geometry.printable_width_mm,
      content_width_mm: geometry.content_width_mm,
      ...(rollWidthMm !== undefined && { items_key: printedItemsKey(data.items) }),
    };
  }

  /**
   * [print-fiscal-gate P7.2] — Extrae SOLO el contenido interior del `<body>`
   * de un documento renderizado por el composer. El composer devuelve un
   * `<!DOCTYPE html><html ...><head>...</head><body>CONTENIDO</body></html>`
   * completo; el batch de impresión necesita los cuerpos por separado para
   * concatenarlos con `break-after: page` y envolver UNA vez con un único
   * `<html>`.
   *
   * La extracción es robusta frente a los dos formatos que produce el
   * composer: con y sin `<!DOCTYPE>`, con y sin espacio entre atributos.
   * Si el regex no casa, devolvemos el HTML crudo: preferible eso a lanzar
   * un 500 en mitad de un lote, y el caller puede diagnosticar el documento
   * malformado por separado.
   */
  private extractBodyContent(html: string): string {
    const bodyMatch = html.match(/<body[^>]*>([\s\S]*)<\/body>/i);
    if (!bodyMatch) {
      this.logger.warn(
        'PrintGateway: extractBodyContent no encontró <body>; se devuelve el HTML crudo.',
      );
      return html;
    }
    return bodyMatch[1];
  }

  /**
   * QUI-1199 (E-P10, E-P14): definición base sobre la que se aplican los
   * `overrides` de la tienda — la plantilla asignada (solo si es del sistema o
   * de la organización de la tienda) o, si no hay, la plantilla del sistema —.
   * El guardado la funde con `mergeDefinition`, el mismo merge que usa el
   * render, para validar exactamente lo que después se imprime.
   */
  async resolveBaseDefinition(
    storeId: number,
    formatType: print_format_type_enum,
    templateId?: number | null,
  ): Promise<PrintFormatDefinition> {
    if (templateId) {
      const owned = await this.resolveOwnedTemplate(storeId, formatType, templateId);
      if (owned) return owned as PrintFormatDefinition;
      // The render prints the template the store row points at with
      // no owner or format filter (rows older than E-P14 may hold a foreign
      // one). The preview and the save take that same base so they say what
      // prints today; nothing the store prints changes. Without a definition
      // the render falls to the system one, and so does this.
      const stored = await this.prisma.store_print_format_configs.findFirst({
        where: { store_id: storeId, format_type: formatType, template_id: templateId },
        select: { template: { select: { definition: true } } },
      });
      if (stored?.template?.definition) {
        this.logger.warn(
          `PrintGateway: la plantilla ${templateId} asignada a ${formatType} en la tienda ${storeId} no es del sistema ni de su organización o es de otro formato; la tienda la imprime así y la vista previa y el guardado usan la misma base.`,
        );
        return stored.template.definition as unknown as PrintFormatDefinition;
      }
      this.logger.warn(
        `PrintGateway: la plantilla ${templateId} de ${formatType} en la tienda ${storeId} no existe; se usa la plantilla del sistema.`,
      );
    }
    const systemTemplate = await this.prisma.print_templates.findFirst({
      where: { is_system: true, format_type: formatType },
      select: { definition: true },
    });
    if (!systemTemplate?.definition) {
      throw new VendixHttpException(
        ErrorCodes.PRINT_FORMAT_NOT_FOUND_001,
        `No se encontró plantilla base para el formato: ${formatType}`,
      );
    }
    return systemTemplate.definition as unknown as PrintFormatDefinition;
  }

  private async assignableTemplateDefinition(
    storeId: number,
    formatType: print_format_type_enum,
    templateId: number,
  ): Promise<PrintFormatDefinition> {
    const definition = await this.resolveOwnedTemplate(storeId, formatType, templateId);
    if (!definition) throw new VendixHttpException(ErrorCodes.PRINT_TEMPLATE_NOT_FOUND_001);
    return definition as PrintFormatDefinition;
  }

  /**
   * QUI-1199 (E-P14): una plantilla solo se puede asignar a la tienda si es
   * del sistema o de su organización, y del mismo tipo de formato.
   */
  async isTemplateAssignable(
    storeId: number,
    formatType: print_format_type_enum,
    templateId: number,
  ): Promise<boolean> {
    return (await this.resolveOwnedTemplate(storeId, formatType, templateId)) !== null;
  }

  /**
   * Plantilla del Hub verificada contra el tipo de formato y el dueño.
   *
   * `print_templates` es un modelo de ORGANIZACIÓN y el cliente de esta clase
   * es el de TIENDA, que no lo alcanza con su filtro: por eso el dueño se filtra
   * a mano. La organización se deriva de la tienda —no del contexto de la
   * petición— para que la regla siga valiendo si algún día esto se llama desde
   * una cola, donde no hay contexto.
   */
  private async resolveOwnedTemplate(
    storeId: number,
    formatType: print_format_type_enum,
    templateId: number,
  ): Promise<unknown | null> {
    return (await this.findOwnedTemplate(storeId, formatType, templateId))?.definition ?? null;
  }

  private async findOwnedTemplate(
    storeId: number,
    formatType: print_format_type_enum,
    templateId: number,
  ): Promise<{ definition: unknown; name: string | null } | null> {
    const store = await this.prisma.stores.findFirst({
      where: { id: storeId },
      select: { organization_id: true },
    });
    if (!store?.organization_id) return null;

    const template = await this.prisma.print_templates.findFirst({
      where: {
        id: templateId,
        format_type: formatType,
        // QUI-1199 (D5): a store template is only assignable by its store.
        OR: [
          { is_system: true },
          {
            organization_id: store.organization_id,
            OR: [{ store_id: null }, { store_id: storeId }],
          },
        ],
      },
      select: { definition: true, name: true },
    });

    return template?.definition
      ? { definition: template.definition, name: template.name ?? null }
      : null;
  }

  /**
   * Auto-siembra de la configuración por defecto de la tienda.
   *
   * Devuelve la fila creada (o `null` si no hay plantilla del sistema que sembrar
   * — en ese caso el caller recibe el PRINT_FORMAT_NOT_FOUND_001 honesto, que
   * ya no es "el merchant nunca configuró" sino "el operador de plataforma no
   * sembró la plantilla del sistema para este formato", un error de datos que
   * requiere acción de Vendix, no del merchant).
   *
   * El `try/catch` alrededor del `create` cubre la carrera entre dos renders
   * concurrentes que llegan al auto-seed a la vez: el primero crea, el segundo
   * cae en P2002 por el `@@unique([store_id, format_type])` y relee el ya
   * existente. NO se eleva como error al caller: el resultado funcional es el
   * mismo (la fila existe), y un fallo aquí dejaría a una tienda sin poder
   * imprimir durante una ventana de milisegundos que ningún operador humano
   * notaría pero que sí se notaría en métricas.
   */
  private async ensureStorePrintConfig(
    storeId: number,
    formatType: print_format_type_enum,
  ) {
    const systemTemplate = await this.prisma.print_templates.findFirst({
      where: { is_system: true, format_type: formatType },
      select: { id: true },
    });
    if (!systemTemplate) {
      return null;
    }

    const store = await this.prisma.stores.findFirst({
      where: { id: storeId },
      select: { organization_id: true },
    });
    if (!store?.organization_id) {
      return null;
    }

    try {
      return await this.prisma.store_print_format_configs.create({
        data: {
          store_id: storeId,
          organization_id: store.organization_id,
          format_type: formatType,
          is_active: true,
          // gateway_enabled=false ⇒ usa plantilla del sistema (la única sembrada
          // aquí). El motor nuevo sigue siendo el que imprime; este flag ya no
          // decide "qué motor", sólo "qué plantilla".
          gateway_enabled: false,
          template_id: systemTemplate.id,
          overrides: undefined,
        },
        include: { template: true },
      });
    } catch (err) {
      // P2002 = otro render ganó la carrera. Releer y devolver la fila existente.
      this.logger.debug(
        `PrintGateway: carrera de auto-siembra para store=${storeId} format=${formatType}; releyendo fila existente (${(err as { code?: string })?.code ?? 'unknown'}).`,
      );
      return this.prisma.store_print_format_configs.findFirst({
        where: { store_id: storeId, format_type: formatType },
        include: { template: true },
      });
    }
  }

  /**
   * Plantilla que el perfil de facturación congeló para este documento.
   *
   * Se lee de `invoice_profile_versions`, no de `invoice_profiles`: la factura
   * apunta a la VERSIÓN, que es inmutable. Leer el perfil vivo haría que editar
   * un perfil cambiara el diseño de facturas ya timbradas.
   *
   * Sólo aplica a la factura electrónica. Las notas crédito no traen las
   * columnas del perfil, así que no hay nada que resolver para ellas; devolver
   * `null` las deja en la plantilla activa de la tienda, que es lo que hacían
   * antes de este cambio.
   *
   * DECISIÓN (E.9) — esta lectura y la de `fiscal-invoice.provider.ts:33`
   * (`FISCAL_DOCUMENT_PRINT_INCLUDE`) leen la MISMA fila de `invoices` en la
   * misma petición (esta antes, para resolver la plantilla; la del proveedor
   * después, dentro de `fetchDocumentData`), y NO se fusionan. Medido: ésta es
   * una sonda de UNA columna (`profile_snapshot.config`) sobre un `id` que ya
   * es la PK — el costo real es un `findFirst` extra indexado por PK, no un
   * N+1 sobre una colección. Fusionarlas exigiría que este servicio —genérico,
   * usado por TODOS los `formatType` (`kitchen_ticket`, `dispatch_note`,
   * `quotation`, etc., ninguno de los cuales usa `FISCAL_DOCUMENT_PRINT_INCLUDE`)—
   * importe una proyección que pertenece a un proveedor concreto de un dominio
   * fiscal, invirtiendo la dirección de dependencia correcta (gateway →
   * provider, nunca al revés) a cambio de ahorrar una consulta de una columna
   * por PK. No vale la pena: se deja separada.
   */
  private async resolveProfileTemplateId(
    storeId: number,
    formatType: print_format_type_enum,
    documentId: number | string,
  ): Promise<number | null> {
    if (formatType !== 'fiscal_electronic_invoice') return null;

    const id = Number(documentId);
    if (!Number.isInteger(id) || id <= 0) return null;

    const invoice = await this.prisma.invoices.findFirst({
      where: { id, store_id: storeId },
      select: { profile_snapshot: { select: { config: true } } },
    });

    const config = invoice?.profile_snapshot?.config as
      | { format?: { template_id?: unknown } }
      | null
      | undefined;
    const templateId = config?.format?.template_id;

    return typeof templateId === 'number' && Number.isInteger(templateId) && templateId > 0
      ? templateId
      : null;
  }

  /**
   * Genera una vista previa instantánea con datos de prueba o documento real
   *
   * [print-editor-dsk P2.2] — El HTML devuelto sale ENVUELTO por
   * `PrintDocumentRendererService`, así el preview ya lleva dimensiones
   * explícitas en píxeles (`width: Npx`) y un único contenedor
   * `.vendix-print-page`. Antes el frontend re-renderizaba el HTML en un
   * `<iframe srcdoc>` y aplicaba `Math.max(w * 3.78, 300)`, dos defectos
   * que sobre-escalaban thermal_58 a 300px y trataban letter/a4/half_letter
   * como un flat de 600px. Aquí el backend pasa la caja exacta.
   */
  async preview(
    storeId: number,
    formatType: print_format_type_enum,
    overrides?: Record<string, any>,
    sampleDocId?: number,
    renderMode?: 'dummy' | 'tokenized' | 'real',
    templateId?: number,
  ): Promise<PreviewResult> {
    // QUI-1199 (P7): with `templateId` the base is that template, exactly what
    // the format would print once it is assigned; it must be assignable by
    // this store (system, its organization or its own) and of this format.
    // With `templateId` AND `overrides` (P9, the template editor) the
    // overrides are the whole draft of that template: it is what PATCH
    // `library/:id` stores, so it is previewed as it will be saved, not merged.
    // QUI-1199: with a saved format and a draft, the draft is previewed
    // exactly as saving it prints: the SAME base the render starts from (the
    // assigned template or the system one, WITHOUT the stored overrides, which
    // the save replaces) merged with the draft normalized as the save does.
    // Merging onto the already customized definition kept showing what the
    // draft removed (e.g. `custom_template`) and skipped the roll-paper rules.
    //
    // QUI-1199 (D105): a real document is previewed with the template it
    // REPRINTS with. When its invoice profile froze another template (same
    // `resolveProfileTemplateId` + `resolveEffectiveConfig` as `renderDocument`),
    // that template is drawn instead of the draft and the response says so: the
    // editor always sends its draft, and showing it would preview a paper this
    // document never prints. Editing that very template keeps its draft.
    const provider = this.registry.getProvider(formatType);
    let data: StandardPrintDataModel | null = null;
    let sampleFallback = false;
    if (sampleDocId) {
      try {
        data = await provider.fetchDocumentData(storeId, sampleDocId);
      } catch (error) {
        // The preview still draws (with the sample) but says it is not that document.
        this.logger.warn(
          `PrintGateway preview: document ${sampleDocId} (${formatType}, store ${storeId}) unavailable, using sample data: ${(error as Error)?.message}`,
        );
        data = null;
        sampleFallback = true;
      }
    }
    let templateSource: PreviewResult['template_source'];
    let templateName: string | null | undefined;
    let previewDef: PrintFormatDefinition | undefined;
    if (data && sampleDocId) {
      const profileTemplateId = await this.resolveProfileTemplateId(storeId, formatType, sampleDocId);
      const frozen =
        profileTemplateId && profileTemplateId !== templateId
          ? await this.findOwnedTemplate(storeId, formatType, profileTemplateId)
          : null;
      if (profileTemplateId && frozen) {
        previewDef = (await this.resolveEffectiveConfig(storeId, formatType, profileTemplateId, { seed: false }))
          .definition;
        templateSource = 'document_profile';
        templateName = frozen.name;
      }
    }
    if (previewDef) {
      // Resolved above: the reprint's own template.
    } else if (templateId) {
      const base = await this.assignableTemplateDefinition(storeId, formatType, templateId);
      previewDef =
        !overrides || Object.keys(overrides).length === 0
          ? base
          : (normalizeTemplateDefinition(overrides) as unknown as PrintFormatDefinition);
    } else if (overrides) {
      const saved = await this.prisma.store_print_format_configs.findFirst({
        where: { store_id: storeId, format_type: formatType },
        select: { template_id: true },
      });
      const base = await this.resolveBaseDefinition(storeId, formatType, saved?.template_id);
      previewDef = this.mergeDefinition(
        base,
        normalizeRollPaper(normalizeDefinition(overrides) as Record<string, any>),
      );
    } else {
      previewDef = (await this.resolveEffectiveConfig(storeId, formatType, undefined, { seed: false })).definition;
    }

    // El borrador fusionado pasa por el mismo normalize + AJV que el guardado,
    // pero sólo bloquea lo que impide dibujarlo: el papel (geometría, también
    // cuando falta) y los textos por encima del tope del esquema (un borrador
    // que no se puede guardar tampoco se compila: el costo del compilador
    // crece con el largo del texto). Un borrador a medio editar (columnas que
    // aún no suman 100, token incompleto) sigue previsualizándose; el guardado
    // aplica la validación completa.
    if (!templateSource && overrides && Object.keys(overrides).length > 0) {
      const normalized = normalizeDefinition(previewDef) as Record<string, any>;
      const validation = validatePrintFormatDefinition(normalized);
      const blocking = (validation.errors ?? []).filter(isPreviewBlockingError);
      if (blocking.length > 0) {
        throw new VendixHttpException(
          ErrorCodes.PRINT_CONFIG_VALIDATION_001,
          describeDefinitionErrors(blocking, 'No se puede previsualizar el borrador'),
          { errors: validation.errors },
        );
      }
    }

    // QUI-1199 (P9, D13): a real document is previewed with exactly the data
    // the render prints (painting the store row over it made the preview lie).
    // Only the made-up sample takes the store's real logo and business data.
    // D139: shaped like the format's real print, so a field its
    // provider never fills (a kitchen ticket's store name) is empty here too.
    if (!data) {
      data = projectPrintSampleToFormat(
        formatType,
        await this.enrichDataWithStoreIdentity(storeId, await provider.getSampleData(storeId)),
      );
    }

    const html = await this.composeForStore(
      storeId,
      previewDef,
      data,
      formatType,
      renderMode === 'tokenized' ? 'tokenized' : 'dummy',
      true,
    );

    const previewGeometry = resolvePrintGeometry(previewDef.paper);
    return {
      html,
      width_mm:
        previewDef.paper.format === 'custom'
          ? previewDef.paper.width_mm
          : previewGeometry.paper_width_mm,
      printable_width_mm: previewGeometry.printable_width_mm,
      content_width_mm: previewGeometry.content_width_mm,
      is_roll: previewDef.paper.is_roll,
      definition: previewDef,
      ...(templateSource ? { template_source: templateSource, template_name: templateName ?? null } : {}),
      ...(sampleFallback ? { sample_fallback: true as const } : {}),
    };
  }

  /**
   * Enriches standard print data with the store's real identity (logo, name, NIT, address)
   * so previews immediately reflect the store's branding.
   */
  private async enrichDataWithStoreIdentity(
    storeId: number,
    data: StandardPrintDataModel,
  ): Promise<StandardPrintDataModel> {
    try {
      const store = await this.prisma.stores.findFirst({
        where: { id: storeId },
        include: {
          addresses: { take: 1 },
          organizations: true,
        },
      });
      if (store) {
        const rawStoreLogo = store.logo_url || store.organizations?.logo_url || undefined;
        // `store.logo_url`/`organizations.logo_url` son la KEY desnuda de S3
        // (vendix-s3-storage: nunca se persiste firmada). Sin firmar acá el
        // preview del Hub pisaba el `logo_url` que el provider YA había
        // firmado con esta misma key cruda — mismo defecto que en los
        // providers, pero en el carril de "enriquecer con datos reales".
        const storeLogo = await signStoreLogoUrl(this.s3Service, rawStoreLogo, this.logger);
        const addr = store.addresses?.[0];
        const addressLine = addr?.address_line1 || undefined;
        const city = addr?.city || undefined;
        const stateProv = (addr as any)?.state || addr?.state_province || undefined;

        data.store = {
          ...data.store,
          name: store.name || data.store.name,
          legal_name: store.organizations?.legal_name || store.name || data.store.legal_name,
          tax_id: store.tax_id || store.organizations?.tax_id || data.store.tax_id,
          phone: (store as any).phone || data.store.phone,
          email: (store as any).email || data.store.email,
          address: addressLine || data.store.address,
          city: city || data.store.city,
          state_province: stateProv || data.store.state_province,
          tax_regime: (store as any).tax_regime || data.store.tax_regime,
          logo_url: storeLogo || data.store.logo_url,
        };

        if (!data.organization && store.organizations) {
          data.organization = {
            name: store.organizations.name,
            legal_name: store.organizations.legal_name || store.organizations.name,
            tax_id: store.organizations.tax_id || undefined,
            logo_url: store.organizations.logo_url || undefined,
          };
        }
      }
    } catch (err) {
      this.logger.warn(
        `PrintGateway: no se pudo enriquecer datos con identidad de tienda ${storeId}: ${err}`,
      );
    }
    return data;
  }

  /**
   * Realiza un merge profundo y seguro entre la definición base y los overrides.
   *
   * Reglas (P1.4):
   * - `paper` se mezcla campo a campo; si llegan márgenes per-side (`v2`) se
   *   descarta el `margin_mm` legado para que el composer no aplique dos veces.
   * - `styles` se mezcla superficialmente.
   * - `sections`, `columns` y `tokens` se mezclan POR IDENTIDAD (id / path):
   *   si el override trae el mismo id, reemplaza la entrada; si trae un id
   *   nuevo, se conserva el resto y el nuevo se añade al final.
   * - `logo`, `company_block` y `custom_template` sólo se sustituyen si la
   *   clave aparece EXPLÍCITAMENTE en el override (no se pisan con `null`/
   *   `undefined` accidentales del Hub).
   */
  /**
   * Fusiona `paper`: los márgenes del override ganan sobre los de la base.
   * - Override con per-side: los lados no enviados heredan el lado de la base
   *   (o su `margin_mm` uniforme) y el uniforme se descarta.
   * - Override sólo con `margin_mm`: se descartan los per-side de la base,
   *   porque si no el composer seguiría prefiriéndolos y el override se perdería.
   */
  private mergePaper(
    base: PrintFormatDefinition['paper'],
    override: Record<string, any>,
  ): PrintFormatDefinition['paper'] {
    const sides = [
      'margin_top_mm',
      'margin_right_mm',
      'margin_bottom_mm',
      'margin_left_mm',
    ] as const;
    const hasSide = sides.some((k) => override[k] !== undefined);
    const paper: Record<string, any> = { ...base, ...override };
    if (hasSide) {
      for (const k of sides) {
        paper[k] = override[k] ?? (base as any)[k] ?? base.margin_mm;
      }
      paper.margin_mm = base.margin_mm;
    } else if (override.margin_mm !== undefined) {
      for (const k of sides) delete paper[k];
    }
    return paper as PrintFormatDefinition['paper'];
  }

  /**
   * Fusión base + overrides de la tienda. Pública para que el guardado valide
   * con la misma regla que el render (QUI-1199, E-P10).
   */
  mergeDefinition(
    factoryBase: PrintFormatDefinition,
    savedOverrides: Record<string, any>,
  ): PrintFormatDefinition {
    if (!savedOverrides || Object.keys(savedOverrides).length === 0) {
      return factoryBase;
    }
    // QUI-1443: una comanda personalizada antes del diseño nuevo no cambia.
    const { base, overrides } = resolveKitchenSheetMerge(factoryBase, savedOverrides);

    const v = (overrides.v ?? base.v ?? 2) as PrintFormatDefinition['v'];

    const merged: PrintFormatDefinition = {
      ...base,
      v,
      paper: overrides.paper
        ? this.mergePaper(base.paper, overrides.paper)
        : base.paper,
      styles: overrides.styles
        ? { ...(base.styles ?? {}), ...overrides.styles }
        : base.styles,
    };

    // Sections: deep merge por id (mismo id → reemplaza, id nuevo → append).
    if (overrides.sections) {
      const baseSections = base.sections ?? [];
      const overrideSections = overrides.sections as PrintSectionDefinition[];
      const overrideIds = new Set(overrideSections.map((s) => s.id));
      const unchanged = baseSections.filter((s) => !overrideIds.has(s.id));
      merged.sections = [...unchanged, ...overrideSections];
    }

    // Columns: deep merge por id (mismo id → reemplaza, id nuevo → append).
    if (overrides.columns) {
      const baseColumns = base.columns ?? [];
      const overrideColumns = overrides.columns as PrintColumnDefinition[];
      const overrideIds = new Set(overrideColumns.map((c) => c.id));
      const unchanged = baseColumns.filter((c) => !overrideIds.has(c.id));
      merged.columns = [...unchanged, ...overrideColumns];
    }

    // Tokens: unión por `path` (mismo path → gana override, path nuevo → append).
    if (overrides.tokens) {
      const baseTokens = base.tokens ?? [];
      const overrideTokens = overrides.tokens as PrintTokenDefinition[];
      const overridePaths = new Set(overrideTokens.map((t) => t.path));
      const unchanged = baseTokens.filter((t) => !overridePaths.has(t.path));
      merged.tokens = [...unchanged, ...overrideTokens];
    }

    // `logo` y `company_block` sólo se sustituyen si la clave aparece
    // EXPLÍCITAMENTE en el override (no se pisan con `undefined` accidentales).
    if ('logo' in overrides) {
      merged.logo = overrides.logo as PrintFormatDefinition['logo'];
    }
    if ('company_block' in overrides) {
      merged.company_block = overrides.company_block as PrintFormatDefinition['company_block'];
    }
    if ('custom_template' in overrides) {
      merged.custom_template = overrides.custom_template as string | undefined;
    }
    if ('show_item_values' in overrides) {
      merged.show_item_values = overrides.show_item_values as boolean | undefined;
    }

    return merged;
  }
}

/** A draft error that keeps the preview from drawing at all (see `preview`). */
function isPreviewBlockingError(error: {
  instancePath?: string;
  keyword?: string;
  params?: Record<string, unknown>;
}): boolean {
  const path = String(error?.instancePath ?? '');
  return (
    path.startsWith('/paper') ||
    (error?.keyword === 'required' && error?.params?.missingProperty === 'paper') ||
    error?.keyword === 'maxLength'
  );
}
