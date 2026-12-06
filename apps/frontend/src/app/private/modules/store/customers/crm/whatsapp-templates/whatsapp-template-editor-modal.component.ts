import { Component, computed, effect, inject, input, model, output, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import {
  ButtonComponent,
  IconComponent,
  InputComponent,
  ModalComponent,
  SelectorComponent,
  TextareaComponent,
  ToastService,
} from '../../../../../../shared/components';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import {
  WA_TEMPLATE_BINDINGS,
  WA_TEMPLATE_CATEGORY_LABEL,
  WA_TEMPLATE_EDITABLE_CATEGORIES,
  WA_TEMPLATE_EDITABLE_STATUSES,
  WA_TEMPLATE_LANGUAGES,
  WA_TEMPLATE_LIMITS,
  WA_TEMPLATE_STATUS_LABEL,
  WaTemplateButton,
  WaTemplateCategory,
  WaTemplateDesign,
  WaTemplateIssue,
  waTemplateRejectionLabel,
  validateWaTemplate,
  waTemplateBodyVariableCount,
  waTemplateVariables,
} from '../../../../../../shared/constants/whatsapp-templates';
import { WhatsappTemplatesService } from './whatsapp-templates.service';
import { WaTemplateRow, readWaTemplateIssues } from './whatsapp-templates.interface';
import { WhatsappTemplatePreviewComponent } from './whatsapp-template-preview.component';

type ButtonType = WaTemplateButton['type'];

/** Editable form shape of one button; only the fields of its type are sent. */
interface ButtonDraft {
  type: ButtonType;
  text: string;
  url: string;
  example: string;
  phone_number: string;
}

type Busy = 'save' | 'submit' | null;

const BUTTON_TYPE_OPTIONS: { value: ButtonType; label: string }[] = [
  { value: 'QUICK_REPLY', label: 'Respuesta rápida' },
  { value: 'URL', label: 'Enlace' },
  { value: 'PHONE_NUMBER', label: 'Llamar' },
  { value: 'COPY_CODE', label: 'Copiar código' },
];

const BINDING_OPTIONS = [
  { value: '', label: 'Texto fijo' },
  ...WA_TEMPLATE_BINDINGS.map((b) => ({ value: b.token, label: b.label })),
];

const emptyButton = (type: ButtonType = 'QUICK_REPLY'): ButtonDraft => ({
  type,
  text: '',
  url: '',
  example: '',
  phone_number: '',
});

/** Meta limits per button type: how many of each may exist. */
const BUTTON_TYPE_MAX: Partial<Record<ButtonType, number>> = {
  URL: WA_TEMPLATE_LIMITS.URL_BUTTONS_MAX,
  PHONE_NUMBER: WA_TEMPLATE_LIMITS.PHONE_BUTTONS_MAX,
  COPY_CODE: WA_TEMPLATE_LIMITS.COPY_CODE_BUTTONS_MAX,
};

/**
 * Create / edit / view a WhatsApp message template with a live preview and the
 * same validation Meta enforces (`validateWaTemplate`; the API re-validates on
 * submit). Name and language are fixed once Meta has the template.
 */
@Component({
  selector: 'app-wa-template-editor-modal',
  standalone: true,
  imports: [
    FormsModule,
    ButtonComponent,
    IconComponent,
    InputComponent,
    ModalComponent,
    SelectorComponent,
    TextareaComponent,
    WhatsappTemplatePreviewComponent,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      [title]="title()"
      subtitle="Diseña el mensaje, revisa la vista previa y envíalo a Meta para su aprobación."
      size="xl"
      [fullScreenOnMobile]="true"
    >
      @if (isOpen()) {
        @if (rejectionReason()) {
          <div
            class="mb-4 flex items-start gap-2 rounded-xl bg-[var(--color-error)]/10 p-3 text-sm text-[var(--color-error)]"
            role="alert"
          >
            <app-icon name="alert-triangle" [size]="16" class="mt-0.5 shrink-0"></app-icon>
            <p><strong>Meta rechazó esta plantilla.</strong> {{ rejectionReason() }} Corrígela y vuelve a enviarla.</p>
          </div>
        }
        @if (readOnly()) {
          <p class="mb-4 rounded-xl bg-[var(--color-surface-muted)] p-3 text-sm text-[var(--color-text-secondary)]">
            @if (template()?.editable_in_vendix === false) {
              Esta plantilla usa formatos que el editor de Vendix aún no admite (multimedia, carrusel o autenticación). Edítala en Meta.
            } @else {
              Esta plantilla está en estado «{{ statusLabel() }}» y no se puede editar.
            }
          </p>
        }
        @if (template()?.campaign_blocker; as blocker) {
          <p class="mb-4 rounded-xl bg-[var(--color-warning)]/10 p-3 text-sm text-[var(--color-text-primary)]">
            No se podrá usar en campañas por ahora. {{ blocker }}
          </p>
        }

        <div class="grid gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
          <div class="flex min-w-0 flex-col gap-4">
            <app-input
              label="Nombre de la plantilla"
              placeholder="oferta_noviembre"
              [maxlength]="limits.NAME_MAX"
              [disabled]="readOnly() || nameLocked()"
              [error]="fieldError('name')"
              [helperText]="
                nameLocked()
                  ? 'El nombre no se puede cambiar una vez enviada a Meta.'
                  : 'Se escribe en minúsculas, con guion bajo en lugar de espacios.'
              "
              [ngModel]="name()"
              (ngModelChange)="setName($event)"
            ></app-input>

            <div class="grid gap-3 sm:grid-cols-2">
              <app-selector
                label="Categoría"
                [options]="categoryOptions"
                [value]="category()"
                [disabled]="readOnly()"
                [errorText]="fieldError('category') ?? ''"
                (valueChange)="setCategory($event)"
              ></app-selector>
              <app-selector
                label="Idioma"
                [options]="languageOptions"
                [value]="language()"
                [disabled]="readOnly() || nameLocked()"
                [errorText]="fieldError('language') ?? ''"
                (valueChange)="language.set(String($event ?? ''))"
              ></app-selector>
            </div>

            <div class="flex flex-col gap-2 rounded-2xl border border-[var(--color-border)] p-3">
              <label class="flex items-center gap-2 text-sm font-medium text-[var(--color-text-primary)]">
                <input
                  type="checkbox"
                  class="h-4 w-4 accent-[var(--color-primary)]"
                  [disabled]="readOnly()"
                  [ngModel]="hasHeader()"
                  (ngModelChange)="hasHeader.set($event)"
                />
                Encabezado de texto (opcional)
              </label>
              @if (hasHeader()) {
                <app-input
                  label="Encabezado"
                  placeholder="Ej.: Oferta para ti"
                  [maxlength]="limits.HEADER_TEXT_MAX"
                  [disabled]="readOnly()"
                  [error]="fieldError('header.text')"
                  [helperText]="headerText().length + ' / ' + limits.HEADER_TEXT_MAX + ' caracteres. Admite una variable (' + variableOne + ').'"
                  [ngModel]="headerText()"
                  (ngModelChange)="setHeaderText($event)"
                ></app-input>
                @if (headerHasVariable()) {
                  <app-input
                    label="Ejemplo de la variable del encabezado"
                    placeholder="Ej.: Laura"
                    [disabled]="readOnly()"
                    [error]="fieldError('header.example')"
                    [ngModel]="headerExample()"
                    (ngModelChange)="setHeaderExample($event)"
                  ></app-input>
                }
              }
            </div>

            <div class="flex flex-col gap-2">
              <app-textarea
                label="Cuerpo del mensaje"
                [rows]="6"
                [readonly]="readOnly()"
                [error]="fieldError('body.text')"
                [placeholder]="bodyPlaceholder"
                [ngModel]="bodyText()"
                (ngModelChange)="setBodyText($event)"
              ></app-textarea>
              <div class="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--color-text-muted)]">
                <span [class.text-[var(--color-error)]]="bodyText().length > limits.BODY_MAX">
                  {{ bodyText().length }} / {{ limits.BODY_MAX }} caracteres
                </span>
                @if (!readOnly()) {
                  <app-button variant="outline" size="sm" (clicked)="insertVariable()">
                    <app-icon name="plus" [size]="14" slot="icon"></app-icon>
                    Insertar variable {{ nextVariableLabel() }}
                  </app-button>
                }
              </div>
            </div>

            @if (variableRows().length) {
              <div class="flex flex-col gap-3 rounded-2xl border border-[var(--color-border)] p-3">
                <p class="text-sm font-medium text-[var(--color-text-primary)]">Variables del cuerpo</p>
                <p class="text-xs text-[var(--color-text-secondary)]">
                  Meta pide un ejemplo por variable. Elige qué dato real recibirá cada cliente, o deja texto fijo.
                </p>
                @for (row of variableRows(); track row) {
                  <div class="grid items-start gap-3 sm:grid-cols-2">
                    <app-input
                      [label]="'Ejemplo de {{' + (row + 1) + '}}'"
                      placeholder="Ej.: Laura"
                      [disabled]="readOnly()"
                      [error]="fieldError('body.examples.' + row)"
                      [ngModel]="exampleAt(row)"
                      (ngModelChange)="setExample(row, $event)"
                    ></app-input>
                    <app-selector
                      [label]="'Dato de {{' + (row + 1) + '}}'"
                      [options]="bindingOptions"
                      [value]="bindingAt(row)"
                      [disabled]="readOnly()"
                      (valueChange)="setBinding(row, String($event ?? ''))"
                    ></app-selector>
                  </div>
                }
              </div>
            }

            <div class="flex flex-col gap-2 rounded-2xl border border-[var(--color-border)] p-3">
              <label class="flex items-center gap-2 text-sm font-medium text-[var(--color-text-primary)]">
                <input
                  type="checkbox"
                  class="h-4 w-4 accent-[var(--color-primary)]"
                  [disabled]="readOnly()"
                  [ngModel]="hasFooter()"
                  (ngModelChange)="hasFooter.set($event)"
                />
                Pie de mensaje (opcional)
              </label>
              @if (hasFooter()) {
                <app-input
                  label="Pie"
                  placeholder="Ej.: Responde STOP para dejar de recibir mensajes"
                  [maxlength]="limits.FOOTER_MAX"
                  [disabled]="readOnly()"
                  [error]="fieldError('footer.text')"
                  [helperText]="footerText().length + ' / ' + limits.FOOTER_MAX + ' caracteres. No admite variables.'"
                  [ngModel]="footerText()"
                  (ngModelChange)="setFooterText($event)"
                ></app-input>
              }
            </div>

            <div class="flex flex-col gap-3 rounded-2xl border border-[var(--color-border)] p-3">
              <div class="flex items-center justify-between gap-2">
                <p class="text-sm font-medium text-[var(--color-text-primary)]">
                  Botones ({{ buttons().length }} / {{ limits.BUTTONS_MAX }})
                </p>
                @if (!readOnly()) {
                  <app-button
                    variant="outline"
                    size="sm"
                    [disabled]="buttons().length >= limits.BUTTONS_MAX"
                    (clicked)="addButton()"
                  >
                    <app-icon name="plus" [size]="14" slot="icon"></app-icon>
                    Agregar botón
                  </app-button>
                }
              </div>
              @if (fieldError('buttons'); as groupError) {
                <p class="text-sm text-[var(--color-error)]" role="alert">{{ groupError }}</p>
              }
              @for (button of buttons(); track $index; let i = $index) {
                <div class="flex flex-col gap-2 rounded-xl border border-[var(--color-border)] p-3">
                  <div class="flex items-end gap-2">
                    <div class="flex-1">
                      <app-selector
                        label="Tipo de botón"
                        [options]="buttonTypeOptions"
                        [value]="button.type"
                        [disabled]="readOnly()"
                        (valueChange)="setButtonType(i, $event)"
                      ></app-selector>
                    </div>
                    @if (!readOnly()) {
                      <button
                        type="button"
                        class="mb-1 inline-flex h-9 w-9 items-center justify-center rounded-md text-[var(--color-text-secondary)] hover:bg-[var(--color-border)]"
                        [attr.aria-label]="'Quitar botón ' + (i + 1)"
                        (click)="removeButton(i)"
                      >
                        <app-icon name="x" [size]="16"></app-icon>
                      </button>
                    }
                  </div>
                  @if (button.type !== 'COPY_CODE') {
                    <app-input
                      label="Texto del botón"
                      [maxlength]="limits.BUTTON_TEXT_MAX"
                      [disabled]="readOnly()"
                      [error]="fieldError('buttons.' + i + '.text')"
                      [ngModel]="button.text"
                      (ngModelChange)="patchButton(i, 'text', $event)"
                    ></app-input>
                  }
                  @if (button.type === 'URL') {
                    <app-input
                      label="Enlace"
                      placeholder="https://mitienda.com/oferta"
                      [disabled]="readOnly()"
                      [error]="fieldError('buttons.' + i + '.url')"
                      [helperText]="urlHelper"
                      [ngModel]="button.url"
                      (ngModelChange)="patchButton(i, 'url', $event)"
                    ></app-input>
                    @if (urlHasVariable(button.url)) {
                      <app-input
                        label="Enlace de ejemplo"
                        placeholder="https://mitienda.com/oferta/verano"
                        [disabled]="readOnly()"
                        [error]="fieldError('buttons.' + i + '.example')"
                        [ngModel]="button.example"
                        (ngModelChange)="patchButton(i, 'example', $event)"
                      ></app-input>
                    }
                  }
                  @if (button.type === 'PHONE_NUMBER') {
                    <app-input
                      label="Teléfono"
                      placeholder="+573001234567"
                      [maxlength]="limits.PHONE_MAX"
                      [disabled]="readOnly()"
                      [error]="fieldError('buttons.' + i + '.phone_number')"
                      [ngModel]="button.phone_number"
                      (ngModelChange)="patchButton(i, 'phone_number', $event)"
                    ></app-input>
                  }
                  @if (button.type === 'COPY_CODE') {
                    <app-input
                      label="Código de ejemplo"
                      placeholder="PROMO2026"
                      [maxlength]="limits.COPY_CODE_MAX"
                      [disabled]="readOnly()"
                      [error]="fieldError('buttons.' + i + '.example')"
                      [ngModel]="button.example"
                      (ngModelChange)="patchButton(i, 'example', $event)"
                    ></app-input>
                  }
                </div>
              }
            </div>

            @if (summaryIssues().length) {
              <div class="rounded-xl bg-[var(--color-warning)]/10 p-3 text-sm text-[var(--color-text-primary)]" role="alert">
                <p class="mb-1 font-medium">Antes de enviarla a Meta, corrige:</p>
                <ul class="list-disc pl-5">
                  @for (issue of summaryIssues(); track $index) {
                    <li>{{ issue.message }}</li>
                  }
                </ul>
              </div>
            }
            @if (error()) {
              <p class="text-sm text-[var(--color-error)]" role="alert">{{ error() }}</p>
            }
          </div>

          <div class="min-w-0">
            <div class="lg:sticky lg:top-0">
              <p class="mb-2 text-sm font-medium text-[var(--color-text-primary)]">Vista previa</p>
              <app-wa-template-preview [design]="design()"></app-wa-template-preview>
              <p class="mt-2 text-xs text-[var(--color-text-muted)]">
                Las variables se muestran con tus ejemplos. Cada cliente recibe sus propios datos.
              </p>
            </div>
          </div>
        </div>
      }

      <div slot="footer" class="flex flex-wrap justify-end gap-3">
        <app-button variant="outline" size="md" (clicked)="isOpen.set(false)">
          {{ readOnly() ? 'Cerrar' : 'Cancelar' }}
        </app-button>
        @if (!readOnly()) {
          <app-button
            variant="outline"
            size="md"
            [disabled]="busy() !== null || !name().trim()"
            [loading]="busy() === 'save'"
            (clicked)="saveDraft()"
          >
            Guardar borrador
          </app-button>
          <app-button
            variant="primary"
            size="md"
            [disabled]="busy() !== null || issues().length > 0"
            [loading]="busy() === 'submit'"
            (clicked)="submitToMeta()"
          >
            <app-icon name="send" [size]="14" slot="icon"></app-icon>
            Enviar a Meta
          </app-button>
        }
      </div>
    </app-modal>
  `,
})
export class WhatsappTemplateEditorModalComponent {
  private readonly api = inject(WhatsappTemplatesService);
  private readonly toast = inject(ToastService);

  readonly isOpen = model(false);
  /** Template to edit or view; `null` creates a new one. */
  readonly template = input<WaTemplateRow | null>(null);
  /** Emits the saved row (draft saved or submitted) so the list reloads. */
  readonly saved = output<WaTemplateRow>();

  protected readonly String = String;
  protected readonly variableOne = '{{1}}';
  protected readonly bodyPlaceholder = 'Hola {{1}}, en {{2}} tenemos una oferta para ti.';
  protected readonly urlHelper = 'Opcional: una variable {{1}} al final del enlace.';
  protected readonly limits = WA_TEMPLATE_LIMITS;
  protected readonly categoryOptions = WA_TEMPLATE_EDITABLE_CATEGORIES.map((c) => ({
    value: c,
    label: WA_TEMPLATE_CATEGORY_LABEL[c],
  }));
  protected readonly languageOptions = WA_TEMPLATE_LANGUAGES.map((l) => ({
    value: l.code,
    label: l.label,
  }));
  protected readonly bindingOptions = BINDING_OPTIONS;
  protected readonly buttonTypeOptions = BUTTON_TYPE_OPTIONS;

  protected readonly name = signal('');
  protected readonly category = signal<WaTemplateCategory>('MARKETING');
  protected readonly language = signal('es');
  protected readonly hasHeader = signal(false);
  protected readonly headerText = signal('');
  protected readonly headerExample = signal('');
  protected readonly bodyText = signal('');
  protected readonly bodyExamples = signal<string[]>([]);
  protected readonly bindings = signal<string[]>([]);
  protected readonly hasFooter = signal(false);
  protected readonly footerText = signal('');
  protected readonly buttons = signal<ButtonDraft[]>([]);

  protected readonly busy = signal<Busy>(null);
  protected readonly error = signal<string | null>(null);
  protected readonly serverIssues = signal<WaTemplateIssue[]>([]);
  protected readonly touched = signal<ReadonlySet<string>>(new Set());
  protected readonly attempted = signal(false);
  /** Id once saved in this session, so later saves PATCH instead of POST. */
  private readonly currentId = signal<number | null>(null);

  protected readonly readOnly = computed(() => {
    const row = this.template();
    return (
      !!row && (!WA_TEMPLATE_EDITABLE_STATUSES.includes(row.status) || row.editable_in_vendix === false)
    );
  });
  protected readonly nameLocked = computed(() => !!this.template()?.meta_template_id);
  protected readonly rejectionReason = computed(() => {
    const row = this.template();
    if (row?.status !== 'REJECTED') return null;
    return waTemplateRejectionLabel(row.rejection_reason) || 'Sin motivo informado.';
  });
  protected readonly statusLabel = computed(() => {
    const status = this.template()?.status;
    return status ? WA_TEMPLATE_STATUS_LABEL[status] : '';
  });
  protected readonly title = computed(() => {
    if (this.readOnly()) return 'Ver plantilla';
    return this.template() ? 'Editar plantilla' : 'Nueva plantilla';
  });

  protected readonly headerHasVariable = computed(() => waTemplateVariables(this.headerText()).length > 0);
  protected readonly variableRows = computed(() =>
    Array.from({ length: Math.min(waTemplateBodyVariableCount(this.bodyText()), 50) }, (_, i) => i),
  );
  protected readonly nextVariableLabel = computed(
    () => `{{${waTemplateBodyVariableCount(this.bodyText()) + 1}}}`,
  );

  /** Design assembled from the form; feeds the preview and the validator. */
  protected readonly design = computed<WaTemplateDesign>(() => {
    const count = waTemplateBodyVariableCount(this.bodyText());
    const examples = this.bodyExamples();
    const headerText = this.headerText();
    return {
      name: this.name().trim(),
      language: this.language(),
      category: this.category(),
      header: this.hasHeader()
        ? {
            text: headerText,
            ...(waTemplateVariables(headerText).length ? { example: this.headerExample() } : {}),
          }
        : null,
      body: {
        text: this.bodyText(),
        examples: Array.from({ length: count }, (_, i) => examples[i] ?? ''),
      },
      footer: this.hasFooter() ? { text: this.footerText() } : null,
      buttons: this.buttons().map((b) => this.toButton(b)),
    };
  });

  protected readonly issues = computed(() => validateWaTemplate(this.design()));

  private readonly localIssueMap = computed(() => this.toMap(this.issues()));
  private readonly serverIssueMap = computed(() => this.toMap(this.serverIssues()));

  /** The summary appears once the user typed something or tried to save. */
  protected readonly summaryIssues = computed(() =>
    this.attempted() || this.touched().size > 0 ? this.issues() : [],
  );

  constructor() {
    effect(() => {
      if (!this.isOpen()) return;
      const row = this.template();
      untracked(() => this.load(row));
    });
  }

  protected fieldError(field: string): string | undefined {
    const local = this.touched().has(field) || this.attempted() ? this.localIssueMap().get(field) : undefined;
    return local ?? this.serverIssueMap().get(field);
  }

  protected urlHasVariable(url: string): boolean {
    return waTemplateVariables(url).length > 0;
  }

  protected exampleAt(index: number): string {
    return this.bodyExamples()[index] ?? '';
  }

  protected bindingAt(index: number): string {
    return this.bindings()[index] ?? '';
  }

  protected setName(value: string): void {
    const normalized = String(value ?? '')
      .toLowerCase()
      .replace(/\s+/g, '_')
      .replace(/[^a-z0-9_]/g, '')
      .slice(0, WA_TEMPLATE_LIMITS.NAME_MAX);
    this.name.set(normalized);
    this.touch('name');
  }

  protected setHeaderText(value: string): void {
    this.headerText.set(value ?? '');
    this.touch('header.text');
  }

  protected setHeaderExample(value: string): void {
    this.headerExample.set(value ?? '');
    this.touch('header.example');
  }

  protected setBodyText(value: string): void {
    this.bodyText.set(value ?? '');
    this.touch('body.text');
  }

  protected setFooterText(value: string): void {
    this.footerText.set(value ?? '');
    this.touch('footer.text');
  }

  protected setExample(index: number, value: string): void {
    this.bodyExamples.update((list) => this.withAt(list, index, value ?? ''));
    this.touch(`body.examples.${index}`);
  }

  protected setBinding(index: number, value: string): void {
    this.bindings.update((list) => this.withAt(list, index, value));
  }

  /** Appends the next `{{n}}` to the body (the caret position is not tracked). */
  protected insertVariable(): void {
    const next = waTemplateBodyVariableCount(this.bodyText()) + 1;
    this.bodyText.update((text) => `${text}${text && !/\s$/.test(text) ? ' ' : ''}{{${next}}}`);
    this.touch('body.text');
  }

  protected addButton(): void {
    this.buttons.update((list) =>
      list.length >= WA_TEMPLATE_LIMITS.BUTTONS_MAX ? list : [...list, emptyButton(this.firstFreeType())],
    );
  }

  protected removeButton(index: number): void {
    this.buttons.update((list) => list.filter((_, i) => i !== index));
  }

  protected setCategory(value: string | number | null): void {
    const category = WA_TEMPLATE_EDITABLE_CATEGORIES.find((c) => c === value);
    if (category) this.category.set(category);
  }

  protected setButtonType(index: number, value: string | number | null): void {
    const type = BUTTON_TYPE_OPTIONS.find((o) => o.value === value)?.value;
    if (!type) return;
    this.buttons.update((list) => list.map((b, i) => (i === index ? { ...b, type } : b)));
    this.touch('buttons');
  }

  protected patchButton(index: number, key: 'text' | 'url' | 'example' | 'phone_number', value: string): void {
    this.buttons.update((list) => list.map((b, i) => (i === index ? { ...b, [key]: value ?? '' } : b)));
    this.touch(`buttons.${index}.${key}`);
  }

  protected async saveDraft(): Promise<void> {
    if (this.busy() || !this.name().trim()) return;
    this.attempted.set(true);
    this.busy.set('save');
    this.error.set(null);
    this.serverIssues.set([]);
    try {
      const row = await this.persist();
      this.toast.success('Plantilla guardada como borrador');
      this.saved.emit(row);
      this.isOpen.set(false);
    } catch (error) {
      this.showError(error);
    } finally {
      this.busy.set(null);
    }
  }

  protected async submitToMeta(): Promise<void> {
    this.attempted.set(true);
    if (this.busy() || this.issues().length) return;
    this.busy.set('submit');
    this.error.set(null);
    this.serverIssues.set([]);
    try {
      const row = await this.persist();
      // The row is saved from here on: if Meta's submit fails the list still reloads.
      this.saved.emit(row);
      const submitted = await firstValueFrom(this.api.submit(row.id));
      this.toast.success('Plantilla enviada a Meta. Queda en revisión.');
      this.saved.emit(submitted);
      this.isOpen.set(false);
    } catch (error) {
      this.showError(error);
    } finally {
      this.busy.set(null);
    }
  }

  private async persist(): Promise<WaTemplateRow> {
    const payload = { design: this.design(), variable_bindings: this.bindingsPayload() };
    const id = this.currentId() ?? this.template()?.id ?? null;
    const row = id
      ? await firstValueFrom(this.api.update(id, payload))
      : await firstValueFrom(this.api.create(payload));
    this.currentId.set(row.id);
    return row;
  }

  private bindingsPayload(): string[] {
    const count = waTemplateBodyVariableCount(this.bodyText());
    return Array.from({ length: count }, (_, i) => this.bindings()[i] ?? '');
  }

  private showError(error: unknown): void {
    this.serverIssues.set(readWaTemplateIssues(error));
    this.error.set(parseApiError(error).userMessage);
  }

  private toButton(draft: ButtonDraft): WaTemplateButton {
    switch (draft.type) {
      case 'URL':
        return {
          type: 'URL',
          text: draft.text,
          url: draft.url,
          ...(waTemplateVariables(draft.url).length ? { example: draft.example } : {}),
        };
      case 'PHONE_NUMBER':
        return { type: 'PHONE_NUMBER', text: draft.text, phone_number: draft.phone_number };
      case 'COPY_CODE':
        return { type: 'COPY_CODE', example: draft.example };
      default:
        return { type: 'QUICK_REPLY', text: draft.text };
    }
  }

  /** First button type that still has room under Meta's per-type limits. */
  private firstFreeType(): ButtonType {
    const list = this.buttons();
    const free = BUTTON_TYPE_OPTIONS.find(
      (o) => list.filter((b) => b.type === o.value).length < (BUTTON_TYPE_MAX[o.value] ?? Infinity),
    );
    return free?.value ?? 'QUICK_REPLY';
  }

  private touch(field: string): void {
    if (!this.touched().has(field)) this.touched.update((set) => new Set(set).add(field));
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

  private load(row: WaTemplateRow | null): void {
    const design = row?.design;
    this.name.set(design?.name ?? row?.name ?? '');
    this.category.set(design?.category ?? 'MARKETING');
    this.language.set(design?.language ?? row?.language ?? 'es');
    this.hasHeader.set(!!design?.header);
    this.headerText.set(design?.header?.text ?? '');
    this.headerExample.set(design?.header?.example ?? '');
    this.bodyText.set(design?.body.text ?? '');
    this.bodyExamples.set([...(design?.body.examples ?? [])]);
    this.bindings.set([...(row?.variable_bindings ?? [])]);
    this.hasFooter.set(!!design?.footer);
    this.footerText.set(design?.footer?.text ?? '');
    this.buttons.set(
      (design?.buttons ?? []).map((b) => ({
        ...emptyButton(b.type),
        text: 'text' in b ? b.text : '',
        url: b.type === 'URL' ? b.url : '',
        example: b.type === 'URL' || b.type === 'COPY_CODE' ? (b.example ?? '') : '',
        phone_number: b.type === 'PHONE_NUMBER' ? b.phone_number : '',
      })),
    );
    this.currentId.set(null);
    this.busy.set(null);
    this.error.set(null);
    this.serverIssues.set([]);
    this.touched.set(new Set());
    this.attempted.set(false);
  }
}
