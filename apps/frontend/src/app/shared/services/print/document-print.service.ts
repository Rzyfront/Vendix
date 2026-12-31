import { HttpErrorResponse } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { MonoTypeOperatorFunction, firstValueFrom, identity, timeout } from 'rxjs';

import {
  PRINT_DEFAULTS,
  PRINT_PAGE_GEOMETRY,
  PrintDocument,
  PrintFormat,
  ReceiptsSettings,
} from '../../../core/models/store-settings.interface';
import { PrintFormatType, ResolvedPrintDocument } from '../../../core/models/print-formats.model';
import { StoreSettingsFacade } from '../../../core/store/store-settings/store-settings.facade';
import { PrintGatewayClientService } from './print-gateway-client.service';
import { isPaperAutoPrintOn, requiresPosAutoEmit } from './pos-auto-print-policy';
import { MmToPxService } from './mm-to-px.service';
import { PrintDialogDetectorService } from './print-dialog-detector.service';
import {
  DirectPrintRequest,
  DirectPrintResult,
  DirectPrintService,
  LocalPrintRequest,
  MAX_UNANSWERED_IN_A_ROW,
  PrintUnansweredError,
} from '../vendix-print/direct-print.service';
import {
  LocalPrintDocument,
  PrintJob,
  PrintNotice,
  isCertificate,
} from '../vendix-print/vendix-print.models';
import {
  PrintGeometryMargins,
  resolvePrintGeometry,
} from '../../../core/lib/print-geometry';

/**
 * Defensive CSS injected into every gateway-rendered document. It never touches
 * `@page`: the backend owns paper and margins, this only stops an overflowing
 * image / table / long word from escaping the printable width.
 */
const GATEWAY_GUARD_STYLE =
  '<style data-vx-print-guard>' +
  'html,body{max-width:100%;overflow-wrap:anywhere;}' +
  'img,svg{max-width:100%;height:auto;}' +
  'table{table-layout:fixed;}' +
  '</style>';

/** Base guard stylesheet shared by every locally composed print document. */
const BASE_GUARD_CSS = `
            .vx-print-root *, .vx-print-root *::before, .vx-print-root *::after { box-sizing: border-box; max-width: 100%; }
            .vx-print-root table { table-layout: fixed; width: 100%; }
            .vx-print-root td, .vx-print-root th { overflow-wrap: anywhere; }
            .vx-print-root img, .vx-print-root svg, .vx-print-root canvas { max-width: 100%; height: auto; }
            .vx-print-root pre { white-space: pre-wrap; }`;

/**
 * Upper bound for the print iframe's `load` event. `document.write` + `close()`
 * fires it, but an engine that does not must never hang the print behind it.
 */
const DOCUMENT_READY_TIMEOUT_MS = 3_000;

/**
 * Upper bound for image decoding. A logo whose request never settles would
 * otherwise leave `img.decode()` pending forever and no dialog would ever open.
 */
const IMAGE_DECODE_TIMEOUT_MS = 15_000;

/**
 * QUI-1324 — rótulo pequeño de una cuenta que todavía no se ha pagado. Lo
 * comparten el tiquete del gateway (orden sin pagar) y el tiquete local del
 * carrito sin orden, para que el papel diga lo mismo en los dos caminos.
 * Estilos inline: viaja a un iframe sin las hojas de la app.
 */
export const PRE_BILL_NOTICE_HTML =
  '<div class="vx-pre-bill-notice" style="text-align:center;font-family:Arial,sans-serif;' +
  'font-size:10px;line-height:1.2;margin:0 0 4px;box-sizing:border-box;max-width:100%;">Pre-cuenta</div>';

/**
 * Backstop for removing the print iframe when `afterprint` never fires (it does
 * not on every engine, nor when the user dismisses the dialog with the window
 * chrome). Long on purpose: the `setTimeout(() => iframe.remove(), 1000)` that
 * every other emitter still uses is a race — a logo that takes more than a
 * second to decode gets torn down mid-dialog and the sheet comes out blank.
 */
const PRINT_CLEANUP_FALLBACK_MS = 60_000;

/**
 * QUI-1200 (r2 H1) — the sheet watermark layer the Print Gateway emits as the
 * first child of `.print-container`. It holds a single `<img>`, so the first
 * closing `</div>` ends it.
 */
const WATERMARK_LAYER = /<div class="vx-watermark-layer"[^>]*>[\s\S]*?<\/div>/;

/**
 * Why the job is being sent to the printer. It is NOT a presentation decision:
 * it is what makes `copies: 0` mean two different, both-correct things.
 *
 * - `explicit`: somebody pressed "Imprimir". They want paper, so a configured
 *   `0` is clamped to one copy — refusing to print after a click reads as a
 *   broken button.
 * - `automatic`: the flow prints on its own (auto-print after a sale). Here
 *   `0` is the merchant saying "do not print this document", and it is honoured.
 */
export type PrintTrigger = 'explicit' | 'automatic';

/**
 * Per-job escapes from the stored configuration. Every field is a deliberate
 * exception with a named reason; the normal path passes none of them.
 */
export interface PrintOverrides {
  /**
   * Renders a format the merchant has NOT saved yet — the settings preview is
   * the only legitimate caller.
   */
  format?: PrintFormat;
  /**
   * Copy count taken from a source more current than the session snapshot.
   * `receipts` reaches the browser through the `vendix_auth_state` snapshot,
   * which only rehydrates on re-login, so a backend-side batch that read the
   * live row passes the canonical number here.
   */
  copies?: number;
  /** Page margin in millimetres (sheets: at least 5 mm; rolls: top/bottom only). */
  marginMm?: number;
  /** Printable width of a roll in millimetres; clamped by the geometry kernel. */
  printableWidthMm?: number;
  /** Calibration ruler only: uses the whole printable width of the roll. */
  edgeToEdge?: boolean;
}

/**
 * The paper, resolved. Everything a caller could possibly need to know about
 * presentation, so it never has to look at settings itself.
 */
export interface ResolvedPrintConfig {
  document: PrintDocument;
  format: PrintFormat;
  /** Value of the CSS `@page size` rule. */
  pageSize: string;
  /** Physical paper (page) width in millimetres. */
  paperWidthMm: number;
  /**
   * @deprecated Alias of `paperWidthMm`, kept so older consumers keep compiling.
   * Do NOT size a body to it: use `contentWidthMm`.
   */
  readonly widthMm: number;
  /** Width a body must size itself to: paper minus side margins. */
  contentWidthMm: number;
  /** Width the printer head can physically print (rolls) or content (sheets). */
  printableWidthMm: number;
  /** Effective margin per side, in millimetres. */
  margins: PrintGeometryMargins;
  /**
   * Continuous roll (`size: <w>mm auto`): the sheet grows with the content, so
   * one block is always exactly one page. Fixed-height formats can fragment a
   * long body onto a second sheet, which is why a page count over `letter` is
   * only a lower bound.
   */
  isRoll: boolean;
  /**
   * Uniform summary of the page margin in mm (the largest side). Per-side
   * values live in `margins`.
   */
  marginMm: number;
  /** Copies resolved from settings. May be 0 — see `PrintTrigger`. */
  copies: number;
}

export interface PrintRequest {
  /**
   * Which document this is. The ONLY thing the caller decides about the paper:
   * format, `@page`, margin and copies are resolved from the store's
   * configuration for this document type.
   */
  document: PrintDocument;
  /**
   * Body of the document — the markup that goes inside `<body>`, without any
   * `<html>`, `<head>` or `@page` of its own.
   *
   * An array is a BATCH: each entry is laid out as its own page block and each
   * one is repeated `copies` times contiguously (doc1 ×C, doc2 ×C, …), so the
   * operator splits the stack by document instead of collating by hand.
   */
  body: string | readonly string[];
  /** Title of the print dialog / generated document. */
  title?: string;
  /**
   * Document-specific CSS, appended AFTER the base stylesheet so it wins.
   * The `@page` rule is not negotiable and is not part of this.
   */
  styles?: string;
  /** Defaults to `explicit`. See `PrintTrigger`. */
  trigger?: PrintTrigger;
  /** Deliberate, reasoned exceptions to the stored configuration. */
  overrides?: PrintOverrides;
  /**
   * Prints inside the sandboxed iframe (`PRINT_IFRAME_SANDBOX`). Only the test
   * prints of the Templates module set it; production prints keep the plain
   * iframe they always had (QUI-1199 r9 H7).
   */
  sandbox?: boolean;
  /**
   * Vendix Print: which sheet this is. On roll paper it goes to the store's ticket
   * printer when there is one; a withholding certificate, to its own sheet printer. Without it the job always opens the browser dialog,
   * and `apps/frontend/scripts/print-buttons.test.cjs` asks why.
   */
  direct?: DirectSheet;
}

/** Identifies a locally composed sheet for Vendix Print. */
export interface DirectSheet {
  document: LocalPrintDocument;
  documentId: number | string;
  orderId?: number;
  /**
   * The sheet can also be laid out on a roll with this extra CSS: with a ticket
   * printer it goes out on ticket paper even if its own paper is letter or A4.
   */
  rollStyles?: string;
}

export interface PrintResult {
  /** Bodies actually laid out. 0 means nothing reached the dialog. */
  documents: number;
  /** Sheets sent (`documents × copies`); exact only when `isRoll`. */
  pages: number;
  /** Copies effectively used, after the `PrintTrigger` clamp. */
  copies: number;
  /** Format the job was rendered for. */
  format: PrintFormat;
  /** Vendix Print already told the person how the job went; do not repeat it. */
  announced?: boolean;
  /** It went out through Vendix Print, without the browser dialog. */
  direct?: boolean;
}

export interface PrintBatchResult {
  printedIds: (number | string)[];
  failedIds: (number | string)[];
  /** Those of `failedIds` nobody answered for: the sheet may be out already. */
  unansweredIds?: (number | string)[];
}

/**
 * Legacy single-format mirrors that predate `receipts.printing`. Read as a
 * fallback so a store that never opened the new screen keeps printing exactly
 * as it did; `printing[doc]` always wins over them.
 */
interface LegacyPrintMirror {
  format?: PrintFormat;
  copies?: number;
}

function legacyMirror(
  document: PrintDocument,
  receipts: ReceiptsSettings | null,
): LegacyPrintMirror {
  switch (document) {
    case 'pos_ticket':
      return {
        format: receipts?.pos_ticket_format,
        copies: receipts?.pos_ticket_copies,
      };
    case 'invoice':
      return {
        format: receipts?.invoice_format,
        copies: receipts?.invoice_copies,
      };
    default:
      return {};
  }
}

/**
 * True when the document prints on a continuous roll (`@page { size: <w>mm auto }`),
 * the paper of the POS ticket. Only those prints feed the dialog reading (QUI-951).
 */
/**
 * QUI-1199 (D107) · Sandbox of the hidden print iframe of the Templates module's
 * test prints (opt-in with `sandbox: true`): no scripts,
 * forms or popups. `allow-same-origin` lets the parent write the document and
 * call print(); `allow-modals` is what lets print() start (without it the
 * browser ignores the call). No printed document needs scripts.
 */
export const PRINT_IFRAME_SANDBOX = 'allow-same-origin allow-modals';

export function isRollDocument(documentHtml: string): boolean {
  return /@page\s*\{[^}]*size\s*:\s*[\d.]+mm\s+auto\b/i.test(documentHtml);
}

/**
 * The single point of entry for printing anything from the web app.
 *
 * Before this service there were eleven independent emitters and exactly one of
 * them respected the store's configuration; the other ten hardcoded `@page
 * { size: A4; margin: 20mm }` and tore their iframe down after a fixed second.
 * The engine here is that one correct implementation, extracted verbatim from
 * `PosTicketService`:
 *
 * - the `@page` rule comes from `PRINT_PAGE_GEOMETRY`, never from a template;
 * - format / margin / copies come from `receipts.printing[document]`, per store
 *   and per document type, with `PRINT_DEFAULTS[document]` behind them;
 * - the job waits for the document to parse AND for every image to decode
 *   before calling `print()`, and the iframe is removed on `afterprint`.
 *
 * A caller says WHICH document it wants printed and hands over its body. It
 * decides nothing about the paper.
 */
@Injectable({ providedIn: 'root' })
export class DocumentPrintService {
  private readonly storeSettings = inject(StoreSettingsFacade);
  private readonly gatewayClient = inject(PrintGatewayClientService);
  private readonly mmToPx = inject(MmToPxService);
  private readonly printDialogDetector = inject(PrintDialogDetectorService);
  private readonly directPrint = inject(DirectPrintService);

  /** Gateway copy metadata is normalized before body expansion. */
  normalizeGatewayCopies(copies: unknown): number {
    if (typeof copies !== 'number' || !Number.isFinite(copies)) return 1;
    return Math.min(10, Math.max(1, Math.trunc(copies)));
  }

  /**
   * Materializes copies in the HTML body only. The document shell, head and
   * its styles remain byte-for-byte singletons; duplicating complete HTML
   * documents would create invalid nested documents and duplicate @page.
   */
  private expandGatewayHtmlCopies(documentHtml: string, copies: number): string {
    if (copies === 1) return documentHtml;

    const bodyMatch = documentHtml.match(/<body\b[^>]*>[\s\S]*?<\/body\s*>/i);
    if (!bodyMatch) {
      throw new Error('Print gateway HTML has no <body>; cannot safely expand multiple copies.');
    }

    const body = bodyMatch[0];
    const openingTag = body.match(/^<body\b[^>]*>/i)?.[0];
    const closingTag = body.match(/<\/body\s*>$/i)?.[0];
    if (!openingTag || !closingTag) {
      throw new Error('Print gateway HTML has an invalid <body>; cannot safely expand multiple copies.');
    }
    const content = body.slice(openingTag.length, body.length - closingTag.length);
    const expandedBody = `${openingTag}${this.composeBlocks([content], copies)}${closingTag}`;
    return documentHtml.replace(body, () => expandedBody);
  }

  /**
   * Single hook for every gateway-rendered document: expands copies and injects
   * the defensive overflow guard. Does not alter `@page`.
   */
  private prepareGatewayHtml(documentHtml: string, copies: number): string {
    return this.withGatewayPrintGuard(this.expandGatewayHtmlCopies(documentHtml, copies));
  }

  /** Injects `GATEWAY_GUARD_STYLE` once, last in `<head>` (idempotent). */
  withGatewayPrintGuard(documentHtml: string): string {
    if (documentHtml.includes('data-vx-print-guard')) return documentHtml;
    if (/<\/head\s*>/i.test(documentHtml)) {
      return documentHtml.replace(/<\/head\s*>/i, (m) => `${GATEWAY_GUARD_STYLE}${m}`);
    }
    if (/<body\b/i.test(documentHtml)) {
      return documentHtml.replace(/<body\b/i, (m) => `${GATEWAY_GUARD_STYLE}${m}`);
    }
    return `${GATEWAY_GUARD_STYLE}${documentHtml}`;
  }

  /**
   * Print Formats is the authority for automatic printing. Read the detail on
   * each decision (rather than trusting the auth/settings snapshot) so a
   * merchant's latest enable/auto-print choice is honoured. Manual printing
   * deliberately does not call this gate.
   *
   * POS ticket and POS e-invoice are opt-in (absent flag = off, R5), and the
   * POS e-invoice additionally needs `invoicing.pos.auto_emit` on (R6.2): it
   * cannot print by itself when it was not emitted by itself.
   *
   * Only the format detail is read fresh. `auto_emit` comes from the store
   * settings snapshot (`StoreSettingsFacade`), which a save in this tab
   * updates but a change made in another tab does not until reload. The
   * backend only emits automatically with `auto_emit` on, so a stale `true`
   * finds no issued e-invoice to print in the POS auto-print wait.
   */
  async canAutoPrint(formatType: PrintFormatType, timeoutMs?: number): Promise<boolean> {
    try {
      return await this.readAutoPrint(formatType, timeoutMs);
    } catch {
      // Fail closed: a settings/network failure must never trigger an
      // automatic print based on stale legacy settings.
      return false;
    }
  }

  /**
   * Same answer as `canAutoPrint`, but throws when the setting could not be read
   * (network, server error, timeout), so the caller can tell the cashier the
   * ticket did not print. A 4xx (no permission, no format) is a plain "no".
   */
  async readAutoPrint(formatType: PrintFormatType, timeoutMs?: number): Promise<boolean> {
    if (requiresPosAutoEmit(formatType) && !this.posAutoEmitOn()) return false;
    try {
      const detail = await firstValueFrom(
        this.gatewayClient.getFormatDetail(formatType).pipe(this.requestLimit(timeoutMs)),
      );
      return (
        detail.is_active &&
        isPaperAutoPrintOn(formatType, detail.definition?.paper?.auto_print)
      );
    } catch (error) {
      if (error instanceof HttpErrorResponse && error.status >= 400 && error.status < 500) return false;
      throw error;
    }
  }

  /** Cancels a gateway request that does not answer in time (no limit by default). */
  private requestLimit<T>(timeoutMs?: number): MonoTypeOperatorFunction<T> {
    return timeoutMs ? timeout<T, T>({ first: timeoutMs }) : identity;
  }

  /** `invoicing.pos.auto_emit` of the current store (default off). */
  private posAutoEmitOn(): boolean {
    const settings = this.storeSettings.settings?.() as
      | { invoicing?: { pos?: { auto_emit?: boolean } } }
      | null
      | undefined;
    return settings?.invoicing?.pos?.auto_emit === true;
  }

  /** Resolve fiscal routing first, then ask whether that final format may auto-print. */
  async canAutoPrintDocument(
    documentType: 'pos_order' | 'pos_invoice',
    documentId: number,
  ): Promise<boolean> {
    try {
      const resolved = await firstValueFrom(
        this.gatewayClient.resolveDocument(documentType, documentId, 'html'),
      );
      return await this.canAutoPrint(resolved.format_type);
    } catch {
      return false;
    }
  }

  /**
   * Resolves the paper for a document without printing it.
   *
   * Precedence: explicit override → `receipts.printing[document]` → the legacy
   * single-format mirror (`pos_ticket_format` and friends) → `PRINT_DEFAULTS`.
   * An unknown format falls back to the document's default rather than reaching
   * `@page` as a value the browser will silently ignore.
   */
  resolveConfig(
    document: PrintDocument,
    overrides?: PrintOverrides,
  ): ResolvedPrintConfig {
    const receipts = this.storeSettings.receipts();
    const configured = receipts?.printing?.[document];
    const legacy = legacyMirror(document, receipts ?? null);
    const fallback = PRINT_DEFAULTS[document];

    const requested =
      overrides?.format ?? configured?.format ?? legacy.format ?? fallback.format;
    const format: PrintFormat =
      requested && PRINT_PAGE_GEOMETRY[requested] ? requested : fallback.format;

    const requestedCopies =
      overrides?.copies ?? configured?.copies ?? legacy.copies ?? fallback.copies;
    const copies =
      typeof requestedCopies === 'number' && Number.isFinite(requestedCopies)
        ? Math.max(0, Math.trunc(requestedCopies))
        : 1;

    const requestedMargin =
      overrides?.marginMm ?? configured?.margin_mm ?? fallback.margin_mm;
    const geometry = resolvePrintGeometry({
      format,
      margin_mm:
        typeof requestedMargin === 'number' && Number.isFinite(requestedMargin)
          ? requestedMargin
          : null,
      printable_width_mm:
        overrides?.printableWidthMm ?? configured?.printable_width_mm ?? null,
      edge_to_edge: overrides?.edgeToEdge,
    });
    const { margins } = geometry;

    return {
      document,
      format,
      pageSize: geometry.page_size,
      paperWidthMm: geometry.paper_width_mm,
      get widthMm(): number {
        return geometry.paper_width_mm;
      },
      contentWidthMm: geometry.content_width_mm,
      printableWidthMm: geometry.printable_width_mm,
      margins,
      isRoll: geometry.is_roll,
      marginMm: Math.max(
        margins.top,
        margins.right,
        margins.bottom,
        margins.left,
      ),
      copies,
    };
  }

  /**
   * The full print document around one or more bodies, ready to hand to a
   * printer or to show as a preview.
   *
   * Exposed because the settings preview must review the EXACT document the
   * printer receives — `@page size` and `@media print` rules included. A
   * preview built by a second code path is how a merchant ends up approving a
   * bordered card on grey and printing something else.
   */
  buildDocumentHtml(
    config: ResolvedPrintConfig,
    bodyHtml: string,
    opts?: { title?: string; styles?: string },
  ): string {
    const { top, right, bottom, left } = config.margins;
    const margin = `${top}mm ${right}mm ${bottom}mm ${left}mm`;
    const content = `${config.contentWidthMm}mm`;

    return `
      <html>
        <head>
          <meta charset="utf-8">
          <title>${opts?.title ?? ''}</title>
          <style>
            /* Without an explicit @page size the driver falls back to its own
               default paper and centres an 80 mm ticket on a letter sheet. */
            @page { size: ${config.pageSize}; margin: ${margin}; }
            html, body { margin: 0; padding: 0; }
            .vx-print-root { width: ${content}; max-width: ${content}; margin: 0 auto; box-sizing: border-box; overflow-wrap: anywhere; }
            ${BASE_GUARD_CSS}
            @media print { html, body { background: #fff; } }
            ${opts?.styles ?? ''}
          </style>
        </head>
        <body><div class="vx-print-root">${bodyHtml}</div></body>
      </html>
    `;
  }

  /**
   * Resolves the paper, lays the bodies out and sends the job to the printer.
   *
   * Resolves once the document reached the print dialog with its images
   * decoded — not when the iframe was created.
   */
  async print(request: PrintRequest): Promise<PrintResult> {
    const config = this.resolveConfig(request.document, request.overrides);
    const bodies =
      typeof request.body === 'string' ? [request.body] : request.body;

    const copies =
      request.trigger === 'automatic' ? config.copies : Math.max(1, config.copies);

    if (!bodies.length || copies === 0) {
      return { documents: 0, pages: 0, copies: 0, format: config.format };
    }

    const paper = this.directPaper(request, config);
    if (request.direct && paper) {
      const { rollStyles = '', ...sheet } = request.direct;
      const sent = await this.sendSheet({
        ...sheet,
        title: request.title || 'Documento',
        html: this.buildDocumentHtml(paper, this.composeBlocks(bodies, 1), {
          title: request.title,
          styles: `${request.styles ?? ''}${rollStyles}`,
        }),
        copies,
        widthMm: paper.paperWidthMm,
        printableWidthMm: paper.printableWidthMm,
        contentWidthMm: paper.contentWidthMm,
        ...(request.trigger === 'automatic' && { automatic: true }),
      });
      if (sent) return { ...sent, documents: bodies.length, format: paper.format };
    }

    const documentHtml = this.buildDocumentHtml(
      config,
      this.composeBlocks(bodies, copies),
      { title: request.title, styles: request.styles },
    );

    await this.sendToPrinter(documentHtml, { sandbox: request.sandbox });

    return {
      documents: bodies.length,
      pages: bodies.length * copies,
      copies,
      format: config.format,
    };
  }

  /**
   * Paper a sheet goes to Vendix Print on: its own roll or, if it is a letter/A4
   * sheet that knows how to fit (`rollStyles`), the one of the store's tickets. A
   * certificate keeps its own letter/A4 page. `null` = only the browser can print it.
   */
  private directPaper(request: PrintRequest, own: ResolvedPrintConfig): ResolvedPrintConfig | null {
    if (request.direct && isCertificate(request.direct.document)) return own.isRoll ? null : own;
    if (own.isRoll) return own;
    if (!request.direct?.rollStyles || request.overrides?.format) return null;
    const ticket = this.resolveConfig('pos_ticket');
    return this.resolveConfig(request.document, {
      format: ticket.isRoll ? ticket.format : 'thermal_80',
      // The sheet margin (20 mm a side) would eat half of the roll.
      marginMm: 0,
      ...(ticket.isRoll && { printableWidthMm: ticket.printableWidthMm }),
    });
  }

  /**
   * Imprime un documento mediante el Print Gateway Centralizado del backend.
   * C.5 (R-5) — el `fallbackRequest` vive solo para papeles SIN dinero
   * (tiquete de despacho): ningún emisor de dinero lo pasa; si el gateway
   * falla, se retorna `null` y el caller muestra el error. Sin fallback
   * silencioso.
   */
  async printViaGateway(params: {
    formatType: PrintFormatType;
    documentId: number | string;
    title?: string;
    trigger?: PrintTrigger;
    fallbackRequest?: PrintRequest;
    /** Limit for each gateway request; past it the print counts as failed. */
    timeoutMs?: number;
    /** Vendix Print: no confirmation notice when everything goes well. */
    quiet?: boolean;
    /**
     * Rejects with `PrintUnansweredError` instead of returning `null` when Vendix
     * Print did not answer. For callers that print another way on `null`.
     */
    throwIfUnanswered?: boolean;
    /**
     * The caller already decided this automatic print with a setting that outranks
     * `paper.auto_print` (`dispatch.ticket_print`): skip that gate only.
     */
    autoPrintDecided?: boolean;
    /** See `DirectPrintRequest.occasion`. */
    occasion?: string;
    /** See `DirectPrintRequest.onceId`. */
    onceId?: string;
  }): Promise<PrintResult | null> {
    if (
      params.trigger === 'automatic' &&
      !params.autoPrintDecided &&
      !(await this.canAutoPrint(params.formatType, params.timeoutMs))
    ) {
      return {
        documents: 0,
        pages: 0,
        copies: 0,
        format: params.formatType as unknown as PrintFormat,
      };
    }

    try {
      const direct = await this.sendDirect({
        formatType: params.formatType,
        documentId: params.documentId,
        automatic: params.trigger === 'automatic',
        quiet: params.quiet ?? params.trigger === 'automatic',
        ...(params.occasion && { occasion: params.occasion }),
        ...(params.onceId && { onceId: params.onceId }),
      });
      if (direct) {
        if (!direct.browserDocuments.length) return direct.result;
        // Areas without a printer still print here, only with their own dishes.
        const rest = await this.printGatewayBatch({
          formatType: params.formatType,
          documentIds: direct.browserDocuments,
          timeoutMs: params.timeoutMs,
          browserOnly: true,
        });
        return rest && !rest.failedIds.length ? direct.result : null;
      }
    } catch (err) {
      // Nobody answered: the sheet may be queued already, so the browser must
      // not print it too. The caller reports it as a failed print.
      if (params.throwIfUnanswered) throw err;
      console.error(`[DocumentPrintService] Vendix Print sin respuesta (${params.formatType}):`, err);
      return null;
    }

    try {
      const response = await firstValueFrom(
        this.gatewayClient
          .renderDocument(params.formatType, params.documentId, 'html')
          .pipe(this.requestLimit(params.timeoutMs)),
      );

      if (response && response.html) {
        // [print-editor-dsk P2.3] Use the format from the REQUEST instead of
        // reverse-engineering it from width_mm. The width-only heuristic could
        // mis-report a 76mm POS format as thermal_58; the format the gateway
        // was asked for is the source of truth.
        const requestedFormat = params.formatType as unknown as PrintFormat;
        const copies = this.normalizeGatewayCopies(response.copies);
        await this.sendToPrinter(this.prepareGatewayHtml(response.html, copies));
        return {
          documents: 1,
          pages: copies,
          copies,
          format: requestedFormat,
        };
      }
    } catch (err) {
      if (this.isForbiddenError(err)) {
        // An inactive format is a policy decision, not a gateway outage.
        // Never bypass it by rendering a local fallback, even for manual jobs.
        return null;
      }
      console.warn(
        `[DocumentPrintService] Error en Print Gateway para ${params.formatType}, aplicando fallback local:`,
        err,
      );
    }

    // Fallback a renderizado local en el navegador
    if (params.formatType === 'dispatch_ticket' && params.fallbackRequest) {
      return this.print({
        ...params.fallbackRequest,
        trigger: params.trigger ?? 'explicit',
      });
    }

    return null;
  }

  /**
   * Prints several documents of ONE gateway format: in order through Vendix Print
   * when that format has a printer; whatever does not, in a single print dialog.
   *
   * Each document is rendered by the Print Gateway with the merchant's
   * configured format (same `/render` call as `printViaGateway`), in series.
   * The first rendered document provides the `<head>` (styles, `@page`); the
   * bodies of all of them are laid out with `composeBlocks`, so every document
   * (and every configured copy) starts on a new sheet.
   *
   * No local fallback: a document that fails to render is reported in
   * `failedIds` and the rest still print. An inactive format (403) aborts the
   * whole batch and returns `null`, like `printViaGateway`.
   */
  async printGatewayBatch(params: {
    formatType: PrintFormatType;
    documentIds: readonly (number | string)[];
    title?: string;
    timeoutMs?: number;
    /** Skips Vendix Print: it already said these have no printer. */
    browserOnly?: boolean;
  }): Promise<PrintBatchResult | null> {
    const direct: PrintBatchResult & { rest: readonly (number | string)[] } = params.browserOnly
      ? { printedIds: [], failedIds: [], rest: params.documentIds }
      : await this.sendBatchDirect(params.formatType, params.documentIds);
    const printedIds: (number | string)[] = [...direct.printedIds];
    const failedIds: (number | string)[] = [...direct.failedIds];
    const unanswered = direct.unansweredIds && { unansweredIds: direct.unansweredIds };
    if (!direct.rest.length) return { printedIds, failedIds, ...unanswered };
    const blocks: string[] = [];
    let shell: string | null = null;

    for (const documentId of direct.rest) {
      try {
        const response = await firstValueFrom(
          this.gatewayClient
            .renderDocument(params.formatType, documentId, 'html')
            .pipe(this.requestLimit(params.timeoutMs)),
        );
        const html = response?.html;
        const parts = html ? this.splitGatewayBody(html) : null;
        if (!html || !parts) {
          failedIds.push(documentId);
          continue;
        }
        shell ??= html;
        const copies = this.normalizeGatewayCopies(response.copies);
        for (let copy = 0; copy < copies; copy++) blocks.push(parts.content);
        printedIds.push(documentId);
      } catch (err) {
        if (this.isForbiddenError(err) && !direct.printedIds.length) return null;
        console.warn(
          `[DocumentPrintService] Print Gateway no renderizó ${params.formatType} #${documentId}:`,
          err,
        );
        failedIds.push(documentId);
      }
    }

    if (!shell || blocks.length === 0) {
      return { printedIds: direct.printedIds, failedIds, ...unanswered };
    }

    const parts = this.splitGatewayBody(shell)!;
    const combined = shell.replace(
      parts.body,
      () => `${parts.opening}${this.composeBlocks(blocks, 1)}${parts.closing}`,
    );
    // A bulk job can block print() for seconds while Chrome lays out hundreds
    // of pages even with kiosk printing, so it would misread as "dialog".
    await this.sendToPrinter(this.withGatewayPrintGuard(combined), {
      detectDialog: false,
    });
    return { printedIds, failedIds, ...unanswered };
  }

  /**
   * Sends a batch to Vendix Print one by one, in the requested order, and says it
   * once at the end. Without a printer the rest goes to the browser: they share
   * format and template. One the server rejected goes there alone. When nobody
   * answers several in a row it stops: the ones left were not sent and count as failed.
   */
  private async sendBatchDirect(
    formatType: PrintFormatType,
    documentIds: readonly (number | string)[],
  ): Promise<PrintBatchResult & { rest: (number | string)[] }> {
    const printedIds: (number | string)[] = [];
    const failedIds: (number | string)[] = [];
    const unansweredIds: (number | string)[] = [];
    const jobs: PrintJob[] = [];
    const rest: (number | string)[] = [];
    let unansweredInARow = 0;
    for (const [index, documentId] of documentIds.entries()) {
      try {
        const sent = await this.directPrint.send({
          formatType,
          documentId,
          automatic: false,
          silent: true,
        });
        unansweredInARow = 0;
        if (!sent) {
          rest.push(...documentIds.slice(index));
          break;
        }
        if (!sent.jobs.length) {
          rest.push(documentId);
          continue;
        }
        jobs.push(...sent.jobs);
        printedIds.push(documentId);
      } catch (err) {
        // Nobody answered: it may be queued already, so the browser must not print it.
        console.error(`[DocumentPrintService] Vendix Print sin respuesta (${formatType}):`, err);
        failedIds.push(documentId);
        if (!(err instanceof PrintUnansweredError)) continue;
        unansweredIds.push(documentId);
        if (++unansweredInARow === MAX_UNANSWERED_IN_A_ROW) {
          failedIds.push(...documentIds.slice(index + 1));
          break;
        }
      }
    }
    if (jobs.length) await this.directPrint.announce(jobs, null);
    return { printedIds, failedIds, ...(unansweredIds.length && { unansweredIds }), rest };
  }

  /** Splits a gateway HTML document into its `<body>` tag pair and content. */
  private splitGatewayBody(
    documentHtml: string,
  ): { body: string; opening: string; content: string; closing: string } | null {
    const body = documentHtml.match(/<body\b[^>]*>[\s\S]*?<\/body\s*>/i)?.[0];
    if (!body) return null;
    const opening = body.match(/^<body\b[^>]*>/i)?.[0];
    const closing = body.match(/<\/body\s*>$/i)?.[0];
    if (!opening || !closing) return null;
    return {
      body,
      opening,
      content: body.slice(opening.length, body.length - closing.length),
      closing,
    };
  }

  /**
   * QUI-1324 — resuelve el destino de impresión. Con `includePaymentStatus`
   * pide además `payment_pending`. Si el backend todavía no conoce el campo
   * (despliegue escalonado: el `ValidationPipe` rechaza propiedades no
   * declaradas con 400), reintenta sin él: el tiquete sale sin rótulo, como
   * con un backend anterior, en vez de dejar el botón sin imprimir.
   */
  private async resolveForPrint(
    documentType: 'pos_order' | 'pos_invoice',
    documentId: number,
    includePaymentStatus: boolean,
  ): Promise<ResolvedPrintDocument> {
    if (!includePaymentStatus) {
      return firstValueFrom(this.gatewayClient.resolveDocument(documentType, documentId, 'html'));
    }
    try {
      return await firstValueFrom(
        this.gatewayClient.resolveDocument(documentType, documentId, 'html', {
          includePaymentStatus: true,
        }),
      );
    } catch (err) {
      if ((err as { status?: number } | null)?.status !== 400) throw err;
      return firstValueFrom(this.gatewayClient.resolveDocument(documentType, documentId, 'html'));
    }
  }

  /**
   * [print-fiscal-gate P3] — Single entry FE para imprimir un documento POS.
   *
   * 1. Consulta `/resolve-for-document` para que el backend decida formato y
   *    documentId según el estado fiscal real de la tienda (no la presencia
   *    póstuma de una factura en la orden, como hacía el switch legacy).
   * 2. Llama a `/render` con esa decisión y entrega el HTML al motor de impresión.
   * 3. SIN fallback silencioso: si el gateway falla, eleva el error al caller.
   *
   * Reemplaza los call-sites previos que decidían formato client-side
   * (`pos-ticket.service.ts:238`, `order-ticket.service.ts:83`).
   */
  async resolveAndPrint(params: {
    documentType: 'pos_order' | 'pos_invoice';
    documentId: number;
    title?: string;
    trigger?: PrintTrigger;
    /**
     * QUI-1324 — «Imprimir ticket»: si el backend dice que la cuenta sigue sin
     * pagar (`payment_pending`), el tiquete POS sale con un «Pre-cuenta»
     * pequeño. La FE nunca se rotula. Sin la opción (post-venta, masiva) el
     * papel sale como siempre.
     */
    markPreBill?: boolean;
    /** Automatic only: the format whose store setting decides, instead of the resolved one. */
    autoPrintFormat?: PrintFormatType;
    /** Automatic only: reject when the store setting cannot be read, instead of printing nothing silently. */
    failOnUnknownAutoPrint?: boolean;
    /** The caller reports the result: Vendix Print only warns about an offline computer. */
    quiet?: boolean;
  }): Promise<PrintResult> {
    const resolved = await this.resolveForPrint(
      params.documentType,
      params.documentId,
      params.markPreBill === true,
    );

    const autoPrintFormat = params.autoPrintFormat ?? resolved.format_type;
    if (
      params.trigger === 'automatic' &&
      !(await (params.failOnUnknownAutoPrint
        ? this.readAutoPrint(autoPrintFormat)
        : this.canAutoPrint(autoPrintFormat)))
    ) {
      return {
        documents: 0,
        pages: 0,
        copies: 0,
        format: resolved.format_type as unknown as PrintFormat,
      };
    }

    // QUI-1324 — cuenta sin pagar: «Pre-cuenta» pequeño al inicio del tiquete
    // (encima del recuadro de copia informativa cuando la tienda tiene FE).
    const isPreBill =
      params.markPreBill === true &&
      resolved.payment_pending === true &&
      resolved.format_type === 'pos_sale_ticket';
    const notices: PrintNotice[] = [];
    if (resolved.reason === 'fe_pending_emission') notices.push('fe_pending');
    if (isPreBill) notices.push('pre_bill');

    // One document, one sheet: it goes whole to Vendix Print or to the browser.
    // If nobody answers this rejects, like any other failure of this method.
    const direct = await this.sendDirect({
      formatType: resolved.format_type,
      documentId: resolved.document_id,
      automatic: params.trigger === 'automatic',
      quiet: params.quiet === true || params.trigger === 'automatic',
      notices,
    });
    if (direct) return direct.result;

    const response = await firstValueFrom(
      this.gatewayClient.renderDocument(
        resolved.format_type,
        resolved.document_id,
        resolved.engine,
      ),
    );

    if (!response?.html) {
      throw new Error(
        `Print gateway devolvió respuesta sin HTML para ${resolved.format_type} doc ${resolved.document_id}`,
      );
    }

    if (resolved.reason === 'fe_pending_emission') {
      // Tienda FE-capaz sin factura emitida: el gate devuelve el ticket como
      // salida honesta (`fe_pending_emission`). Rotularlo evita que el cliente
      // lo confunda con la factura electrónica que viene después. Se conserva
      // también en la pre-cuenta: la leyenda del pie que dice que no es FE la
      // puede apagar el comercio en el Hub.
      response.html = this.withPendingFeNotice(response.html);
    }
    if (isPreBill) {
      response.html = this.withPreBillNotice(response.html);
    }

    const requestedFormat = resolved.format_type as unknown as PrintFormat;
    const copies = this.normalizeGatewayCopies(response.copies);
    await this.sendToPrinter(this.prepareGatewayHtml(response.html, copies));
    return {
      documents: 1,
      pages: copies,
      copies,
      format: requestedFormat,
    };
  }

  /**
   * Vendix Print: sends the document to the printer the store assigned to it.
   * `null` = print it here with the browser, as always.
   */
  private async sendDirect(
    request: DirectPrintRequest,
  ): Promise<{ result: PrintResult; browserDocuments: string[] } | null> {
    const sent = await this.directPrint.send(request);
    if (!sent) return null;
    const copies = (job: PrintJob) => this.normalizeGatewayCopies(job.copies);
    return {
      result: {
        documents: sent.jobs.length ? 1 : 0,
        pages: sent.jobs.reduce((sum, job) => sum + copies(job), 0),
        copies: sent.jobs.length ? copies(sent.jobs[0]) : 0,
        format: request.formatType as PrintFormat,
        announced: sent.announced,
        direct: true,
      },
      browserDocuments: sent.browserDocuments,
    };
  }

  /**
   * Only through Vendix Print. `false` = nothing was sent: the caller shows the
   * document its own way. Rejects with `PrintUnansweredError` if nobody answered.
   */
  async printDirectOnly(
    formatType: PrintFormatType,
    documentId: number | string,
  ): Promise<boolean> {
    return !!(await this.sendDirect({ formatType, documentId, automatic: false }));
  }

  /** Vendix Print, for a sheet composed by the screen. `null` = browser. */
  private async sendSheet(request: LocalPrintRequest): Promise<Omit<PrintResult, 'format'> | null> {
    const copies = this.normalizeGatewayCopies(request.copies);
    const sent = await this.directPrint.sendLocal({ ...request, copies });
    if (!sent) return null;
    const [job] = sent.jobs;
    // Cerró la pregunta de dónde imprimir: no sale en ninguna parte.
    if (!job) return { documents: 0, pages: 0, copies: 0, announced: true };
    return { documents: 1, pages: job.copies, copies: job.copies, announced: sent.announced };
  }

  /**
   * One document of a batch the caller assembles itself (bulk orders): silent, the
   * caller announces the whole batch with `announceDirect`. `null` = browser.
   */
  async sendOneOfBatch(
    formatType: PrintFormatType,
    documentId: number | string,
    notices: PrintNotice[] = [],
  ): Promise<DirectPrintResult | null> {
    const sent = await this.directPrint.send({
      formatType,
      documentId,
      automatic: false,
      silent: true,
      notices,
    });
    return sent?.jobs.length ? sent : null;
  }

  /** Warns if a computer of the batch is offline; silent when everything is fine. */
  announceDirect(jobs: PrintJob[]): Promise<boolean> {
    return this.directPrint.announce(jobs, null);
  }

  private isForbiddenError(error: unknown): boolean {
    if (!error || typeof error !== 'object') return false;
    const candidate = error as { status?: unknown; error?: { status?: unknown } };
    return candidate.status === 403 || candidate.error?.status === 403;
  }

  /**
   * Imprime un documento HTML COMPLETO ya compuesto por el llamador —
   * `<html>`, `<head>`, su propio `@page` y su propio `<body>`.
   *
   * A diferencia de `print()`, aquí el llamador decide el papel: se usa cuando
   * el documento NO es un recibo configurable por `receipts.printing` sino una
   * pieza con geometría propia (un cartel A4 de QR de mesa, por ejemplo).
   *
   * El valor de este seam es heredar el motor correcto: la espera a que el
   * documento parsee y a que CADA imagen haga fetch + decode antes de abrir el
   * diálogo. Llamar `print()` justo después de `doc.close()` —lo que hacen los
   * emisores no migrados— dispara la impresión antes de que el logo remoto
   * (S3) haya llegado: la vista previa en pantalla SÍ lo muestra porque el
   * iframe vive lo suficiente, pero el papel sale sin él.
   */
  async printHtmlDocument(documentHtml: string): Promise<void> {
    await this.sendToPrinter(documentHtml);
  }

  /**
   * Imprime directamente un HTML completo compilado por el Print Gateway (ej: preview o render directo)
   */
  async printGatewayHtml(
    documentHtml: string,
    copies = 1,
    options: {
      detectDialog?: boolean;
      sandbox?: boolean;
      /** Vendix Print: which sheet this is and the paper the server composed it for. */
      direct?: DirectSheet & {
        title: string;
        geometry?: {
          paper_width_mm: number;
          printable_width_mm: number;
          content_width_mm: number;
          is_roll: boolean;
        };
      };
    } = {},
  ): Promise<void> {
    const normalizedCopies = this.normalizeGatewayCopies(copies);
    if (options.direct?.geometry?.is_roll) {
      const { geometry, ...sheet } = options.direct;
      const sent = await this.sendSheet({
        ...sheet,
        html: this.withGatewayPrintGuard(documentHtml),
        copies: normalizedCopies,
        widthMm: geometry.paper_width_mm,
        printableWidthMm: geometry.printable_width_mm,
        contentWidthMm: geometry.content_width_mm,
      });
      if (sent) return;
    }
    const prepared = this.prepareGatewayHtml(documentHtml, normalizedCopies);
    // `detectDialog: false`: a print launched from the template
    // editor (test print, «Guardar como PDF») is not a cashier's reading of how
    // this device prints, so it must not feed `printDialogDetector`.
    if (options.detectDialog === false) {
      await this.sendToPrinter(prepared, { detectDialog: false, sandbox: options.sandbox });
      return;
    }
    await this.sendToPrinter(prepared, { sandbox: options.sandbox });
  }

  /**
   * Inserta un rótulo de copia no fiscal al inicio del `<body>`. Estilos
   * inline a propósito: este HTML viaja a un iframe de impresión sin las
   * hojas del Hub, así que ninguna clase externa aplicaría.
   */
  private withPendingFeNotice(documentHtml: string): string {
    const notice =
      '<div style="border:1.5px dashed #000;text-align:center;font-family:Arial,sans-serif;' +
      'font-size:11px;font-weight:bold;padding:6px;margin:0 0 8px;box-sizing:border-box;max-width:100%;overflow-wrap:anywhere;">' +
      'COPIA INFORMATIVA — NO ES FACTURA ELECTRÓNICA</div>';
    if (/<body[^>]*>/i.test(documentHtml)) {
      return documentHtml.replace(/<body[^>]*>/i, (m) => `${m}${notice}`);
    }
    return `${notice}${documentHtml}`;
  }

  /** QUI-1324 — inserta el «Pre-cuenta» pequeño al inicio del `<body>`. */
  private withPreBillNotice(documentHtml: string): string {
    if (/<body[^>]*>/i.test(documentHtml)) {
      return documentHtml.replace(/<body[^>]*>/i, (m) => `${m}${PRE_BILL_NOTICE_HTML}`);
    }
    return `${PRE_BILL_NOTICE_HTML}${documentHtml}`;
  }

  /**
   * Lays bodies and their copies out as page blocks.
   *
   * Browsers expose no copy count to `window.print()`, so extra copies are
   * extra pages. Every block but the very first opens a new sheet — the same
   * rule for the second copy of one document and for the next document of a
   * batch.
   */
  private composeBlocks(bodies: readonly string[], copies: number): string {
    const repeated: string[] = [];
    for (const body of bodies) {
      for (let copy = 0; copy < copies; copy++) repeated.push(body);
    }

    return this.withOneSheetWatermark(repeated)
      .map((body, index) =>
        index === 0 ? body : `<div style="break-before: page; page-break-before: always;">${body}</div>`,
      )
      .join('');
  }

  /**
   * QUI-1200 (r2 H1) — on a sheet the watermark layer is `position: fixed`
   * when printing, so the browser paints it on EVERY page of the job. Copies
   * and batches put several bodies in one job, and each body brings its own
   * layer: they would stack (opacity `1 - (1 - o)^N`) until the text is
   * unreadable. The combined job therefore keeps one fixed layer when every
   * body carries the same one; when the layers differ (or some body has none)
   * each layer stays inside its own document as `absolute`, so it never
   * reaches another document's pages. A roll layer is already `absolute`
   * inside its ticket and is left alone.
   */
  private withOneSheetWatermark(bodies: readonly string[]): string[] {
    if (bodies.length < 2 || !bodies.some((body) => body.includes('print-container is-sheet'))) {
      return [...bodies];
    }
    const layers = bodies.map((body) => body.match(WATERMARK_LAYER)?.[0] ?? null);
    if (layers.every((layer) => layer === null)) return [...bodies];
    if (layers.every((layer) => layer === layers[0])) {
      return bodies.map((body, index) => (index === 0 ? body : body.replace(WATERMARK_LAYER, '')));
    }
    return bodies.map((body) =>
      body.replace(WATERMARK_LAYER, (layer) =>
        layer.replace('<div class="vx-watermark-layer"', '<div class="vx-watermark-layer" style="position: absolute;"'),
      ),
    );
  }

  /**
   * Writes a full print document into a hidden iframe and sends it to the
   * printer, waiting for the document and its images first.
   *
   * `detectDialog: false` skips the dialog/direct reading (QUI-951) for jobs
   * whose print() can block long without any dialog (bulk printing). Sheet
   * documents are never read either: a multi-page letter invoice can block
   * print() for seconds in kiosk mode, and the reading targets the POS ticket.
   */
  private async sendToPrinter(
    documentHtml: string,
    options: { detectDialog?: boolean; sandbox?: boolean } = {},
  ): Promise<void> {
    const iframe = window.document.createElement('iframe');
    // QUI-1199 (D107, r9 H7): a test print of a draft from the Templates
    // editors runs sandboxed (no scripts, forms or popups; `allow-same-origin`
    // lets the parent read the document and call print(), `allow-modals` allows
    // the dialog). Production prints keep the plain iframe they always had.
    // Set BEFORE the iframe is attached.
    if (options.sandbox) iframe.setAttribute('sandbox', PRINT_IFRAME_SANDBOX);
    iframe.style.position = 'fixed';
    iframe.style.width = '0';
    iframe.style.height = '0';
    iframe.style.border = 'none';
    iframe.style.opacity = '0';
    window.document.body.appendChild(iframe);

    const doc = iframe.contentDocument || iframe.contentWindow?.document;
    if (!doc) {
      // Rechaza en vez de resolver en silencio: no se envió nada a la
      // impresora, y quien cuenta lo enviado (la impresión por lote) lo daría
      // por impreso.
      iframe.remove();
      throw new Error('No se pudo preparar el documento de impresión.');
    }

    doc.open();
    doc.write(documentHtml);
    doc.close();

    await this.awaitDocumentReady(iframe, doc);

    const view = iframe.contentWindow;
    // Registered BEFORE print() because print() blocks on the dialog and
    // `afterprint` can fire the moment it returns.
    this.removeAfterPrint(iframe, view);
    view?.focus();
    if (!view) return;

    // How long print() blocked tells whether this device shows the browser
    // dialog or prints directly (kiosk printing) — QUI-951.
    const startedAt = performance.now();
    view.print();
    if (options.detectDialog === false || !isRollDocument(documentHtml)) return;
    try {
      this.printDialogDetector.recordPrintDuration(performance.now() - startedAt);
    } catch {
      // The reading is a hint for the cashier; it never fails a print job.
    }
  }

  /**
   * Blocks until the document is parsed and every image is decoded.
   *
   * Calling `print()` right after `doc.close()` — what the unmigrated emitters
   * do — is before the logo has been fetched: the on-screen preview shows it
   * (it lives long enough) while the paper comes out without it. Both waits are
   * capped: a broken or hanging image must not make the document unprintable.
   */
  private async awaitDocumentReady(
    iframe: HTMLIFrameElement,
    doc: Document,
  ): Promise<void> {
    if (doc.readyState !== 'complete') {
      await new Promise<void>((resolve) => {
        const done = () => resolve();
        iframe.addEventListener('load', done, { once: true });
        setTimeout(done, DOCUMENT_READY_TIMEOUT_MS);
      });
    }

    const images = Array.from(doc.images);
    if (!images.length) return;

    await Promise.race([
      Promise.all(images.map((img) => this.awaitImage(img))),
      new Promise<void>((resolve) =>
        setTimeout(resolve, IMAGE_DECODE_TIMEOUT_MS),
      ),
    ]);
  }

  /**
   * Resolves when an image is fetched AND decoded — or when it has definitively
   * failed. Never rejects: a broken logo must degrade to a document without a
   * logo, not cancel a 600-page job.
   */
  private awaitImage(img: HTMLImageElement): Promise<void> {
    const fetched = img.complete
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          img.addEventListener('load', () => resolve(), { once: true });
          img.addEventListener('error', () => resolve(), { once: true });
        });

    return fetched.then(() =>
      typeof img.decode === 'function'
        ? img.decode().catch(() => undefined)
        : undefined,
    );
  }

  /**
   * Tears the iframe down once printing is over. `afterprint` is the fast path
   * (it does not fire on every engine) and the long timeout is the guarantee.
   */
  private removeAfterPrint(
    iframe: HTMLIFrameElement,
    view: Window | null,
  ): void {
    let fallback: ReturnType<typeof setTimeout> | undefined;
    let removed = false;

    const remove = () => {
      if (removed) return;
      removed = true;
      if (fallback !== undefined) clearTimeout(fallback);
      iframe.remove();
    };

    view?.addEventListener('afterprint', remove, { once: true });
    fallback = setTimeout(remove, PRINT_CLEANUP_FALLBACK_MS);
  }
}
