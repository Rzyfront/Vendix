import { Router } from '@angular/router';
import { Injectable, Injector, afterNextRender, computed, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import {
  TemplateSaveRequestOptions,
  templatesUrl,
} from '../../../../../../shared/constants/templates-module.constant';
import {
  WA_TEMPLATE_EDITABLE_CATEGORIES,
  WA_TEMPLATE_EDITABLE_STATUSES,
  WA_TEMPLATE_LIMITS,
  WA_TEMPLATE_MEDIA_RULES,
  WA_TEMPLATE_SPECIAL_LIMITS,
  normalizeWaTemplateBindings,
  validateWaTemplate,
  waTemplateBodyVariableCount,
  waTemplateFormat,
  waTemplateHeaderFormat,
  waTemplateVariables,
  type WaTemplateAuthentication,
  type WaTemplateBindings,
  type WaTemplateCardButton,
  type WaTemplateCarouselCard,
  type WaTemplateCategory,
  type WaTemplateDesign,
  type WaTemplateFormat,
  type WaTemplateIssue,
} from '../../../../../../shared/constants/whatsapp-templates';
import type { WaTemplateDraftDocument } from '../../../apps/services/vex-design-chat.service';
import type { CarouselCardFormat } from './lib/whatsapp-template-carousel-editor.component';
import {
  ButtonDraft,
  ButtonType,
  CarouselCardDraft,
  MediaDraft,
  emptyButton,
  emptyCard,
  fromWaButton,
  toWaButton,
} from './lib/whatsapp-template-drafts';
import {
  WaTemplateRow,
  readWaTemplateIssues,
} from './lib/whatsapp-templates.interface';
import { WhatsappTemplatesService } from './lib/whatsapp-templates.service';
import { injectTemplateVariableValidation } from '../shared/template-variable-validation';
import { injectCanManageTemplates } from '../shared/templates-ui';
import {
  BUTTON_TYPE_MAX,
  BUTTON_TYPE_OPTIONS,
  DEFAULT_AUTH_BUTTON,
  FORMAT_OPTIONS,
  HEADER_KIND_OPTIONS,
  OFFER_HEADER_KINDS,
  bindingFieldLabel,
  savedWaDesign,
  waTemplateBindingFields,
  type HeaderKind,
  type MediaFormat,
} from './whatsapp-editor.model';

export type Busy = 'save' | 'submit' | null;

/**
 * QUI-1199 (H14) · Draft of the WhatsApp editor: the form state, what is
 * derived from it (the design Meta receives, its bindings, Meta's rules and the
 * business-data check) and what saves or submits it. The page provides one per
 * editor and keeps only the view: layout, side panels, preview data, Vex and
 * history. Saving never goes to Meta; only `submitToMeta` does.
 */
@Injectable()
export class WhatsappTemplateDraftStore {
  private readonly api = inject(WhatsappTemplatesService);
  private readonly toast = inject(ToastService);
  private readonly router = inject(Router);
  private readonly injector = inject(Injector);

  /** Meta's body variable limit, the same one the API enforces (QUI-1199 · E-W4). */
  readonly bodyVariablesMax = WA_TEMPLATE_LIMITS.BODY_VARIABLES_MAX;
  /** Bound once so the carousel editor reads errors through the same rules. */
  readonly errorOf = (field: string): string | undefined => this.fieldError(field);

  readonly canManage = injectCanManageTemplates('whatsapp');

  /** Saved row being edited; null on `whatsapp/new` until the first save. */
  readonly template = signal<WaTemplateRow | null>(null);
  readonly loading = signal(true);
  readonly loadError = signal<string | null>(null);

  readonly name = signal('');
  readonly category = signal<WaTemplateCategory>('MARKETING');
  readonly language = signal('es');
  readonly headerKind = signal<HeaderKind>('NONE');
  readonly media = signal<MediaDraft | null>(null);
  readonly uploading = signal(false);
  readonly mediaError = signal<string | null>(null);
  readonly authSecurity = signal(true);
  readonly authExpiry = signal('');
  readonly authButton = signal(DEFAULT_AUTH_BUTTON);
  readonly headerText = signal('');
  readonly headerExample = signal('');
  readonly bodyText = signal('');
  readonly bodyExamples = signal<string[]>([]);
  readonly bindings = signal<WaTemplateBindings>({ header: '', body: [], buttons: [] });
  readonly hasFooter = signal(false);
  readonly footerText = signal('');
  readonly buttons = signal<ButtonDraft[]>([]);
  readonly format = signal<WaTemplateFormat>('STANDARD');
  readonly cards = signal<CarouselCardDraft[]>([]);
  readonly cardFormat = signal<CarouselCardFormat>('IMAGE');
  readonly offerText = signal('');
  readonly offerExpires = signal(true);
  readonly offerHours = signal(String(WA_TEMPLATE_SPECIAL_LIMITS.OFFER_HOURS_DEFAULT));

  readonly busy = signal<Busy>(null);
  readonly saveError = signal<string | null>(null);
  readonly serverIssues = signal<WaTemplateIssue[]>([]);
  readonly touched = signal<ReadonlySet<string>>(new Set());
  readonly attempted = signal(false);

  /** What was last loaded or saved, to tell unsaved changes apart. */
  private readonly savedSnapshot = signal('');

  /** Format the current media was uploaded for (a different type needs another file). */
  private mediaKindOfMedia: MediaFormat | null = null;

  /** `:id` of the route; `new` creates a template. */
  routeId: string | null = null;

  readonly readOnly = computed(() => {
    if (!this.canManage()) return true;
    const row = this.template();
    return !!row && (!WA_TEMPLATE_EDITABLE_STATUSES.includes(row.status) || row.editable_in_vendix === false);
  });

  readonly nameLocked = computed(() => !!this.template()?.meta_template_id);

  readonly isAuth = computed(() => this.category() === 'AUTHENTICATION');
  readonly isCarousel = computed(() => !this.isAuth() && this.format() === 'CAROUSEL');
  readonly isOffer = computed(() => !this.isAuth() && this.format() === 'LIMITED_TIME_OFFER');
  readonly bodyMax = computed(() =>
    this.isOffer() ? WA_TEMPLATE_SPECIAL_LIMITS.OFFER_BODY_MAX : WA_TEMPLATE_LIMITS.BODY_MAX,
  );
  readonly formatHelper = computed(() =>
    this.isCarousel()
      ? 'Un mensaje con tarjetas que el cliente desliza, cada una con su imagen o video y sus botones.'
      : this.isOffer()
        ? 'Un mensaje con título de oferta, cuenta regresiva y código de descuento.'
        : 'Un mensaje con encabezado, cuerpo, pie y botones.',
  );
  readonly headerKindOptions = computed(() =>
    this.isOffer() ? HEADER_KIND_OPTIONS.filter((o) => OFFER_HEADER_KINDS.includes(o.value)) : HEADER_KIND_OPTIONS,
  );
  readonly buttonTypeOptions = computed(() =>
    this.isOffer() ? BUTTON_TYPE_OPTIONS.filter((o) => o.value === 'COPY_CODE' || o.value === 'URL') : BUTTON_TYPE_OPTIONS,
  );
  readonly mediaFormat = computed<MediaFormat | null>(() => {
    const kind = this.headerKind();
    return kind === 'IMAGE' || kind === 'VIDEO' || kind === 'DOCUMENT' ? kind : null;
  });

  readonly headerHasVariable = computed(() => waTemplateVariables(this.headerText()).length > 0);
  readonly bodyVariableCount = computed(() => waTemplateBodyVariableCount(this.bodyText()));
  readonly bodyVariablesFull = computed(() => this.bodyVariableCount() >= this.bodyVariablesMax);
  readonly variableRows = computed(() =>
    Array.from({ length: Math.min(this.bodyVariableCount(), this.bodyVariablesMax) }, (_, i) => i),
  );

  /** Design assembled from the form; feeds the preview, the validator and the save. */
  readonly design = computed<WaTemplateDesign>(() => {
    if (this.isAuth()) {
      return {
        name: this.name().trim(),
        language: this.language(),
        category: 'AUTHENTICATION',
        header: null,
        body: { text: '', examples: [] },
        footer: null,
        buttons: [],
        authentication: this.authDesign(),
      };
    }
    const count = this.bodyVariableCount();
    const examples = this.bodyExamples();
    const design: WaTemplateDesign = {
      name: this.name().trim(),
      language: this.language(),
      category: this.category(),
      header: this.headerDesign(this.headerText()),
      body: { text: this.bodyText(), examples: Array.from({ length: count }, (_, i) => examples[i] ?? '') },
      footer: this.hasFooter() ? { text: this.footerText() } : null,
      buttons: this.buttons().map((b) => toWaButton(b)),
    };
    if (this.isCarousel()) {
      return {
        ...design,
        header: null,
        footer: null,
        buttons: [],
        format: 'CAROUSEL',
        carousel: { cards: this.cards().map((card) => this.toCard(card)) },
      };
    }
    if (this.isOffer()) {
      return {
        ...design,
        footer: null,
        format: 'LIMITED_TIME_OFFER',
        limited_time_offer: { text: this.offerText(), has_expiration: this.offerExpires() },
      };
    }
    return design;
  });

  /** Business data of each parameter, trimmed to what the design uses. */
  readonly bindingsPayload = computed<WaTemplateBindings>(() => {
    if (this.isAuth()) return { header: '', body: [], buttons: [] };
    const bindings = this.bindings();
    const header = this.headerKind() === 'TEXT' && this.headerHasVariable() ? bindings.header : '';
    const buttons = this.buttons().map((b, i) =>
      b.type === 'COPY_CODE' || (b.type === 'URL' && this.urlHasVariable(b.url)) ? (bindings.buttons[i] ?? '') : '',
    );
    const body = Array.from({ length: this.bodyVariableCount() }, (_, i) => bindings.body[i] ?? '');
    if (this.isCarousel()) {
      return {
        header: '',
        body,
        buttons: [],
        cards: this.cards().map((card) => ({
          body: Array.from({ length: waTemplateBodyVariableCount(card.text) }, (_, i) => card.bindings[i] ?? ''),
          buttons: card.buttons.map((b, j) =>
            b.type === 'URL' && this.urlHasVariable(b.url) ? (card.button_bindings[j] ?? '') : '',
          ),
        })),
      };
    }
    if (this.isOffer() && this.offerExpires()) {
      return { header, body, buttons, offer_expiration_hours: Number(this.offerHours()) };
    }
    return { header, body, buttons };
  });

  /**
   * Design and bindings the bubble renders: with real data, each bound
   * variable shows its value (as the example) and the keys the store has no
   * value for keep the catalog example. The saved design is never touched.
   */

  /** Countdown hours: kept with the bindings, so the shared validator does not see them. */
  private readonly offerIssues = computed<WaTemplateIssue[]>(() => {
    if (!this.isOffer() || !this.offerExpires()) return [];
    const S = WA_TEMPLATE_SPECIAL_LIMITS;
    const hours = Number(this.offerHours());
    return Number.isInteger(hours) && hours >= S.OFFER_HOURS_MIN && hours <= S.OFFER_HOURS_MAX
      ? []
      : [
          {
            field: 'variable_bindings.offer_expiration_hours',
            message: `La oferta vence entre ${S.OFFER_HOURS_MIN} y ${S.OFFER_HOURS_MAX} horas (30 días) después de cada envío.`,
          },
        ];
  });

  /** Meta's rules (the same ones the API applies on submit). */
  readonly issues = computed(() => [...validateWaTemplate(this.design()), ...this.offerIssues()]);

  /** Business data of each parameter against the single catalog (D11, S7). */
  /** Bindings of the saved row the editor opened (H10); null for a new template. */
  private readonly savedBindings = signal<WaTemplateBindings | null>(null);

  readonly validation = injectTemplateVariableValidation(() =>
    this.loading() || this.loadError() || this.readOnly()
      ? null
      : {
          channel: 'whatsapp',
          bindings: waTemplateBindingFields(this.bindingsPayload()),
          baseline: this.savedBindings()
            ? { bindings: waTemplateBindingFields(this.savedBindings()!) }
            : undefined,
        },
  );

  readonly fieldLabels = computed<Record<string, string>>(() =>
    Object.fromEntries(
      waTemplateBindingFields(this.bindingsPayload()).map(({ field }) => [field, bindingFieldLabel(field)]),
    ),
  );

  private readonly localIssueMap = computed(() => this.toMap(this.issues()));
  private readonly serverIssueMap = computed(() =>
    this.toMap([
      ...this.validation.issues().map(({ field, message }) => ({ field, message })),
      ...this.serverIssues(),
    ]),
  );

  /** The summary appears once the person typed something or tried to save. */
  readonly summaryIssues = computed(() =>
    this.attempted() || this.touched().size > 0 ? this.issues() : [],
  );

  private readonly snapshot = computed(() =>
    JSON.stringify({ design: this.savedDesign(), bindings: this.bindingsPayload() }),
  );
  readonly dirty = computed(() => !this.loading() && !this.loadError() && this.snapshot() !== this.savedSnapshot());

  /** First thing that stops «Guardar», in the order the person can fix it. */
  readonly saveBlockedReason = computed(() => {
    if (!this.canManage()) return 'No tienes permiso para cambiar plantillas de WhatsApp.';
    if (this.readOnly()) return 'Esta plantilla no se puede editar en su estado actual.';
    if (!this.name().trim()) return 'Escribe un nombre para la plantilla.';
    // Same rule the API applies to a draft: more variables than Meta admits.
    const tooMany = this.issues().find((issue) => issue.field === 'body.variables');
    if (tooMany) return tooMany.message;
    return this.validation.saveBlockedReason();
  });
  readonly canSave = computed(() => !this.saveBlockedReason() && this.busy() === null);

  readonly submitBlockedReason = computed(() => {
    if (this.busy() !== null) return 'Espera a que termine la acción en curso.';
    if (this.saveBlockedReason()) return this.saveBlockedReason();
    if (this.issues().length) return 'Corrige lo marcado en el formulario antes de enviarla a Meta.';
    return '';
  });


  async load(): Promise<void> {
    this.loading.set(true);
    this.loadError.set(null);
    const raw = this.routeId;
    try {
      if (raw === null || raw === 'new') {
        if (!this.canManage()) {
          this.loadError.set('No tienes permiso para crear plantillas de WhatsApp.');
          return;
        }
        this.reset(null);
        return;
      }
      const id = Number(raw);
      if (!Number.isInteger(id) || id <= 0) {
        this.loadError.set('La dirección no corresponde a ninguna plantilla de WhatsApp.');
        return;
      }
      this.reset(await firstValueFrom(this.api.get(id)));
    } catch (error) {
      this.loadError.set(parseApiError(error).userMessage);
    } finally {
      this.loading.set(false);
    }
  }

  fieldError(field: string): string | undefined {
    const local = this.touched().has(field) || this.attempted() ? this.localIssueMap().get(field) : undefined;
    return local ?? this.serverIssueMap().get(field);
  }

  urlHasVariable(url: string): boolean {
    return waTemplateVariables(url).length > 0;
  }

  exampleAt(index: number): string {
    return this.bodyExamples()[index] ?? '';
  }

  bindingAt(index: number): string {
    return this.bindings().body[index] ?? '';
  }

  /** Returns the normalized name: the field shows what is saved (H30). */
  setName(value: string): string {
    const normalized = String(value ?? '')
      .toLowerCase()
      .replace(/\s+/g, '_')
      .replace(/[^a-z0-9_]/g, '')
      .slice(0, WA_TEMPLATE_LIMITS.NAME_MAX);
    this.name.set(normalized);
    this.touch('name');
    return normalized;
  }

  setLanguage(value: string | number | null): void {
    this.language.set(String(value ?? ''));
  }

  setHeaderText(value: string): void {
    this.headerText.set(value ?? '');
    this.touch('header.text');
  }

  setHeaderExample(value: string): void {
    this.headerExample.set(value ?? '');
    this.touch('header.example');
  }

  setBodyText(value: string): void {
    this.bodyText.set(value ?? '');
    this.touch('body.text');
  }

  setFooterText(value: string): void {
    this.footerText.set(value ?? '');
    this.touch('footer.text');
  }

  setExample(index: number, value: string): void {
    this.bodyExamples.update((list) => this.withAt(list, index, value ?? ''));
    this.touch(`body.examples.${index}`);
  }

  setBinding(index: number, value: string): void {
    this.bindings.update((b) => ({ ...b, body: this.withAt(b.body, index, value) }));
  }

  setHeaderBinding(value: string): void {
    this.bindings.update((b) => ({ ...b, header: value }));
  }

  setButtonBinding(index: number, value: string): void {
    this.bindings.update((b) => ({ ...b, buttons: this.withAt(b.buttons, index, value) }));
  }

  setHeaderKind(value: string | number | null): void {
    const kind = HEADER_KIND_OPTIONS.find((o) => o.value === value)?.value;
    if (!kind || kind === this.headerKind()) return;
    this.headerKind.set(kind);
    this.mediaError.set(null);
    if (kind !== 'IMAGE' && kind !== 'VIDEO' && kind !== 'DOCUMENT') this.media.set(null);
    else if (this.media() && this.mediaKindOfMedia !== kind) this.media.set(null);
    if (kind !== 'TEXT') this.bindings.update((b) => ({ ...b, header: '' }));
    this.touch('header.text');
  }

  async onMediaPicked(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0] ?? null;
    input.value = '';
    const format = this.mediaFormat();
    if (!file || !format || this.uploading()) return;
    const rules = WA_TEMPLATE_MEDIA_RULES[format];
    if (!rules.mimes.includes(file.type)) {
      this.mediaError.set(`Formato no admitido. Usa ${rules.hint}.`);
      return;
    }
    if (file.size > rules.max_bytes) {
      this.mediaError.set(`El archivo es muy pesado. Usa ${rules.hint}.`);
      return;
    }
    this.mediaError.set(null);
    this.uploading.set(true);
    try {
      const uploaded = await firstValueFrom(this.api.uploadMedia(file, format));
      this.media.set({
        media_handle: uploaded.media_handle,
        media_key: uploaded.media_key,
        media_url: uploaded.media_url,
        filename: uploaded.filename || file.name,
      });
      this.mediaKindOfMedia = format;
      this.touch('header.media');
    } catch (error) {
      this.mediaError.set(parseApiError(error).userMessage);
    } finally {
      this.uploading.set(false);
    }
  }


  addButton(): void {
    this.buttons.update((list) =>
      list.length >= WA_TEMPLATE_LIMITS.BUTTONS_MAX ? list : [...list, emptyButton(this.firstFreeType())],
    );
  }

  removeButton(index: number): void {
    this.buttons.update((list) => list.filter((_, i) => i !== index));
    this.bindings.update((b) => ({ ...b, buttons: b.buttons.filter((_, i) => i !== index) }));
  }

  setCategory(value: string | number | null): void {
    const category = WA_TEMPLATE_EDITABLE_CATEGORIES.find((c) => c === value);
    if (category) this.category.set(category);
    // Carousel and limited-time offer only exist in marketing templates.
    if (category && category !== 'MARKETING') this.format.set('STANDARD');
    if (category === 'AUTHENTICATION') this.touch('authentication');
  }

  setFormat(value: string | number | null): void {
    const format = FORMAT_OPTIONS.find((o) => o.value === value)?.value;
    if (!format || format === this.format()) return;
    this.format.set(format);
    if (format === 'CAROUSEL' && !this.cards().length) {
      this.cards.set([emptyCard(['QUICK_REPLY']), emptyCard(['QUICK_REPLY'])]);
    }
    if (format === 'LIMITED_TIME_OFFER') {
      if (!OFFER_HEADER_KINDS.includes(this.headerKind())) this.setHeaderKind('NONE');
      if (!this.buttons().length) this.buttons.set([emptyButton('COPY_CODE'), emptyButton('URL')]);
    }
    this.touch('format');
  }

  setOfferText(value: string): void {
    this.offerText.set(value ?? '');
    this.touch('limited_time_offer.text');
  }

  setOfferExpires(value: boolean): void {
    this.offerExpires.set(value);
    this.touch('buttons');
  }

  setOfferHours(value: unknown): void {
    this.offerHours.set(value === null || value === undefined ? '' : String(value));
    this.touch('variable_bindings.offer_expiration_hours');
  }

  setButtonType(index: number, value: string | number | null): void {
    const type = BUTTON_TYPE_OPTIONS.find((o) => o.value === value)?.value;
    if (!type) return;
    this.buttons.update((list) => list.map((b, i) => (i === index ? { ...b, type } : b)));
    this.touch('buttons');
  }

  patchButton(index: number, key: 'text' | 'url' | 'example' | 'phone_number', value: string): void {
    this.buttons.update((list) => list.map((b, i) => (i === index ? { ...b, [key]: value ?? '' } : b)));
    this.touch(`buttons.${index}.${key}`);
  }

  touch(field: string): void {
    if (!this.touched().has(field)) this.touched.update((set) => new Set(set).add(field));
  }

  /** «Guardar»: stores a draft (Meta does not see it until «Enviar a Meta»). */
  async saveDraft(options: TemplateSaveRequestOptions = {}): Promise<boolean> {
    this.attempted.set(true);
    if (!this.canSave()) return false;
    this.busy.set('save');
    try {
      // The live check does not block Guardar while it runs: wait for it and re-check (H22).
      if (!(await this.variablesSettled())) return false;
      const row = await this.persist(options);
      // Only a draft becomes (or stays) a draft; a rejected or paused one keeps its status (H24).
      const asDraft = row.status === 'DRAFT' ? ' como borrador' : '';
      this.toast.success(
        options.versionSource === 'vex'
          ? `Propuesta de Vex aplicada y guardada${asDraft}.`
          : `Plantilla guardada${asDraft}.`,
      );
      return true;
    } catch (error) {
      this.showError(error);
      return false;
    } finally {
      this.busy.set(null);
    }
  }

  async submitToMeta(): Promise<void> {
    this.attempted.set(true);
    if (this.submitBlockedReason()) return;
    this.busy.set('submit');
    try {
      if (!(await this.variablesSettled())) return;
      // Saved from here on: if Meta's submit fails the draft is kept.
      const row = this.dirty() || !this.template() ? await this.persist() : this.template()!;
      const submitted = await firstValueFrom(this.api.submit(row.id));
      this.template.set(submitted);
      this.toast.success('Plantilla enviada a Meta. Queda en revisión.');
    } catch (error) {
      this.showError(error);
    } finally {
      this.busy.set(null);
    }
  }

  /**
   * Waits for the variable check in flight and tells whether Guardar is still
   * allowed. A change made a moment ago (a Vex proposal) has not started its
   * check yet until the pending effects run, so flush them first.
   */
  async variablesSettled(): Promise<boolean> {
    await this.pendingEffects();
    await this.validation.settled();
    return !this.saveBlockedReason();
  }

  /**
   * Resolves once the effects scheduled by a change made a moment ago have run
   * (the variable check starts from one): the next render hook runs after them
   * (H29; no manual `ApplicationRef.tick()`).
   */
  private pendingEffects(): Promise<void> {
    return new Promise((resolve) => afterNextRender({ read: () => resolve() }, { injector: this.injector }));
  }

  private async persist(options: TemplateSaveRequestOptions = {}): Promise<WaTemplateRow> {
    this.saveError.set(null);
    this.serverIssues.set([]);
    // What travels is what becomes «saved»: a change typed while the request is
    // in flight stays dirty (guard and `beforeunload` still warn, r6 H2).
    const bindings = this.bindingsPayload();
    const sent = this.snapshot();
    const payload = { design: this.savedDesign(), variable_bindings: bindings };
    const id = this.template()?.id ?? null;
    // A manual save sends nothing extra; «Aplicar» of Vex tags the version as `vex` (D109).
    // A new template is created with its starting content as the first version (H8).
    const row = id
      ? await firstValueFrom(
          options.versionSource ? this.api.update(id, payload, options) : this.api.update(id, payload),
        )
      : await firstValueFrom(this.api.create(payload));
    this.template.set(row);
    this.savedSnapshot.set(sent);
    this.savedBindings.set(bindings);
    // `whatsapp/new` and `whatsapp/:id` are one route: the editor is reused (no
    // recreation, the Vex conversation stays) while the URL, the title and the
    // breadcrumb move to the saved template (D100, H18).
    if (!id) {
      this.routeId = String(row.id);
      void this.router.navigateByUrl(templatesUrl('whatsapp', row.id), { replaceUrl: true });
    }
    return row;
  }


  /** Design to store: no signed preview URLs (see `savedWaDesign`). */
  private savedDesign(): WaTemplateDesign {
    return savedWaDesign(this.design());
  }

  private toCard(card: CarouselCardDraft): WaTemplateCarouselCard {
    const count = waTemplateBodyVariableCount(card.text);
    return {
      header: { format: this.cardFormat(), ...(card.media ?? {}) },
      body: { text: card.text, examples: Array.from({ length: count }, (_, i) => card.examples[i] ?? '') },
      buttons: card.buttons.map((b) => toWaButton(b) as WaTemplateCardButton),
    };
  }

  private authDesign(): WaTemplateAuthentication {
    const raw = this.authExpiry().trim();
    return {
      security_recommendation: this.authSecurity(),
      code_expiration_minutes: raw === '' ? null : Number(raw),
      button_text: this.authButton(),
    };
  }

  private headerDesign(headerText: string): WaTemplateDesign['header'] {
    const kind = this.headerKind();
    if (kind === 'NONE') return null;
    if (kind === 'TEXT') {
      return {
        format: 'TEXT',
        text: headerText,
        ...(waTemplateVariables(headerText).length ? { example: this.headerExample() } : {}),
      };
    }
    return { format: kind, ...(this.media() ?? {}) };
  }

  private showError(error: unknown): void {
    this.serverIssues.set(readWaTemplateIssues(error));
    this.saveError.set(parseApiError(error).userMessage);
  }

  /** First button type that still has room under Meta's per-type limits. */
  private firstFreeType(): ButtonType {
    const list = this.buttons();
    const free = this.buttonTypeOptions().find(
      (o) => list.filter((b) => b.type === o.value).length < (BUTTON_TYPE_MAX[o.value] ?? Infinity),
    );
    return free?.value ?? 'QUICK_REPLY';
  }

  private toMap(list: WaTemplateIssue[]): Map<string, string> {
    const map = new Map<string, string>();
    for (const issue of list) if (!map.has(issue.field)) map.set(issue.field, issue.message);
    return map;
  }

  private withAt(list: string[], index: number, value: string): string[] {
    const next = [...list];
    while (next.length <= index) next.push('');
    next[index] = value;
    return next;
  }

  /** Loads a saved row (or a blank template) into the form; it becomes the saved state. */
  reset(row: WaTemplateRow | null): void {
    this.template.set(row);
    this.applyDesign(row?.design ?? null, normalizeWaTemplateBindings(row?.variable_bindings), row?.name, row?.language);
    this.savedBindings.set(row ? this.bindingsPayload() : null);
    this.busy.set(null);
    this.saveError.set(null);
    this.serverIssues.set([]);
    this.touched.set(new Set());
    this.attempted.set(false);
    this.savedSnapshot.set(this.snapshot());
  }

  /** Loads a document proposed by Vex (or discarded back) into the form. */
  applyDocument(doc: WaTemplateDraftDocument): void {
    // The server never keeps the signed preview URLs: files already on screen
    // (same S3 key) keep showing their preview after a Vex proposal.
    const previews = new Map<string, string>();
    for (const media of [this.media(), ...this.cards().map((card) => card.media)]) {
      if (media?.media_key && media.media_url) previews.set(media.media_key, media.media_url);
    }
    this.applyDesign(doc.design, normalizeWaTemplateBindings(doc.variable_bindings));
    const withPreview = <T extends { media_key: string; media_url: string }>(media: T | null): T | null =>
      media && !media.media_url && previews.has(media.media_key)
        ? { ...media, media_url: previews.get(media.media_key)! }
        : media;
    this.media.update(withPreview);
    this.cards.update((cards) => cards.map((card) => ({ ...card, media: withPreview(card.media) })));
    this.serverIssues.set([]);
    this.attempted.set(true);
  }

  private applyDesign(
    design: WaTemplateDesign | null,
    bindings: WaTemplateBindings,
    rowName?: string,
    rowLanguage?: string,
  ): void {
    this.name.set(design?.name ?? rowName ?? '');
    this.category.set(design?.category ?? 'MARKETING');
    this.language.set(design?.language ?? rowLanguage ?? 'es');
    const format = waTemplateHeaderFormat(design?.header);
    this.headerKind.set(format ?? 'NONE');
    this.headerText.set(design?.header?.text ?? '');
    this.headerExample.set(design?.header?.example ?? '');
    const header = design?.header;
    if (header && format && format !== 'TEXT' && header.media_handle) {
      this.media.set({
        media_handle: header.media_handle,
        media_key: header.media_key ?? '',
        media_url: header.media_url ?? '',
        filename: header.filename ?? '',
      });
      this.mediaKindOfMedia = format;
    } else {
      this.media.set(null);
      this.mediaKindOfMedia = null;
    }
    this.mediaError.set(null);
    const auth = design?.authentication;
    this.authSecurity.set(auth?.security_recommendation ?? true);
    this.authExpiry.set(
      auth?.code_expiration_minutes === null || auth?.code_expiration_minutes === undefined
        ? ''
        : String(auth.code_expiration_minutes),
    );
    this.authButton.set(auth?.button_text || DEFAULT_AUTH_BUTTON);
    this.bodyText.set(design?.body?.text ?? '');
    this.bodyExamples.set([...(design?.body?.examples ?? [])]);
    this.bindings.set({ header: bindings.header, body: [...bindings.body], buttons: [...bindings.buttons] });
    this.hasFooter.set(!!design?.footer);
    this.footerText.set(design?.footer?.text ?? '');
    this.buttons.set((design?.buttons ?? []).map((b) => fromWaButton(b)));
    const layout = waTemplateFormat(design);
    this.format.set(design?.category === 'MARKETING' ? layout : 'STANDARD');
    const cards = layout === 'CAROUSEL' ? (design?.carousel?.cards ?? []) : [];
    this.cardFormat.set(waTemplateHeaderFormat(cards[0]?.header) === 'VIDEO' ? 'VIDEO' : 'IMAGE');
    this.cards.set(
      cards.map((card, i) => ({
        media: card.header?.media_handle
          ? {
              media_handle: card.header.media_handle,
              media_key: card.header.media_key ?? '',
              media_url: card.header.media_url ?? '',
              filename: card.header.filename ?? '',
            }
          : null,
        text: card.body?.text ?? '',
        examples: [...(card.body?.examples ?? [])],
        bindings: [...(bindings.cards?.[i]?.body ?? [])],
        buttons: (card.buttons ?? []).map((b) => fromWaButton(b)),
        button_bindings: [...(bindings.cards?.[i]?.buttons ?? [])],
      })),
    );
    this.offerText.set(design?.limited_time_offer?.text ?? '');
    this.offerExpires.set(layout === 'LIMITED_TIME_OFFER' ? design?.limited_time_offer?.has_expiration === true : true);
    this.offerHours.set(String(bindings.offer_expiration_hours ?? WA_TEMPLATE_SPECIAL_LIMITS.OFFER_HOURS_DEFAULT));
  }
}
