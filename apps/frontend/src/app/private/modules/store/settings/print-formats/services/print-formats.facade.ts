import { Injectable, inject, signal, computed } from '@angular/core';
import { DomSanitizer, SafeHtml } from '@angular/platform-browser';
import { firstValueFrom, type Observable } from 'rxjs';
import {
  PrintFormatType,
  StorePrintFormatSummary,
  StorePrintFormatDetail,
  PrintFormatDefinition,
  PrintFieldDefinition,
  PrintTemplate,
  PrintLibraryTemplateDetail,
  PrintRecentDocument,
  PrintPreviewMode,
  PrintSelectedElement,
  PrintAnnexValidationSummary,
  PrintPreviewResponse,
} from '../../../../../../core/models/print-formats.model';
import { PrintGatewayClientService } from '../../../../../../shared/services/print/print-gateway-client.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import type { TemplateSaveRequestOptions } from '../../../../../../shared/constants/templates-module.constant';
import { PrintAnnexValidatorService } from './print-annex-validator.service';
import { fiscalMisplacedImageSectionIds, isFiscalPrintFormat } from '../../../../../../core/lib/print-image';
import type { TicketLogoSizeChoice } from '../../../../../../core/lib/print-logo-size';
import { preparePosSaleTicketDraft, sortSectionsByOrder } from './section-field-catalog';
import {
  POS_DISCLAIMER_REQUIRED_MESSAGE,
  collectDraftSaveBlockers,
  hasPosDisclaimer,
} from './draft-save-blockers';

/** Removes every `<script>` block of the backend render (its legacy click bridge). */
export function stripPreviewScripts(html: string): string {
  return html.replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, '');
}

/**
 * Zoom range of the paper preview. The low end lets a letter or A4 sheet
 * (~816 px at 100 %) fit a 360 px phone column without horizontal scroll.
 */
export const PRINT_PREVIEW_ZOOM_MIN = 25;
export const PRINT_PREVIEW_ZOOM_MAX = 200;

/** The logo as the paper preview loaded it (QUI-1442). */
export interface PrintPreviewLogo {
  width_px: number;
  height_px: number;
  /** `false`: the store has no logo and Vendix's prints in its place. */
  own: boolean;
  /** An SVG has no pixels to run short of. */
  vector: boolean;
}

@Injectable({
  providedIn: 'root',
})
export class PrintFormatsFacade {
  private readonly client = inject(PrintGatewayClientService);
  private readonly toast = inject(ToastService);
  private readonly annexValidator = inject(PrintAnnexValidatorService);
  private readonly sanitizer = inject(DomSanitizer);

  // State Signals
  readonly formats = signal<StorePrintFormatSummary[]>([]);
  readonly selectedFormatDetail = signal<StorePrintFormatDetail | null>(null);
  /**
   * QUI-1199 (P9): library template open in the editor (`print/library/:id`);
   * null while the editor shows a format of the store (`print/:formatType`).
   */
  readonly editingTemplate = signal<PrintLibraryTemplateDetail | null>(null);
  /** Why the editor could not open what was asked; shown in place of its body. */
  readonly editorError = signal<string | null>(null);
  /** The definition as last opened or saved: anything else is unsaved. */
  private readonly savedDefinition = signal<string | null>(null);
  readonly draftDefinition = signal<PrintFormatDefinition | null>(null);
  /**
   * QUI-1199: the definition as the editor opened it or last saved it.
   * The variable check sends it as the baseline, so what was already saved
   * never blocks a save and only what the person adds does.
   */
  readonly baselineDefinition = computed<PrintFormatDefinition | null>(() => {
    const saved = this.savedDefinition();
    return saved === null ? null : (JSON.parse(saved) as PrintFormatDefinition);
  });
  readonly previewHtml = signal<string>('');
  /**
   * The backend render without its legacy click bridge (`<script>`): what the
   * paper shows, and what «Prueba de impresión» sends to the browser dialog, so
   * neither runs a script in this origin.
   */
  readonly printableHtml = computed<string>(() => stripPreviewScripts(this.previewHtml()));
  /** Trusted only because previewHtml is populated exclusively by the backend render response. */
  readonly safePreviewHtml = computed<SafeHtml | null>(() => {
    const html = this.printableHtml();
    // Preserve backend-authored CSS/head markup; sandboxed previews never
    // execute scripts or inline event handlers.
    return html ? this.sanitizer.bypassSecurityTrustHtml(html) : null;
  });
  readonly previewWidthMm = signal<number>(80);
  readonly previewIsRoll = signal<boolean>(true);
  /** Ancho imprimible (mm) devuelto por el último preview válido; null si el backend no lo envió. */
  readonly previewPrintableWidthMm = signal<number | null>(null);
  /** Mensaje del último preview rechazado por configuración de papel inválida; null si el último fue bueno. */
  readonly previewConfigError = signal<string | null>(null);
  /**
   * QUI-1199: why the last preview of the current draft failed for any
   * other reason (500, network, other 4xx); null while it is fine. The paper
   * shows it with «Reintentar» and the print actions stay off, since the paper
   * would no longer be what the editor holds.
   */
  readonly previewError = signal<string | null>(null);
  /**
   * Name of the template the real document is reprinted with, when its profile
   * froze one and the preview shows it (D105); null otherwise.
   */
  readonly previewProfileTemplate = signal<{ name: string | null } | null>(null);
  /** The document chosen for the preview could not be read: it shows sample data. */
  readonly previewSampleFallback = signal(false);
  /** Null until the paper shows a logo. */
  readonly previewLogo = signal<PrintPreviewLogo | null>(null);
  readonly isLoading = signal<boolean>(false);
  readonly isSaving = signal<boolean>(false);
  /** Error of the last failed save (a 422 carries the invalid variables to mark); null after a success. */
  readonly lastSaveError = signal<unknown>(null);
  readonly isPreviewLoading = signal<boolean>(false);
  /** A draft change waits out the 300 ms debounce: the paper still shows the previous render. */
  readonly isPreviewScheduled = signal<boolean>(false);
  readonly previewMode = signal<PrintPreviewMode>('dummy');
  readonly selectedRegionId = signal<string | null>(null);
  readonly libraryTemplates = signal<PrintTemplate[]>([]);
  /** The library modal shows its own loading and error, apart from the editor's. */
  readonly libraryLoading = signal<boolean>(false);
  readonly libraryError = signal<string | null>(null);
  readonly zoomLevel = signal<number>(100);
  /** [print-editor-dsk P3.3] — Most-recent sample documents for the active format. */
  readonly recentDocuments = signal<PrintRecentDocument[]>([]);
  /** [print-editor-dsk P3.3] — Document id currently feeding the preview, or null for fabricated sample data. */
  readonly previewDocumentId = signal<number | null>(null);

  /**
   * [print-editor-dsk P3.4] — Debounce handle for `refreshPreview`. Cancellable
   * by clearing the timeout (see `refreshPreview`).
   */
  private previewDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * [print-editor-dsk P3.4] — Generation counter to discard stale preview
   * responses when the user keeps typing/changing draft before the debounce
   * settles. The latest `refreshPreviewNow` always wins.
   */
  private previewGeneration = 0;
  /**
   * QUI-1199: cancels the preview request still in flight. A newer
   * draft makes it stale, so its HTTP call is dropped (the browser aborts it)
   * instead of letting renders pile up on the backend while someone types.
   */
  private cancelInFlightPreview: (() => void) | null = null;
  /**
   * QUI-1199: generation of the last open (`selectFormat`,
   * `openLibraryTemplate`, `clearSelection`). A response of an older open
   * arrives late and is ignored instead of stepping on the template shown now.
   */
  private openGeneration = 0;
  /**
   * QUI-1199: grows with every draft that opens, so the paper can fit
   * its zoom to the column once per open (and not on every render).
   */
  readonly openToken = signal<number>(0);

  /**
   * QUI-1200 (D8): an organization template is shared by every store, and a
   * gallery image belongs to one store, so only the store logo goes there.
   */
  readonly galleryImagesAllowed = computed<boolean>(() => {
    const template = this.editingTemplate();
    return !template || template.store_id !== null;
  });

  /** Document type of what the editor shows: the format, or the template's format. */
  readonly editorFormatType = computed<PrintFormatType | null>(
    () => this.selectedFormatDetail()?.format_type ?? this.editingTemplate()?.format_type ?? null,
  );

  /** QUI-1199 (P9, D63): the draft differs from what was opened or last saved. */
  readonly isDirty = computed<boolean>(() => {
    const draft = this.draftDefinition();
    const saved = this.savedDefinition();
    return draft !== null && saved !== null && JSON.stringify(draft) !== saved;
  });

  // Computed
  /**
   * Evaluates the current draft definition against DIAN Anexo Técnico 1.9
   * and Colombian fiscal requirements.
   */
  /**
   * QUI-1199 (E-P6, E-P8): motivos por los que el borrador no se puede
   * guardar. El editor los muestra y deshabilita «Guardar» en vez de dejar
   * que el backend responda un 422 sin explicación.
   */
  readonly saveBlockers = computed<string[]>(() => {
    const formatType = this.editorFormatType();
    const draft = this.draftDefinition();
    if (!formatType || !draft) return [];
    return collectDraftSaveBlockers(formatType, draft);
  });

  /**
   * QUI-1200 (D10, r2 H2) — ids of the «Imagen» blocks of a fiscal draft that
   * sit between the mandatory fiscal data: not printed, and saving is blocked
   * (`saveBlockers`) until they move. Bloques marks them.
   */
  readonly fiscalMisplacedImageIds = computed<ReadonlySet<string>>(() => {
    const draft = this.draftDefinition();
    if (!draft || !isFiscalPrintFormat(this.editorFormatType())) return new Set();
    return new Set(fiscalMisplacedImageSectionIds(draft));
  });

  readonly annexValidation = computed<PrintAnnexValidationSummary | null>(() => {
    const formatType = this.editorFormatType();
    const draft = this.draftDefinition();
    if (!formatType || !draft) return null;
    return this.annexValidator.validate(draft, formatType);
  });

  async loadFormats(): Promise<void> {
    this.isLoading.set(true);
    try {
      const data = await firstValueFrom(this.client.listFormats());
      this.formats.set(data);
    } catch (err: unknown) {
      this.toast.error(parseApiError(err).userMessage);
    } finally {
      this.isLoading.set(false);
    }
  }

  /** Refreshes the list (customized badge, template name) without a loading state or an error toast. */
  private async refreshFormatsQuietly(): Promise<void> {
    try {
      this.formats.set(await firstValueFrom(this.client.listFormats()));
    } catch {
      // The list keeps what it showed; the save itself succeeded.
    }
  }

  async selectFormat(formatType: PrintFormatType): Promise<void> {
    const generation = ++this.openGeneration;
    this.isLoading.set(true);
    this.editorError.set(null);
    this.editingTemplate.set(null);
    try {
      // Whether the format is edited here (`availability`) comes with the
      // list; the editor opens only once it is known, so it is never editable
      // by mistake while the list loads (or for good when the list fails).
      const [detail] = await Promise.all([
        firstValueFrom(this.client.getFormatDetail(formatType)),
        this.formats().length === 0
          ? firstValueFrom(this.client.listFormats()).then((list) => {
              if (generation === this.openGeneration) this.formats.set(list);
            })
          : Promise.resolve(),
      ]);
      if (generation !== this.openGeneration) return;
      this.selectedFormatDetail.set(detail);
      this.startDraft(detail.format_type, detail.definition);
      this.isLoading.set(false);
      // Immediate preview on format selection — no debounce.
      await this.refreshPreview(undefined, true);
    } catch (err: unknown) {
      if (generation !== this.openGeneration) return;
      this.editorError.set(parseApiError(err).userMessage);
      this.isLoading.set(false);
    }
  }

  /**
   * QUI-1199 (P9): opens a library template (of the store, the organization
   * or the system) in the editor. Its preview is its own draft, as the save
   * will store it (`template_id` + whole definition, see the gateway).
   */
  async openLibraryTemplate(templateId: number): Promise<void> {
    const generation = ++this.openGeneration;
    this.isLoading.set(true);
    this.editorError.set(null);
    this.selectedFormatDetail.set(null);
    try {
      const template = await firstValueFrom(this.client.getLibraryTemplate(templateId));
      if (generation !== this.openGeneration) return;
      this.editingTemplate.set(template);
      this.startDraft(template.format_type, template.definition);
      this.isLoading.set(false);
      await this.refreshPreview(undefined, true);
    } catch (err: unknown) {
      if (generation !== this.openGeneration) return;
      this.editorError.set(parseApiError(err).userMessage);
      this.isLoading.set(false);
    }
  }

  /** Deep copy of what was opened as the draft; the copy as saved is the dirty baseline. */
  private startDraft(formatType: PrintFormatType, definition: PrintFormatDefinition): void {
    const ordered = sortSectionsByOrder(definition);
    const prepared = formatType === 'pos_sale_ticket'
      ? preparePosSaleTicketDraft(ordered)
      : { definition: ordered, repaired: false };
    this.savedDefinition.set(JSON.stringify(ordered));
    this.draftDefinition.set(prepared.definition);
    if (prepared.repaired) {
      this.toast.info('Se agregó la Leyenda No Fiscal al pie del borrador POS; revisa el cambio antes de guardar.');
    }
    // Reset sample picker state on every format switch.
    this.previewDocumentId.set(null);
    this.recentDocuments.set([]);
    // QUI-1199: every editor opens in the normal mode (an inherited
    // «Ver variables» would block its print) and refits the paper to its column.
    this.previewMode.set('dummy');
    this.zoomLevel.set(100);
    this.openToken.update((token) => token + 1);
  }

  clearSelection(): void {
    // A late open or preview of what was shown before must not land after this.
    this.openGeneration++;
    this.previewGeneration++;
    this.cancelPreviewRequest();
    this.isLoading.set(false);
    this.isPreviewLoading.set(false);
    this.selectedFormatDetail.set(null);
    this.editingTemplate.set(null);
    this.editorError.set(null);
    this.savedDefinition.set(null);
    this.draftDefinition.set(null);
    this.previewHtml.set('');
    this.previewLogo.set(null);
    this.previewPrintableWidthMm.set(null);
    this.previewConfigError.set(null);
    this.previewError.set(null);
    this.previewProfileTemplate.set(null);
    this.previewSampleFallback.set(false);
    this.previewDocumentId.set(null);
    this.recentDocuments.set([]);
    if (this.previewDebounceTimer) {
      clearTimeout(this.previewDebounceTimer);
      this.previewDebounceTimer = null;
    }
    this.isPreviewScheduled.set(false);
  }

  /**
   * Applies a change to the draft. Returns `false` when it was rejected (the
   * POS ticket cannot lose its non-fiscal legend, D22) or there is no draft:
   * the caller then puts back whatever control showed the change or
   * drops the proposal it came from.
   */
  updateDraftDefinition(updater: (current: PrintFormatDefinition) => PrintFormatDefinition): boolean {
    const current = this.draftDefinition();
    if (!current) return false;
    const updated = updater(JSON.parse(JSON.stringify(current)));
    if (this.hidesPosDisclaimer(current, updated)) {
      this.toast.info(`${POS_DISCLAIMER_REQUIRED_MESSAGE} No se puede ocultar.`);
      return false;
    }
    this.draftDefinition.set(updated);
    // Debounced preview — keeps the editor responsive while the user drags
    // margins / toggles sections / edits columns.
    void this.refreshPreview();
    return true;
  }

  /**
   * [print-editor-dsk P3.4] — Debounced preview entry point.
   *
   * - `immediate = true` → fire now (used by format selection, template clone,
   *   and the sample picker when the merchant picks a real doc).
   * - Default → 300ms debounce so back-to-back changes coalesce into one
   *   backend roundtrip. A generation counter inside `refreshPreviewNow`
   *   guarantees the latest call wins even if a stale request is in flight.
   */
  async refreshPreview(sampleDocId?: number, immediate = false): Promise<void> {
    // The draft changed: whatever is still rendering no longer matches it.
    this.cancelPreviewRequest();
    if (this.previewDebounceTimer) {
      clearTimeout(this.previewDebounceTimer);
      this.previewDebounceTimer = null;
    }
    this.isPreviewScheduled.set(false);

    const trigger = () => this.refreshPreviewNow(sampleDocId);
    if (immediate) {
      await trigger();
      return;
    }
    this.isPreviewScheduled.set(true);
    this.previewDebounceTimer = setTimeout(() => {
      this.previewDebounceTimer = null;
      this.isPreviewScheduled.set(false);
      void trigger();
    }, 300);
  }

  private async refreshPreviewNow(sampleDocId?: number): Promise<void> {
    const formatType = this.editorFormatType();
    const draft = this.draftDefinition();
    if (!formatType || !draft) return;

    const docId = sampleDocId ?? this.previewDocumentId() ?? undefined;
    this.previewDocumentId.set(docId ?? null);

    const generation = ++this.previewGeneration;
    this.isPreviewLoading.set(true);
    try {
      const preview = await this.requestPreview(formatType, draft, docId);
      // Dropped (a newer draft cancelled it) or a newer call has started.
      if (!preview || generation !== this.previewGeneration) return;
      this.previewHtml.set(preview.html);
      this.previewWidthMm.set(preview.width_mm);
      this.previewIsRoll.set(preview.is_roll);
      this.previewPrintableWidthMm.set(preview.printable_width_mm ?? null);
      this.previewConfigError.set(null);
      this.previewError.set(null);
      this.previewProfileTemplate.set(
        preview.template_source === 'document_profile' ? { name: preview.template_name ?? null } : null,
      );
      this.previewSampleFallback.set(preview.sample_fallback === true);
    } catch (err: unknown) {
      // Papel inválido (422 PRINT_CONFIG_VALIDATION_001) o sintaxis de la
      // plantilla (422 PRINT_TOKEN_SYNTAX_001): mensaje en línea y se conserva
      // el último preview bueno. Cualquier otro error se guarda en `previewError`:
      // el papel lo dice y no se imprime lo que ya no es el borrador.
      if (generation === this.previewGeneration) {
        const parsed = parseApiError(err);
        // QUI-1199 (E-P4): un `{{` sin cerrar en la plantilla personalizada
        // (PRINT_TOKEN_SYNTAX_001) también se explica en línea; antes la
        // vista previa se quedaba congelada sin decir por qué.
        if (
          parsed.errorCode === 'PRINT_CONFIG_VALIDATION_001' ||
          parsed.errorCode === 'PRINT_TOKEN_SYNTAX_001'
        ) {
          this.previewConfigError.set(parsed.userMessage);
          this.previewError.set(null);
        } else {
          this.previewConfigError.set(null);
          this.previewError.set(parsed.userMessage);
        }
      }
    } finally {
      if (generation === this.previewGeneration) {
        this.isPreviewLoading.set(false);
      }
    }
  }

  /**
   * One cancellable preview request. Resolves `null` when it is
   * cancelled, so whoever awaits `refreshPreview` never hangs.
   */
  private requestPreview(
    formatType: PrintFormatType,
    draft: PrintFormatDefinition,
    docId: number | undefined,
  ): Promise<PrintPreviewResponse | null> {
    this.cancelPreviewRequest();
    return new Promise<PrintPreviewResponse | null>((resolve, reject) => {
      const subscription = this.client
        .previewFormat(formatType, draft, docId, this.previewMode(), this.editingTemplate()?.id)
        .subscribe({
          next: (preview) => resolve(preview),
          error: (err: unknown) => reject(err),
          complete: () => resolve(null),
        });
      const cancel = () => {
        subscription.unsubscribe();
        resolve(null);
      };
      this.cancelInFlightPreview = cancel;
      // Settled requests stop being the in-flight one.
      subscription.add(() => {
        if (this.cancelInFlightPreview === cancel) this.cancelInFlightPreview = null;
      });
    });
  }

  private cancelPreviewRequest(): void {
    const cancel = this.cancelInFlightPreview;
    this.cancelInFlightPreview = null;
    cancel?.();
  }

  setPreviewMode(mode: PrintPreviewMode): void {
    this.previewMode.set(mode);
    void this.refreshPreview(undefined, true);
  }

  /** Zoom of the paper preview, 25–200 % (S6; a letter sheet fits a 360 px phone). */
  setZoom(level: number): void {
    this.zoomLevel.set(Math.max(PRINT_PREVIEW_ZOOM_MIN, Math.min(PRINT_PREVIEW_ZOOM_MAX, Math.round(level))));
  }

  selectElement(el: PrintSelectedElement | null): void {
    if (el?.columnId) {
      this.selectedRegionId.set(`col-${el.columnId}`);
    } else if (el?.elementId?.startsWith('comp_')) {
      this.selectedRegionId.set(`comp-${el.elementId.replace('comp_', '')}`);
    } else if (el?.elementId === 'f_logo') {
      this.selectedRegionId.set('logo');
    } else if (el?.elementId) {
      this.selectedRegionId.set(`field-${el.elementId}`);
    } else if (el?.sectionId) {
      this.selectedRegionId.set(`sec-${el.sectionId}`);
    } else {
      this.selectedRegionId.set(null);
    }
  }

  updateField(sectionId: string, fieldId: string, updates: Partial<PrintFieldDefinition>): void {
    const draft = this.draftDefinition();
    if (!draft) return;
    const cloned: PrintFormatDefinition = JSON.parse(JSON.stringify(draft));
    const sec = cloned.sections?.find((s) => s.id === sectionId || s.type === sectionId);
    if (!sec || !sec.fields) return;
    const fieldIndex = sec.fields.findIndex((f) => f.id === fieldId || f.key === fieldId);
    if (fieldIndex >= 0) {
      sec.fields[fieldIndex] = { ...sec.fields[fieldIndex], ...updates };
      if (this.hidesPosDisclaimer(draft, cloned)) {
        this.toast.info(`${POS_DISCLAIMER_REQUIRED_MESSAGE} No se puede ocultar.`);
        return;
      }
      this.draftDefinition.set(cloned);
      void this.refreshPreview();
    }
  }

  /**
   * [print-editor-dsk P3.3] — Picks the document feeding the live preview.
   * `null` reverts to fabricated sample data.
   */
  async pickPreviewDocument(documentId: number | null): Promise<void> {
    this.previewDocumentId.set(documentId);
    await this.refreshPreview(documentId ?? undefined, true);
  }

  /**
   * QUI-1199 (E-P8): en el ticket POS estructurado no se permite ocultar la
   * leyenda no fiscal (ni el pie que la contiene). Solo bloquea cuando el
   * cambio la quita: un borrador que ya venía sin ella no se congela. Las
   * plantillas personalizadas se validan al guardar (`saveBlockers`), no al
   * teclear, para no impedir escribir.
   */
  private hidesPosDisclaimer(before: PrintFormatDefinition, after: PrintFormatDefinition): boolean {
    if (this.editorFormatType() !== 'pos_sale_ticket') return false;
    if (before.custom_template?.trim() || after.custom_template?.trim()) return false;
    return hasPosDisclaimer(before) && !hasPosDisclaimer(after);
  }

  /**
   * Saves the draft: the store format (`PUT :formatType`, overrides) or the
   * library template (`PATCH library/:id`, whole definition). Both leave a
   * version (D41) and validate again in the backend.
   */
  /** `versionSource: 'vex'` when «Aplicar» a Vex proposal saves it (QUI-1199 D14). */
  async saveCurrentFormat(options: TemplateSaveRequestOptions = {}): Promise<boolean> {
    // One save at a time: «Aplicar» of Vex, «Restaurar» and Guardar all land
    // here, and two PUTs would race on what ends up saved.
    if (this.isSaving()) return false;
    this.lastSaveError.set(null);
    const detail = this.selectedFormatDetail();
    const template = this.editingTemplate();
    const draft = this.draftDefinition();
    if ((!detail && !template) || !draft) return false;

    const blockers = this.saveBlockers();
    if (blockers.length > 0) {
      this.toast.error(blockers[0]);
      return false;
    }

    this.isSaving.set(true);
    try {
      if (template) {
        const updated = await firstValueFrom(
          this.client.updateLibraryTemplate(template.id, { definition: draft }, options),
        );
        // The person may have left the editor while it saved: never write a cleared selection back.
        if (this.isCurrentTarget(detail, template)) {
          this.editingTemplate.set({ ...template, ...updated, definition: draft });
        }
        this.toast.success('Plantilla de impresión guardada.');
      } else if (detail) {
        const updated = await firstValueFrom(
          this.client.updateFormat(
            detail.format_type,
            {
              is_active: detail.is_active,
              gateway_enabled: detail.gateway_enabled,
              template_id: detail.template_id,
              overrides: draft,
            },
            options,
          ),
        );
        if (this.isCurrentTarget(detail, template)) this.selectedFormatDetail.set(updated);
        this.toast.success('Formato de impresión guardado exitosamente.');
      }
      // Saved now: «Sin guardar» goes away before the list refresh, which
      // runs in the background and never reports a failure after a good save.
      if (this.isCurrentTarget(detail, template)) this.savedDefinition.set(JSON.stringify(draft));
      this.lastSaveError.set(null);
      if (!template) void this.refreshFormatsQuietly();
      return true;
    } catch (err: unknown) {
      this.lastSaveError.set(err);
      this.toast.error(parseApiError(err).userMessage);
      return false;
    } finally {
      this.isSaving.set(false);
    }
  }

  /**
   * QUI-1442 · The same logo size on every ticket of the store. Returns
   * whether any ticket changed; the ones that did not are named.
   */
  async applyTicketLogoSize(choice: TicketLogoSizeChoice): Promise<boolean> {
    if (this.isSaving()) return false;
    this.isSaving.set(true);
    try {
      const { updated, skipped, failed } = await firstValueFrom(this.client.applyTicketLogoSize(choice));
      if (updated.length > 0) {
        this.toast.success(
          updated.length === 1
            ? 'Listo: 1 ticket usa este tamaño de logo.'
            : `Listo: ${updated.length} tickets usan este tamaño de logo.`,
        );
      }
      if (skipped.length > 0) {
        this.toast.info(
          `No cambiaron porque usan una plantilla de texto libre: ${skipped.map(({ name }) => name).join(', ')}.`,
        );
      }
      for (const { name, message } of failed) this.toast.error(`${name}: ${message}`);
      void this.refreshFormatsQuietly();
      return updated.length > 0;
    } catch (err: unknown) {
      this.toast.error(parseApiError(err).userMessage);
      return false;
    } finally {
      this.isSaving.set(false);
    }
  }

  /** Whether the editor still shows what a save that just finished was saving. */
  private isCurrentTarget(
    detail: StorePrintFormatDetail | null,
    template: PrintLibraryTemplateDetail | null,
  ): boolean {
    return template
      ? this.editingTemplate()?.id === template.id
      : this.selectedFormatDetail()?.format_type === detail?.format_type;
  }

  async toggleGateway(formatType: PrintFormatType, currentStatus: boolean): Promise<void> {
    if (this.formats().find((f) => f.format_type === formatType)?.always_active) {
      return;
    }
    try {
      // The response carries the new state: no second request for the list.
      const result = currentStatus
        ? await firstValueFrom(this.client.deactivateGateway(formatType))
        : await firstValueFrom(this.client.activateGateway(formatType));
      if (currentStatus) this.toast.info('Print Gateway desactivado. Modo estándar activo.');
      else this.toast.success('Print Gateway activado para este formato.');
      this.formats.update((rows) =>
        rows.map((row) => (row.format_type === formatType ? { ...row, gateway_enabled: result.gateway_enabled } : row)),
      );
      if (this.selectedFormatDetail()?.format_type === formatType) {
        await this.selectFormat(formatType);
      }
    } catch (err: unknown) {
      this.toast.error(parseApiError(err).userMessage);
    }
  }

  /**
   * Switches the Print Gateway of several formats at once (Configuración →
   * Plantillas, «Activar/Desactivar Print Gateway en la lista»; before, per
   * category in the old hub). Sequential so the backend is not flooded with
   * parallel POSTs, and one toast at the end. Formats that are always active
   * or already in the target state are skipped. The caller reloads its list.
   */
  async bulkToggleGateway(
    formats: readonly StorePrintFormatSummary[],
    targetStatus: boolean,
  ): Promise<void> {
    const targets = formats.filter(
      (f) => !f.always_active && f.gateway_enabled !== targetStatus,
    );
    if (targets.length === 0) {
      this.toast.info(
        targetStatus
          ? 'Los formatos de la lista ya tienen el Print Gateway activo.'
          : 'Los formatos de la lista ya tienen el Print Gateway inactivo.',
      );
      return;
    }

    let succeeded = 0;
    for (const fmt of targets) {
      try {
        if (targetStatus) {
          await firstValueFrom(this.client.activateGateway(fmt.format_type));
        } else {
          await firstValueFrom(this.client.deactivateGateway(fmt.format_type));
        }
        succeeded += 1;
      } catch (err: unknown) {
        this.toast.error(
          `${fmt.name}: ${parseApiError(err).userMessage}`,
        );
      }
    }
    if (succeeded > 0) {
      const formatsLabel = succeeded === 1 ? '1 formato' : `${succeeded} formatos`;
      this.toast.success(
        targetStatus
          ? `Print Gateway activado en ${formatsLabel}.`
          : `Print Gateway desactivado en ${formatsLabel}.`,
      );
    }
  }

  // Library
  async loadLibraryTemplates(formatType?: PrintFormatType): Promise<void> {
    // The list of another format must not show while this one loads.
    this.libraryTemplates.set([]);
    this.libraryError.set(null);
    this.libraryLoading.set(true);
    try {
      const templates = await firstValueFrom(this.client.listLibraryTemplates(formatType));
      this.libraryTemplates.set(templates);
    } catch (err: unknown) {
      this.libraryError.set(parseApiError(err).userMessage);
    } finally {
      this.libraryLoading.set(false);
    }
  }

  /**
   * Applies a library template to the store's format and opens it as the draft.
   * Returns `true` only when it was applied and is what the editor shows now: a
   * later open (the person went elsewhere meanwhile) wins over this late answer.
   */
  async cloneTemplate(templateId: number): Promise<boolean> {
    return this.replaceStoreFormat(
      () => this.client.cloneLibraryTemplate(templateId),
      'Plantilla aplicada correctamente a la tienda.',
    );
  }

  /** QUI-1443: leaves the previous kitchen ticket for the new one; the old design stays in the history. */
  async useNewKitchenDesign(): Promise<boolean> {
    if (this.isSaving()) return false;
    return this.replaceStoreFormat(() => this.client.useNewKitchenDesign(), 'Listo: tu comanda usa el diseño nuevo.');
  }

  private async replaceStoreFormat(
    request: () => Observable<StorePrintFormatDetail>,
    success: string,
  ): Promise<boolean> {
    const generation = ++this.openGeneration;
    this.isSaving.set(true);
    try {
      const updated = await firstValueFrom(request());
      if (generation !== this.openGeneration) return false;
      this.selectedFormatDetail.set(updated);
      this.startDraft(updated.format_type, updated.definition);
      this.toast.success(success);
      await this.loadFormats();
      if (generation !== this.openGeneration) return true;
      await this.refreshPreview(undefined, true);
      return true;
    } catch (err: unknown) {
      this.toast.error(parseApiError(err).userMessage);
      return false;
    } finally {
      this.isSaving.set(false);
    }
  }

  async createLibraryTemplate(dto: {
    format_type: PrintFormatType;
    name: string;
    description?: string;
    definition: Record<string, unknown>;
    is_shared?: boolean;
  }): Promise<void> {
    this.isSaving.set(true);
    try {
      await firstValueFrom(this.client.createLibraryTemplate(dto));
      this.toast.success('Plantilla guardada en la biblioteca de la organización.');
      await this.loadLibraryTemplates(dto.format_type);
    } catch (err: unknown) {
      this.toast.error(parseApiError(err).userMessage);
    } finally {
      this.isSaving.set(false);
    }
  }
}
