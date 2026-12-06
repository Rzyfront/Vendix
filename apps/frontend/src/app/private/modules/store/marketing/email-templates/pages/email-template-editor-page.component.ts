import {
  Component,
  ElementRef,
  computed,
  effect,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { DomSanitizer } from '@angular/platform-browser';
import { ActivatedRoute, Router } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import { ImageUploadService } from '../../../../../../shared/services/image-upload.service';
import {
  CardComponent,
  DialogService,
  IconComponent,
  StickyHeaderActionButton,
  StickyHeaderComponent,
  ToastService,
} from '../../../../../../shared/components';
import {
  EmailTemplatePreview,
  EmailTemplateVariableGroup,
} from '../email-templates.interface';
import { EmailTemplatesService } from '../email-templates.service';
import type { IconName } from '../../../../../../shared/components/icon/icons.registry';
import {
  EMAIL_BLOCKS,
  EmailBlock,
  appendBlock,
  buildStarterEmailHtml,
  insertAt,
  serializeDocument,
  sanitizeEmailHtml,
  variableToken,
} from '../utils/email-template-blocks';

type EditorView = 'design' | 'code' | 'preview';
type PreviewDevice = 'desktop' | 'mobile';
type InsertTarget = 'subject' | 'body';

const PREVIEW_DEBOUNCE_MS = 400;

/**
 * QUI-1131 · Email template editor with three synchronized views:
 * Diseño (visual, editable in place), Código HTML and Vista previa (rendered
 * by the backend with sample data, desktop and mobile widths).
 */
@Component({
  selector: 'app-email-template-editor-page',
  standalone: true,
  imports: [CardComponent, IconComponent, StickyHeaderComponent],
  template: `
    <div class="w-full">
      <app-sticky-header
        [title]="headerTitle()"
        subtitle="Diseña el correo con bloques, imágenes y datos de tu negocio"
        icon="mail"
        [showBackButton]="true"
        backRoute="/admin/marketing/email-templates"
        [badgeText]="dirty() ? 'Sin guardar' : ''"
        badgeColor="yellow"
        [actions]="headerActions()"
        (actionClicked)="onHeaderAction($event)"
      />

      <div class="flex flex-col gap-3 p-2 md:gap-4 md:p-4">
        <app-card [responsive]="true">
          <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
            <label class="flex flex-col gap-1 text-sm">
              <span class="font-medium text-text-primary">Nombre de la plantilla</span>
              <input
                class="h-10 rounded-[10px] border border-border bg-surface px-3 text-sm text-text-primary outline-none focus:border-primary focus:ring-2 focus:ring-primary/20"
                maxlength="150"
                [value]="name()"
                (input)="onName($any($event.target).value)"
                placeholder="Ej.: Promoción de temporada"
              />
            </label>
            <label class="flex flex-col gap-1 text-sm">
              <span class="font-medium text-text-primary">Asunto del correo</span>
              <input
                #subjectInput
                class="h-10 rounded-[10px] border border-border bg-surface px-3 text-sm text-text-primary outline-none focus:border-primary focus:ring-2 focus:ring-primary/20"
                maxlength="255"
                [value]="subject()"
                (input)="onSubject($any($event.target).value)"
                (focus)="insertTarget.set('subject')"
                [placeholder]="subjectPlaceholder"
              />
            </label>
          </div>
        </app-card>

        <div class="flex flex-wrap items-center justify-between gap-2">
          <div
            class="inline-flex rounded-[10px] border border-border bg-surface p-1"
            role="tablist"
            aria-label="Vistas del editor"
          >
            @for (tab of viewTabs; track tab.id) {
              <button
                type="button"
                role="tab"
                class="flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm transition"
                [class.bg-primary]="view() === tab.id"
                [class.text-white]="view() === tab.id"
                [class.text-text-secondary]="view() !== tab.id"
                [attr.aria-selected]="view() === tab.id"
                (click)="setView(tab.id)"
              >
                <app-icon [name]="tab.icon" [size]="15"></app-icon>
                {{ tab.label }}
              </button>
            }
          </div>

          @if (view() === 'preview') {
            <div
              class="inline-flex rounded-[10px] border border-border bg-surface p-1"
              aria-label="Tamaño de la vista previa"
            >
              <button
                type="button"
                class="flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm"
                [class.bg-primary]="device() === 'desktop'"
                [class.text-white]="device() === 'desktop'"
                (click)="device.set('desktop')"
              >
                <app-icon name="monitor" [size]="15"></app-icon> Escritorio
              </button>
              <button
                type="button"
                class="flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm"
                [class.bg-primary]="device() === 'mobile'"
                [class.text-white]="device() === 'mobile'"
                (click)="device.set('mobile')"
              >
                <app-icon name="smartphone" [size]="15"></app-icon> Móvil
              </button>
            </div>
          }
        </div>

        <div
          class="grid grid-cols-1 gap-3 md:gap-4"
          [class]="layoutClass()"
        >
          <app-card [responsive]="true" [padding]="false">
            @if (loading()) {
              <div class="flex h-[560px] items-center justify-center text-text-secondary">
                <app-icon name="loader-2" [size]="22" [spin]="true"></app-icon>
              </div>
            }
            <!-- The three panes stay mounted so the design frame keeps its
                 document; only the visible one changes. -->
            <!-- Sandboxed without scripts: the editor reaches the document
                 (same origin), but nothing inside the template can run. -->
            <iframe
              #designFrame
              sandbox="allow-same-origin"
              title="Diseño del correo"
              class="h-[640px] w-full rounded-[10px] bg-white"
              [class.hidden]="loading() || view() !== 'design'"
            ></iframe>
            <textarea
              #codeArea
              class="h-[640px] w-full resize-none rounded-[10px] bg-surface p-3 font-mono text-xs leading-5 text-text-primary outline-none"
              [class.hidden]="loading() || view() !== 'code'"
              spellcheck="false"
              aria-label="Código HTML del correo"
              [value]="html()"
              (input)="onCode($any($event.target).value)"
              (focus)="insertTarget.set('body')"
            ></textarea>
            @if (!loading() && view() === 'preview') {
              <div class="flex flex-col items-center gap-2 bg-surface-muted p-3">
                <p class="w-full text-sm text-text-secondary">
                  <span class="font-medium text-text-primary">Asunto:</span>
                  {{ preview()?.subject || 'Sin asunto' }}
                </p>
                @if (previewLoading() && !preview()) {
                  <div class="flex h-[560px] items-center text-text-secondary">
                    <app-icon name="loader-2" [size]="22" [spin]="true"></app-icon>
                  </div>
                } @else {
                  <iframe
                    title="Vista previa del correo"
                    sandbox=""
                    class="h-[640px] rounded-[10px] border border-border bg-white transition-all"
                    [style.width.px]="device() === 'mobile' ? 375 : 680"
                    [style.max-width.%]="100"
                    [srcdoc]="previewDocument()"
                  ></iframe>
                }
                <p class="text-xs text-text-secondary">
                  Vista previa con datos de ejemplo. Al enviarse, cada
                  destinatario ve sus propios datos; si falta alguno, se muestra
                  el valor por defecto.
                </p>
              </div>
            }
          </app-card>

          @if (view() !== 'preview') {
            <div class="flex flex-col gap-3">
              <app-card [responsive]="true">
                <h3 class="mb-2 text-sm font-semibold text-text-primary">Bloques</h3>
                <div class="grid grid-cols-2 gap-2">
                  @for (block of blocks; track block.id) {
                    <button
                      type="button"
                      class="flex items-center gap-1.5 rounded-lg border border-border bg-surface px-2 py-2 text-left text-xs text-text-primary hover:border-primary"
                      (click)="addBlock(block)"
                    >
                      <app-icon [name]="block.icon" [size]="14"></app-icon>
                      {{ block.label }}
                    </button>
                  }
                  <button
                    type="button"
                    class="col-span-2 flex items-center justify-center gap-1.5 rounded-lg border border-dashed border-border bg-surface px-2 py-2 text-xs text-text-primary hover:border-primary disabled:opacity-60"
                    [disabled]="uploading()"
                    (click)="imageInput.click()"
                  >
                    <app-icon
                      [name]="uploading() ? 'loader-2' : 'upload'"
                      [size]="14"
                      [spin]="uploading()"
                    ></app-icon>
                    {{ uploading() ? 'Subiendo imagen...' : 'Subir imagen' }}
                  </button>
                  <input
                    #imageInput
                    type="file"
                    accept="image/png,image/jpeg,image/gif,image/webp"
                    class="hidden"
                    (change)="onImageSelected($event)"
                  />
                </div>
                <p class="mt-2 text-xs text-text-secondary">
                  En Diseño, los bloques se agregan al final y la imagen donde
                  está el cursor. En Código, donde está el cursor.
                </p>
              </app-card>

              <app-card [responsive]="true">
                <h3 class="mb-1 text-sm font-semibold text-text-primary">
                  Datos del negocio
                </h3>
                <p class="mb-2 text-xs text-text-secondary">
                  Se insertan en el {{ insertTarget() === 'subject' ? 'asunto' : 'cuerpo' }}
                  y se reemplazan al enviar.
                </p>
                <div class="flex max-h-[420px] flex-col gap-1 overflow-y-auto">
                  @for (group of groups(); track group.key) {
                    <details class="rounded-lg border border-border" [open]="$first">
                      <summary
                        class="cursor-pointer px-2 py-1.5 text-xs font-semibold text-text-primary"
                      >
                        {{ group.label }}
                      </summary>
                      <div class="flex flex-wrap gap-1 px-2 pb-2">
                        @for (variable of group.variables; track variable.key) {
                          <button
                            type="button"
                            class="rounded-full border border-border bg-surface px-2 py-0.5 text-xs text-text-primary hover:border-primary"
                            [title]="tokenFor(variable.key) + (variable.fallback ? ' · Por defecto: ' + variable.fallback : '')"
                            (mousedown)="$event.preventDefault()"
                            (click)="insertVariable(variable.key)"
                          >
                            {{ variable.label }}
                          </button>
                        }
                      </div>
                    </details>
                  }
                </div>
                <p class="mt-2 text-xs text-text-secondary">
                  Valor por defecto propio:
                  <code class="rounded bg-surface-muted px-1">{{ fallbackExample }}</code>
                </p>
              </app-card>
            </div>
          }
        </div>
      </div>
    </div>
  `,
})
export class EmailTemplateEditorPageComponent {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly service = inject(EmailTemplatesService);
  private readonly uploads = inject(ImageUploadService);
  private readonly toast = inject(ToastService);
  private readonly sanitizer = inject(DomSanitizer);
  private readonly dialog = inject(DialogService);

  private readonly designFrame =
    viewChild<ElementRef<HTMLIFrameElement>>('designFrame');
  private readonly codeArea =
    viewChild<ElementRef<HTMLTextAreaElement>>('codeArea');
  private readonly subjectInput =
    viewChild<ElementRef<HTMLInputElement>>('subjectInput');

  protected readonly blocks = EMAIL_BLOCKS;
  protected readonly fallbackExample = '{{customer.first_name|amigo}}';
  protected readonly subjectPlaceholder =
    'Ej.: {{customer.first_name}}, tenemos algo para ti';
  protected readonly viewTabs: { id: EditorView; label: string; icon: IconName }[] =
    [
      { id: 'design', label: 'Diseño', icon: 'layout-template' },
      { id: 'code', label: 'Código HTML', icon: 'code' },
      { id: 'preview', label: 'Vista previa', icon: 'eye' },
    ];

  protected readonly templateId = signal<number | null>(null);
  protected readonly name = signal('');
  protected readonly subject = signal('');
  protected readonly html = signal('');
  protected readonly view = signal<EditorView>('design');
  protected readonly device = signal<PreviewDevice>('desktop');
  protected readonly insertTarget = signal<InsertTarget>('body');
  protected readonly groups = signal<EmailTemplateVariableGroup[]>([]);
  protected readonly loading = signal(true);
  protected readonly saving = signal(false);
  protected readonly uploading = signal(false);
  protected readonly dirty = signal(false);
  protected readonly preview = signal<EmailTemplatePreview | null>(null);
  protected readonly previewLoading = signal(false);

  protected readonly headerTitle = computed(
    () => this.name().trim() || 'Nueva plantilla de correo',
  );
  protected readonly headerActions = computed<StickyHeaderActionButton[]>(
    () => [
      {
        id: 'save',
        label: 'Guardar',
        variant: 'primary',
        icon: 'save',
        loading: this.saving(),
        disabled: this.loading() || this.saving(),
      },
    ],
  );
  protected readonly layoutClass = computed(() =>
    this.view() === 'preview' ? '' : 'lg:grid-cols-[minmax(0,1fr)_300px]',
  );
  protected readonly previewDocument = computed(() =>
    this.sanitizer.bypassSecurityTrustHtml(this.preview()?.body_html ?? ''),
  );

  /** HTML currently loaded in the design frame, and the frame holding it. */
  private designHtml: string | null = null;
  private designDocument: Document | null = null;
  private previewRequest = 0;

  constructor() {
    // Code → Diseño: rewrite the design frame whenever the HTML changed
    // outside of it (load, code edits, appended blocks).
    effect(() => {
      const frame = this.designFrame()?.nativeElement;
      const html = this.html();
      if (!frame || this.loading()) return;
      untracked(() => {
        if (frame.contentDocument !== this.designDocument || html !== this.designHtml) {
          this.writeDesign(frame, html);
        }
      });
    });

    // Vista previa: render with sample data, debounced while typing.
    effect((onCleanup) => {
      if (this.view() !== 'preview') return;
      const payload = { subject: this.subject(), body_html: this.html() };
      const timer = setTimeout(
        () => void this.loadPreview(payload),
        PREVIEW_DEBOUNCE_MS,
      );
      onCleanup(() => clearTimeout(timer));
    });

    void this.init();
  }

  protected tokenFor(key: string): string {
    return variableToken(key);
  }

  protected setView(view: EditorView): void {
    this.view.set(view);
  }

  protected onName(value: string): void {
    this.name.set(value);
    this.dirty.set(true);
  }

  protected onSubject(value: string): void {
    this.subject.set(value);
    this.dirty.set(true);
  }

  /** Código → Diseño and Vista previa follow through the `html` signal. */
  protected onCode(value: string): void {
    this.html.set(value);
    this.dirty.set(true);
  }

  protected insertVariable(key: string): void {
    const token = variableToken(key);

    if (this.insertTarget() === 'subject') {
      const input = this.subjectInput()?.nativeElement;
      const result = insertAt(
        this.subject(),
        token,
        input?.selectionStart,
        input?.selectionEnd,
      );
      this.onSubject(result.value);
      this.restoreCaret(input, result.caret);
      return;
    }

    if (this.view() === 'code') {
      this.insertInCode(token);
      return;
    }

    const doc = this.designDocument;
    if (!doc) return;
    this.focusDesign();
    this.ensureCaret(doc);
    doc.execCommand('insertText', false, token);
    this.syncFromDesign();
  }

  protected addBlock(block: EmailBlock): void {
    if (this.view() === 'code') {
      this.insertInCode(`\n${block.html}\n`);
      return;
    }
    this.html.set(appendBlock(this.html(), block.html));
    this.dirty.set(true);
  }

  protected async onImageSelected(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;

    this.uploading.set(true);
    try {
      const result = await firstValueFrom(
        this.uploads.uploadFile(file, 'email_templates'),
      );
      const alt = file.name.replace(/\.[^.]+$/, '').replace(/"/g, '');
      const img = `<img src="${result.url}" alt="${alt}" width="552" style="display:block;width:100%;max-width:552px;height:auto;border:0;">`;
      this.insertImage(img);
      this.toast.success('Imagen agregada.');
    } catch (error) {
      this.toast.error(extractApiErrorMessage(error));
    } finally {
      this.uploading.set(false);
    }
  }

  protected onHeaderAction(id: string): void {
    if (id === 'save') void this.save();
  }

  private async init(): Promise<void> {
    const idParam = this.route.snapshot.paramMap.get('id');
    const id = idParam ? Number(idParam) : null;

    try {
      const [variables, template] = await Promise.all([
        firstValueFrom(this.service.variables()),
        id ? firstValueFrom(this.service.get(id)) : Promise.resolve(null),
      ]);
      this.groups.set(variables.data ?? []);

      if (template?.data) {
        this.templateId.set(template.data.id);
        this.name.set(template.data.name);
        this.subject.set(template.data.subject);
        this.html.set(template.data.body_html);
      } else {
        this.subject.set('{{customer.first_name}}, tenemos algo para ti');
        this.html.set(buildStarterEmailHtml());
      }
    } catch (error) {
      this.toast.error(extractApiErrorMessage(error));
      if (id) void this.router.navigate(['/admin/marketing/email-templates']);
    } finally {
      this.loading.set(false);
    }
  }

  /** Route guard: leaving with unsaved changes asks first. */
  async canLeave(): Promise<boolean> {
    if (!this.dirty()) return true;
    return this.dialog.confirm({
      title: 'Salir sin guardar',
      message: 'Hay cambios sin guardar en la plantilla. Si sales, se perderán.',
      confirmText: 'Salir sin guardar',
      cancelText: 'Seguir editando',
      confirmVariant: 'danger',
    });
  }

  private async save(): Promise<void> {
    const name = this.name().trim();
    const subject = this.subject().trim();
    if (!name) {
      this.toast.error('Escribe un nombre para la plantilla.');
      return;
    }
    if (!subject) {
      this.toast.error('Escribe el asunto del correo.');
      return;
    }

    this.saving.set(true);
    const payload = { name, subject, body_html: this.html() };
    try {
      const id = this.templateId();
      const response = await firstValueFrom(
        id ? this.service.update(id, payload) : this.service.create(payload),
      );
      this.dirty.set(false);
      this.toast.success('Plantilla guardada.');
      if (!id && response.data) {
        this.templateId.set(response.data.id);
        void this.router.navigate(
          ['/admin/marketing/email-templates', response.data.id],
          { replaceUrl: true },
        );
      }
    } catch (error) {
      this.toast.error(extractApiErrorMessage(error));
    } finally {
      this.saving.set(false);
    }
  }

  private async loadPreview(payload: {
    subject: string;
    body_html: string;
  }): Promise<void> {
    const request = ++this.previewRequest;
    this.previewLoading.set(true);
    try {
      const response = await firstValueFrom(this.service.preview(payload));
      if (request === this.previewRequest) this.preview.set(response.data);
    } catch (error) {
      if (request === this.previewRequest) {
        this.toast.error(extractApiErrorMessage(error));
      }
    } finally {
      if (request === this.previewRequest) this.previewLoading.set(false);
    }
  }

  private writeDesign(frame: HTMLIFrameElement, html: string): void {
    const doc = frame.contentDocument;
    if (!doc) return;
    doc.open();
    doc.write(sanitizeEmailHtml(html));
    doc.close();
    doc.designMode = 'on';
    // `document.open()` drops the previous listeners, so attach them again.
    doc.addEventListener('input', () => this.syncFromDesign());
    doc.addEventListener('focusin', () => this.insertTarget.set('body'));
    doc.addEventListener('mousedown', () => this.insertTarget.set('body'));
    this.designDocument = doc;
    this.designHtml = html;
  }

  /** Diseño → Código: serialize the edited document into the `html` signal. */
  private syncFromDesign(): void {
    const doc = this.designDocument;
    if (!doc?.documentElement) return;
    const html = serializeDocument(doc);
    this.designHtml = html;
    this.html.set(html);
    this.dirty.set(true);
  }

  private insertImage(img: string): void {
    if (this.view() === 'code') {
      this.insertInCode(img);
      return;
    }
    const doc = this.designDocument;
    if (doc && this.hasCaret(doc)) {
      this.focusDesign();
      doc.execCommand('insertHTML', false, img);
      this.syncFromDesign();
      return;
    }
    this.html.set(
      appendBlock(
        this.html(),
        `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:8px 24px;">${img}</td></tr></table>`,
      ),
    );
    this.dirty.set(true);
  }

  private insertInCode(snippet: string): void {
    const area = this.codeArea()?.nativeElement;
    const result = insertAt(
      this.html(),
      snippet,
      area?.selectionStart,
      area?.selectionEnd,
    );
    this.onCode(result.value);
    this.restoreCaret(area, result.caret);
  }

  private restoreCaret(
    element: HTMLInputElement | HTMLTextAreaElement | undefined,
    caret: number,
  ): void {
    if (!element) return;
    setTimeout(() => {
      element.focus();
      element.setSelectionRange(caret, caret);
    });
  }

  private focusDesign(): void {
    this.designFrame()?.nativeElement.contentWindow?.focus();
  }

  private hasCaret(doc: Document): boolean {
    const selection = doc.getSelection();
    return (
      !!selection &&
      selection.rangeCount > 0 &&
      !!doc.body &&
      doc.body.contains(selection.anchorNode)
    );
  }

  /** Without a caret, variables go at the end of the content. */
  private ensureCaret(doc: Document): void {
    if (this.hasCaret(doc)) return;
    const target =
      doc.querySelector('[data-vx-content]') ?? doc.body ?? doc.documentElement;
    const range = doc.createRange();
    range.selectNodeContents(target);
    range.collapse(false);
    const selection = doc.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
  }
}
