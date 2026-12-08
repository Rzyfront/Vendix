import {
  Component,
  ElementRef,
  computed,
  effect,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { DomSanitizer } from '@angular/platform-browser';
import { ActivatedRoute, Router } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import {
  ButtonComponent,
  CardComponent,
  CustomerSelectComponent,
  CustomerSelectOption,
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
import { insertAt, variableToken } from '../utils/email-template-blocks';
import {
  EMAIL_BASE_TEMPLATES,
  EmailBaseTemplate,
} from '../utils/email-base-templates';
import {
  EmailDesignerChange,
  EmailDesignerComponent,
} from '../components/email-designer.component';
import {
  VexEmailChatPanelComponent,
  VexEmailProposal,
} from '../vex/vex-email-chat-panel.component';
import type { EmailDraft } from '../vex/vex-email-design.service';

type EditorView = 'design' | 'code' | 'preview';
type PreviewDevice = 'desktop' | 'mobile';
type InsertTarget = 'subject' | 'body';
type Viewer = 'sample' | 'customer';

const PREVIEW_DEBOUNCE_MS = 400;

/**
 * QUI-1131 · Email template editor: Diseño (GrapesJS + MJML, drag and drop),
 * Código HTML (compiled email HTML; editable only for templates created with
 * HTML) and Vista previa (rendered by the backend with sample data or with a
 * real customer of the store).
 */
import { templatesUrl } from '../../../../../../shared/constants/templates-module.constant';
@Component({
  selector: 'app-email-template-editor-page',
  standalone: true,
  imports: [
    ButtonComponent,
    CardComponent,
    CustomerSelectComponent,
    EmailDesignerComponent,
    IconComponent,
    StickyHeaderComponent,
    VexEmailChatPanelComponent,
  ],
  template: `
    <div class="w-full">
      <app-sticky-header
        [title]="headerTitle()"
        subtitle="Diseña el correo con bloques, imágenes y datos de tu negocio"
        icon="mail"
        [showBackButton]="true"
        [backRoute]="listRoute"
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

        @if (galleryOpen()) {
          <app-card [responsive]="true">
            <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 class="text-base font-semibold text-text-primary">
                  Elige un punto de partida
                </h2>
                <p class="text-xs text-text-secondary">
                  Todas se pueden cambiar por completo en el diseñador.
                </p>
              </div>
              @if (templateId()) {
                <app-button variant="outline" size="sm" (clicked)="galleryOpen.set(false)">
                  Cancelar
                </app-button>
              }
            </div>
            <div class="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
              @for (base of baseTemplates; track base.id) {
                <button
                  type="button"
                  class="flex flex-col items-start gap-2 rounded-[12px] border border-border bg-surface p-4 text-left transition hover:border-primary hover:shadow-sm"
                  [attr.data-testid]="'base-' + base.id"
                  (click)="pickBase(base)"
                >
                  <span class="flex h-9 w-9 items-center justify-center rounded-lg bg-primary/10 text-primary">
                    <app-icon [name]="base.icon" [size]="18"></app-icon>
                  </span>
                  <span class="text-sm font-semibold text-text-primary">{{ base.name }}</span>
                  <span class="text-xs text-text-secondary">{{ base.description }}</span>
                </button>
              }
            </div>
          </app-card>
        } @else {
          @if (!loading() && !hasDesign()) {
            <div
              class="flex flex-col gap-2 rounded-[12px] border border-border bg-surface-muted p-3 text-sm text-text-secondary sm:flex-row sm:items-center sm:justify-between"
              data-testid="html-mode-notice"
            >
              <span>
                Esta plantilla se creó con HTML. Puedes seguir editándola en
                Código HTML o empezar un diseño visual desde una plantilla base.
              </span>
              <app-button variant="outline" size="sm" (clicked)="openGallery()">
                Empezar un diseño visual
              </app-button>
            </div>
          }

          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex flex-wrap items-center gap-2">
              <div
                class="inline-flex rounded-[10px] border border-border bg-surface p-1"
                role="tablist"
                aria-label="Vistas del editor"
              >
                @for (tab of viewTabs(); track tab.id) {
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
              <app-button
                variant="ai"
                size="sm"
                [disabled]="!hasDesign()"
                (clicked)="vexOpen.set(!vexOpen())"
              >
                <app-icon slot="icon" name="sparkles" [size]="15"></app-icon>
                Diseñar con Vex
              </app-button>
            </div>

            @if (view() === 'preview') {
              <div class="flex flex-wrap items-center gap-2">
                <div
                  class="inline-flex rounded-[10px] border border-border bg-surface p-1"
                  aria-label="Ver como"
                >
                  <button
                    type="button"
                    class="rounded-lg px-3 py-1.5 text-sm"
                    [class.bg-primary]="viewer() === 'sample'"
                    [class.text-white]="viewer() === 'sample'"
                    (click)="viewer.set('sample')"
                  >
                    Cliente de ejemplo
                  </button>
                  <button
                    type="button"
                    class="rounded-lg px-3 py-1.5 text-sm"
                    [class.bg-primary]="viewer() === 'customer'"
                    [class.text-white]="viewer() === 'customer'"
                    (click)="viewer.set('customer')"
                  >
                    Cliente real
                  </button>
                </div>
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
              </div>
            }
          </div>

          @if (view() === 'preview' && viewer() === 'customer') {
            <app-card [responsive]="true">
              <app-customer-select
                label="Cliente para la vista previa"
                placeholder="Buscar por nombre o correo..."
                [allowCreate]="false"
                [selected]="customer()"
                (selectedChange)="customer.set($event)"
              />
              @if (customer() && preview()?.customer_found === false) {
                <p class="mt-2 text-xs text-warning" data-testid="customer-not-found">
                  No encontramos a este cliente en tu tienda; se muestran datos de ejemplo.
                </p>
              }
            </app-card>
          }

          <div class="grid grid-cols-1 gap-3 md:gap-4" [class]="layoutClass()">
            <app-card [responsive]="true" [padding]="false">
              @if (loading()) {
                <div class="flex h-[560px] items-center justify-center text-text-secondary">
                  <app-icon name="loader-2" [size]="22" [spin]="true"></app-icon>
                </div>
              }
              @if (!loading() && hasDesign()) {
                <!-- Stays mounted while the other tabs are shown, so GrapesJS keeps its state. -->
                <div
                  class="h-[720px] w-full"
                  [class.hidden]="view() !== 'design'"
                  (pointerdown)="insertTarget.set('body')"
                >
                  <app-email-designer
                    [mjml]="initialMjml()"
                    (changed)="onDesignChanged($event)"
                    (compiled)="onDesignCompiled($event)"
                  />
                </div>
              }
              <textarea
                #codeArea
                class="h-[640px] w-full resize-none rounded-[10px] bg-surface p-3 font-mono text-xs leading-5 text-text-primary outline-none"
                [class.hidden]="loading() || view() !== 'code'"
                spellcheck="false"
                aria-label="Código HTML del correo"
                [readOnly]="hasDesign()"
                [value]="html()"
                (input)="onCode($any($event.target).value)"
                (focus)="insertTarget.set('body')"
              ></textarea>
              @if (!loading() && view() === 'code' && hasDesign()) {
                <p class="border-t border-border px-3 py-2 text-xs text-text-secondary">
                  Este es el HTML que se envía, generado desde tu diseño. Para
                  cambiarlo, edita el diseño visual.
                </p>
              }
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
                    {{ previewNote() }}
                  </p>
                </div>
              }
            </app-card>

            @if (view() !== 'preview') {
              <div class="flex flex-col gap-3">
                @if (hasDesign()) {
                  <app-vex-email-chat-panel
                    [templateId]="templateId() ?? 'new'"
                    [draft]="vexDraft()"
                    [open]="vexOpen()"
                    (applyDraft)="onVexApply($event)"
                    (discardDraft)="onVexDiscard($event)"
                    (close)="vexOpen.set(false)"
                  />
                }
                <app-card [responsive]="true">
                  <h3 class="mb-1 text-sm font-semibold text-text-primary">Variables</h3>
                  <p class="mb-2 text-xs text-text-secondary">
                    Se insertan en el
                    {{ insertTarget() === 'subject' ? 'asunto' : 'correo' }}
                    y se reemplazan al enviar.
                  </p>
                  <input
                    class="mb-2 h-9 w-full rounded-[10px] border border-border bg-surface px-3 text-xs text-text-primary outline-none focus:border-primary"
                    type="search"
                    placeholder="Buscar variable..."
                    aria-label="Buscar variable"
                    [value]="variableSearch()"
                    (input)="variableSearch.set($any($event.target).value)"
                  />
                  <div class="flex max-h-[420px] flex-col gap-1 overflow-y-auto">
                    @for (group of filteredGroups(); track group.key) {
                      <details class="rounded-lg border border-border" [open]="$first || !!variableSearch()">
                        <summary class="cursor-pointer px-2 py-1.5 text-xs font-semibold text-text-primary">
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
                    } @empty {
                      <p class="text-xs text-text-secondary">Ninguna variable coincide.</p>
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
        }
      </div>
    </div>
  `,
})
export class EmailTemplateEditorPageComponent {
  /** Correo tab of Configuración → Plantillas (QUI-1199). */
  protected readonly listRoute = templatesUrl('email');
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly service = inject(EmailTemplatesService);
  private readonly toast = inject(ToastService);
  private readonly sanitizer = inject(DomSanitizer);
  private readonly dialog = inject(DialogService);

  private readonly codeArea = viewChild<ElementRef<HTMLTextAreaElement>>('codeArea');
  private readonly subjectInput = viewChild<ElementRef<HTMLInputElement>>('subjectInput');
  private readonly designer = viewChild(EmailDesignerComponent);

  protected readonly baseTemplates = EMAIL_BASE_TEMPLATES;
  protected readonly fallbackExample = '{{customer.first_name|amigo}}';
  protected readonly subjectPlaceholder =
    'Ej.: {{customer.first_name}}, tenemos algo para ti';

  protected readonly templateId = signal<number | null>(null);
  protected readonly name = signal('');
  protected readonly subject = signal('');
  /** Compiled email HTML (what is stored in `body_html`). */
  protected readonly html = signal('');
  /** MJML source of the visual design. */
  protected readonly mjml = signal('');
  /** MJML the designer starts with (set once per design). */
  protected readonly initialMjml = signal('');
  protected readonly hasDesign = signal(false);
  protected readonly galleryOpen = signal(false);
  protected readonly vexOpen = signal(false);
  protected readonly view = signal<EditorView>('design');
  protected readonly device = signal<PreviewDevice>('desktop');
  protected readonly viewer = signal<Viewer>('sample');
  protected readonly customer = signal<CustomerSelectOption | null>(null);
  protected readonly insertTarget = signal<InsertTarget>('body');
  protected readonly groups = signal<EmailTemplateVariableGroup[]>([]);
  protected readonly variableSearch = signal('');
  protected readonly loading = signal(true);
  protected readonly saving = signal(false);
  protected readonly testing = signal(false);
  protected readonly dirty = signal(false);
  protected readonly preview = signal<EmailTemplatePreview | null>(null);
  protected readonly previewLoading = signal(false);

  protected readonly viewTabs = computed<
    { id: EditorView; label: string; icon: IconName }[]
  >(() => [
    ...(this.hasDesign()
      ? [{ id: 'design' as const, label: 'Diseño', icon: 'layout-template' as const }]
      : []),
    { id: 'code', label: 'Código HTML', icon: 'code' },
    { id: 'preview', label: 'Vista previa', icon: 'eye' },
  ]);
  protected readonly headerTitle = computed(
    () => this.name().trim() || 'Nueva plantilla de correo',
  );
  protected readonly headerActions = computed<StickyHeaderActionButton[]>(() => [
    {
      id: 'test',
      label: 'Enviarme una prueba',
      variant: 'outline',
      icon: 'send',
      loading: this.testing(),
      disabled: this.loading() || this.saving() || this.testing() || !this.html(),
    },
    {
      id: 'save',
      label: 'Guardar',
      variant: 'primary',
      icon: 'save',
      loading: this.saving(),
      disabled: this.loading() || this.saving(),
    },
  ]);
  protected readonly layoutClass = computed(() =>
    this.view() === 'preview' ? '' : 'lg:grid-cols-[minmax(0,1fr)_300px]',
  );
  protected readonly previewDocument = computed(() =>
    this.sanitizer.bypassSecurityTrustHtml(this.preview()?.body_html ?? ''),
  );
  protected readonly previewNote = computed(() =>
    this.viewer() === 'customer' && this.customer()
      ? 'Vista previa con los datos reales de este cliente; lo que no tenga (orden, reserva, producto) se muestra con ejemplos.'
      : 'Vista previa con datos de ejemplo. Al enviarse, cada destinatario ve sus propios datos; si falta alguno, se muestra el valor por defecto.',
  );
  protected readonly filteredGroups = computed(() => {
    const term = this.variableSearch().trim().toLowerCase();
    const groups = this.groups();
    if (!term) return groups;
    return groups
      .map((group) => ({
        ...group,
        variables: group.variables.filter(
          (v) =>
            v.label.toLowerCase().includes(term) ||
            v.key.toLowerCase().includes(term),
        ),
      }))
      .filter((group) => group.variables.length > 0);
  });
  protected readonly vexDraft = computed<EmailDraft>(() => ({
    subject: this.subject(),
    mjml: this.mjml(),
  }));
  private readonly viewerId = computed(() =>
    this.viewer() === 'customer' ? (this.customer()?.id ?? null) : null,
  );

  private previewRequest = 0;

  constructor() {
    // Vista previa: render in the backend, debounced while typing.
    effect((onCleanup) => {
      if (this.view() !== 'preview') return;
      const payload = {
        subject: this.subject(),
        body_html: this.html(),
        ...(this.viewerId() ? { customer_id: this.viewerId() as number } : {}),
      };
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
    if (view === 'design') setTimeout(() => this.designer()?.refresh());
  }

  protected onName(value: string): void {
    this.name.set(value);
    this.dirty.set(true);
  }

  protected onSubject(value: string): void {
    this.subject.set(value);
    this.dirty.set(true);
  }

  /** Only editable for templates created with HTML. */
  protected onCode(value: string): void {
    if (this.hasDesign()) return;
    this.html.set(value);
    this.dirty.set(true);
  }

  protected onDesignChanged(change: EmailDesignerChange): void {
    this.mjml.set(change.mjml);
    this.html.set(change.html);
    this.dirty.set(true);
  }

  /** The design was loaded by code (initial load, Vex): compile without marking edits. */
  protected onDesignCompiled(change: EmailDesignerChange): void {
    this.mjml.set(change.mjml);
    this.html.set(change.html);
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

    if (this.hasDesign()) {
      if (this.view() !== 'design') this.setView('design');
      this.designer()?.insertText(token);
      return;
    }
    this.insertInCode(token);
  }

  protected openGallery(): void {
    this.galleryOpen.set(true);
  }

  protected async pickBase(base: EmailBaseTemplate): Promise<void> {
    if (this.templateId() && !this.hasDesign() && this.html().trim()) {
      const replace = await this.dialog.confirm({
        title: 'Reemplazar el HTML',
        message:
          'El diseño visual reemplazará el HTML actual de la plantilla cuando guardes.',
        confirmText: 'Usar plantilla base',
        cancelText: 'Cancelar',
        confirmVariant: 'danger',
      });
      if (!replace) return;
    }
    if (!this.subject().trim()) this.subject.set(base.subject);
    this.mjml.set(base.mjml);
    this.initialMjml.set(base.mjml);
    this.html.set('');
    this.hasDesign.set(true);
    this.galleryOpen.set(false);
    this.view.set('design');
    this.dirty.set(true);
  }

  protected onVexApply(event: VexEmailProposal): void {
    this.designer()?.setMjml(event.mjml);
    this.subject.set(event.subject);
    this.dirty.set(true);
  }

  protected onVexDiscard(draft: EmailDraft): void {
    this.designer()?.setMjml(draft.mjml);
    this.subject.set(draft.subject);
    this.dirty.set(true);
  }

  protected onHeaderAction(id: string): void {
    if (id === 'save') void this.save();
    if (id === 'test') void this.sendTest();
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
        const mjml = template.data.design_json?.mjml;
        if (mjml) {
          this.mjml.set(mjml);
          this.initialMjml.set(mjml);
          this.hasDesign.set(true);
          this.view.set('design');
        } else {
          this.view.set('code');
        }
      } else {
        this.galleryOpen.set(true);
      }
    } catch (error) {
      this.toast.error(extractApiErrorMessage(error));
      if (id) void this.router.navigateByUrl(this.listRoute);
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

  private async save(): Promise<boolean> {
    const name = this.name().trim();
    const subject = this.subject().trim();
    if (!name) {
      this.toast.error('Escribe un nombre para la plantilla.');
      return false;
    }
    if (!subject) {
      this.toast.error('Escribe el asunto del correo.');
      return false;
    }
    if (!this.html().trim()) {
      this.toast.error('El diseño aún no está listo. Espera un momento e inténtalo de nuevo.');
      return false;
    }

    this.saving.set(true);
    const payload = {
      name,
      subject,
      body_html: this.html(),
      ...(this.hasDesign() ? { design_json: { mjml: this.mjml() } } : {}),
    };
    try {
      const id = this.templateId();
      const response = await firstValueFrom(
        id ? this.service.update(id, payload) : this.service.create(payload),
      );
      this.dirty.set(false);
      this.toast.success('Plantilla guardada.');
      if (!id && response.data) {
        this.templateId.set(response.data.id);
        void this.router.navigateByUrl(templatesUrl('email', response.data.id), {
          replaceUrl: true,
        });
      }
      return true;
    } catch (error) {
      this.toast.error(extractApiErrorMessage(error));
      return false;
    } finally {
      this.saving.set(false);
    }
  }

  /** Sends the saved template to the current user; saves first when needed. */
  private async sendTest(): Promise<void> {
    if (this.testing()) return;
    if ((this.dirty() || !this.templateId()) && !(await this.save())) return;
    const id = this.templateId();
    if (!id) return;

    this.testing.set(true);
    try {
      const response = await firstValueFrom(
        this.service.testSend(id, this.viewerId() ?? undefined),
      );
      this.toast.success(`Te enviamos la prueba a ${response.data.sent_to}`);
    } catch (error) {
      this.toast.error(extractApiErrorMessage(error));
    } finally {
      this.testing.set(false);
    }
  }

  private async loadPreview(payload: {
    subject: string;
    body_html: string;
    customer_id?: number;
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
}
