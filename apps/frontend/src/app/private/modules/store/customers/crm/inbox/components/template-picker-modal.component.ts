import { DOCUMENT } from '@angular/common';
import {
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  model,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import {
  ButtonComponent,
  IconComponent,
  InputComponent,
  ModalComponent,
  InputsearchComponent,
  SpinnerComponent,
} from '../../../../../../../shared/components';
import { canOpenModuleTab } from '../../../../../../../shared/components/module-tabs-shell/module-tab.model';
import { moduleTabAccess } from '../../../../../../../shared/components/module-tabs-shell/module-tab-permission.guard';
import {
  TEMPLATES_LEGACY_PANEL_PATHS,
  TEMPLATES_READ_PERMISSIONS,
  templatesUrl,
} from '../../../../../../../shared/constants/templates-module.constant';
import { parseApiError } from '../../../../../../../core/utils/parse-api-error';
import { WhatsappTemplatePreviewComponent } from '../../../../settings/templates/whatsapp/lib/whatsapp-template-preview.component';
import { CrmInboxService } from '../crm-inbox.service';
import { CrmInboxTemplates, CrmTemplateInput } from '../crm-inbox.interface';
import {
  TemplateValues,
  designWithValues,
  filterTemplates,
  templateInput,
  templateCard,
  templateLanguageLabel,
} from '../crm-inbox-templates.utils';
import { formatColombiaDateTime } from '../../shared/crm.utils';

/**
 * QUI-1337 · Template to send on WhatsApp: a searchable list of the approved
 * ones with their miniature, a field per variable with the customer's data
 * already filled, and the message as the customer gets it. The language is the
 * template's own. On a phone the list and the chosen one take turns.
 */
@Component({
  selector: 'app-crm-template-picker-modal',
  standalone: true,
  imports: [
    FormsModule,
    RouterLink,
    ButtonComponent,
    IconComponent,
    InputComponent,
    ModalComponent,
    InputsearchComponent,
    SpinnerComponent,
    WhatsappTemplatePreviewComponent,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      title="Enviar plantilla"
      subtitle="Elige una y revisa cómo le llega al cliente."
      size="lg"
      [fullScreenOnMobile]="true"
    >
      <div class="flex min-h-80 flex-col gap-4" data-testid="template-picker">
        @if (loading()) {
          <div class="flex justify-center py-8" data-testid="templates-loading">
            <app-spinner></app-spinner>
          </div>
        } @else if (error(); as message) {
          <div class="flex flex-col items-start gap-3" data-testid="templates-error">
            <p class="text-sm text-error" role="alert">{{ message }}</p>
            <app-button variant="outline" size="sm" (clicked)="load()">Reintentar</app-button>
          </div>
        } @else if (catalog(); as data) {
          @if (data.templates.length) {
            <div class="grid grid-cols-1 gap-4 md:h-[60vh] md:min-h-96 md:grid-cols-2 md:gap-6">
              <section
                class="min-h-0 min-w-0 flex-col gap-3 md:flex"
                [class.flex]="listOnPhone()"
                [class.hidden]="!listOnPhone()"
                aria-label="Plantillas"
                data-testid="template-list"
              >
                <app-inputsearch
                  class="block shrink-0"
                  placeholder="Escribe parte del nombre o del mensaje"
                  ariaLabel="Buscar plantilla"
                  [disabled]="sending()"
                  (searchChange)="query.set($event)"
                ></app-inputsearch>
                <!-- Always there: a live region born with its text is not announced. -->
                <p
                  [class]="cards().length ? 'sr-only' : 'py-6 text-center text-sm text-text-secondary'"
                  role="status"
                  data-testid="templates-no-match"
                >{{ cards().length ? '' : 'Ninguna plantilla coincide con la búsqueda.' }}</p>
                <ul class="flex min-h-0 flex-col gap-2 p-1 md:flex-1 md:overflow-y-auto">
                  @for (card of cards(); track card.id) {
                    <li>
                      <button
                        type="button"
                        class="flex w-full items-start gap-3 rounded-xl border p-2 text-left transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-primary disabled:opacity-60"
                        [class]="
                          card.id === selectedId()
                            ? 'border-primary bg-primary/10'
                            : 'border-border bg-surface hover:border-primary'
                        "
                        [attr.aria-pressed]="card.id === selectedId()"
                        [disabled]="sending()"
                        data-testid="template-option"
                        (click)="choose(card.id, $event.detail === 0)"
                      >
                        <app-wa-template-preview
                          class="h-36 w-32 shrink-0 rounded-lg"
                          [design]="card.design"
                          [thumbnail]="true"
                        ></app-wa-template-preview>
                        <span class="flex min-w-0 flex-1 flex-col gap-1">
                          <span class="text-sm font-semibold text-text-primary [overflow-wrap:anywhere]">{{ card.name }}</span>
                          <span class="text-xs text-text-secondary">{{ card.detail }}</span>
                          <span class="line-clamp-4 text-sm text-text-primary [overflow-wrap:anywhere]">{{ card.excerpt }}</span>
                        </span>
                      </button>
                    </li>
                  }
                </ul>
              </section>

              <section
                #details
                tabindex="-1"
                class="min-h-0 min-w-0 flex-col gap-4 focus:outline-none md:flex md:overflow-y-auto md:p-1"
                [class.flex]="!listOnPhone()"
                [class.hidden]="listOnPhone()"
                aria-label="Plantilla elegida"
                data-testid="template-details"
              >
                @if (selected(); as template) {
                  <div class="md:hidden" data-testid="template-back">
                    <app-button variant="outline" size="sm" [disabled]="sending()" (clicked)="backToList()">
                      <app-icon slot="icon" name="arrow-left" [size]="14"></app-icon>
                      Elegir otra
                    </app-button>
                  </div>
                  <div class="flex flex-col gap-1">
                    <p class="text-base font-semibold text-text-primary [overflow-wrap:anywhere]" data-testid="template-name">
                      {{ template.name }}
                    </p>
                    <p class="text-xs text-text-secondary" data-testid="template-language">
                      Idioma: {{ language() }}
                    </p>
                  </div>
                  @if (template.fields.length) {
                    <div class="flex flex-col gap-3" data-testid="template-fields">
                      @for (field of template.fields; track field.key) {
                        <app-input
                          [label]="field.label"
                          [placeholder]="field.example ? 'Ej.: ' + field.example : ''"
                          [maxlength]="1024"
                          [required]="true"
                          [disabled]="sending()"
                          [ngModel]="values()[field.key]"
                          (ngModelChange)="setValue(field.key, $event)"
                        ></app-input>
                      }
                      @if (!complete()) {
                        <p class="text-xs text-text-secondary" data-testid="template-incomplete">
                          Completa todos los datos para poder enviarla.
                        </p>
                      }
                    </div>
                  }
                  @if (waitsUntil(); as until) {
                    <div
                      class="flex items-start gap-2 rounded-xl border border-warning/25 bg-warning/10 p-3 text-sm text-text-primary"
                      role="status"
                      data-testid="template-advertising-wait"
                    >
                      <app-icon name="calendar-clock" [size]="16" class="mt-0.5 shrink-0"></app-icon>
                      <p>
                        Es publicidad y ahora no se puede enviar. Si la envías, saldrá el
                        <strong>{{ until }}</strong>, la siguiente hora permitida.
                      </p>
                    </div>
                  }
                  @if (preview(); as design) {
                    <div class="flex flex-col gap-2">
                      <span class="text-xs font-semibold text-text-primary">Así le llega al cliente</span>
                      <app-wa-template-preview [design]="design"></app-wa-template-preview>
                    </div>
                  }
                } @else {
                  <p class="m-auto max-w-xs py-8 text-center text-sm text-text-secondary" data-testid="template-none-chosen">
                    Elige una plantilla para ver cómo le llega al cliente.
                  </p>
                }
              </section>
            </div>
          } @else {
            <div
              class="flex flex-col gap-2 rounded-xl border border-warning/25 bg-warning/10 p-3 text-sm text-text-primary"
              data-testid="templates-empty"
            >
              @if (!data.connected) {
                <p>WhatsApp no está conectado en esta tienda, así que no se pueden enviar plantillas.</p>
              } @else {
                <p>Todavía no hay plantillas aprobadas y activas para enviar.</p>
                @if (canOpenTemplates()) {
                  <p class="text-xs text-text-secondary">
                    Crea una y envíala a revisión. Si ya la aprobaron en Meta, pulsa «Actualizar estados».
                  </p>
                  <a
                    class="w-fit font-medium text-primary underline"
                    [routerLink]="templatesRoute"
                    (click)="isOpen.set(false)"
                  >
                    Ir a Plantillas
                  </a>
                } @else {
                  <p class="text-xs text-text-secondary">
                    Pide a quien administra la tienda que las cree en Configuración → Plantillas → WhatsApp.
                  </p>
                }
              }
            </div>
          }
          @if (data.hidden_count) {
            <p class="text-xs text-text-secondary" data-testid="templates-hidden">
              {{
                data.hidden_count === 1
                  ? 'Una plantilla aprobada no aparece'
                  : data.hidden_count + ' plantillas aprobadas no aparecen'
              }}
              porque Vendix no puede hacer ese envío (por ejemplo, falta la imagen del encabezado).
            </p>
          }
        }
      </div>

      <div slot="footer" class="flex justify-end gap-3">
        <app-button variant="outline" size="md" (clicked)="isOpen.set(false)">Cancelar</app-button>
        <!-- On a phone the list hides the chosen one: only what is in view can be sent. -->
        <div class="md:block" [class.hidden]="listOnPhone()" data-testid="template-send">
          <app-button
            variant="primary"
            size="md"
            [disabled]="!complete()"
            [loading]="sending()"
            (clicked)="submit()"
          >
            <app-icon slot="icon" name="send" [size]="16"></app-icon>
            Enviar plantilla
          </app-button>
        </div>
      </div>
    </app-modal>
  `,
})
export class TemplatePickerModalComponent {
  private readonly inbox = inject(CrmInboxService);
  private readonly injector = inject(Injector);
  private readonly document = inject(DOCUMENT);
  private readonly modal = viewChild<ModalComponent, ElementRef<HTMLElement>>(ModalComponent, {
    read: ElementRef,
  });
  private readonly details = viewChild<ElementRef<HTMLElement>>('details');

  readonly isOpen = model(false);
  readonly conversationId = input.required<number>();
  readonly sending = input(false);
  readonly picked = output<CrmTemplateInput>();

  protected readonly templatesRoute = templatesUrl('whatsapp');
  protected readonly loading = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly catalog = signal<CrmInboxTemplates | null>(null);
  protected readonly query = signal('');
  protected readonly selectedId = signal<number | null>(null);
  protected readonly values = signal<TemplateValues>({});
  /** Below `md` only one of the two fits: the list, or the chosen template. */
  protected readonly listOnPhone = signal(true);
  /** Only the answer of the last opening counts. */
  private loadId = 0;

  protected readonly cards = computed(() =>
    filterTemplates(this.catalog()?.templates ?? [], this.query()).map(templateCard),
  );
  protected readonly selected = computed(
    () => this.catalog()?.templates.find((template) => template.id === this.selectedId()) ?? null,
  );
  protected readonly language = computed(() =>
    templateLanguageLabel(this.selected()?.language ?? ''),
  );
  protected readonly preview = computed(() => {
    const template = this.selected();
    return template ? designWithValues(template, this.values()) : null;
  });
  /** Advertising outside the legal hours says when it goes out before sending it (QUI-1495). */
  protected readonly waitsUntil = computed(() =>
    this.selected()?.category === 'MARKETING'
      ? formatColombiaDateTime(this.catalog()?.advertising_waits_until)
      : '',
  );
  protected readonly complete = computed(() => {
    const template = this.selected();
    const values = this.values();
    return !!template && template.fields.every((field) => !!values[field.key]?.trim());
  });

  constructor() {
    // The composer also lives inside the modal of the customer profile, whose
    // `transform` would shrink this one to its box: it opens from the page.
    let moved: HTMLElement | undefined;
    effect(() => {
      const modal = this.modal()?.nativeElement;
      if (this.isOpen() && modal) moved = this.document.body.appendChild(modal);
    });
    inject(DestroyRef).onDestroy(() => moved?.remove());

    // Each opening starts clean, with the data of the current conversation.
    effect(() => {
      void this.conversationId();
      if (this.isOpen()) untracked(() => void this.load());
    });
  }

  /** The tab guard sends a role without access elsewhere in silence: no link then. */
  protected canOpenTemplates(): boolean {
    return canOpenModuleTab(
      {
        id: 'whatsapp',
        label: 'WhatsApp',
        permissionAnyOf: TEMPLATES_READ_PERMISSIONS.whatsapp,
        panelUiPath: TEMPLATES_LEGACY_PANEL_PATHS.whatsapp,
      },
      moduleTabAccess(this.injector),
    );
  }

  protected async load(): Promise<void> {
    const loadId = ++this.loadId;
    this.catalog.set(null);
    this.error.set(null);
    this.query.set('');
    this.select(null);
    this.listOnPhone.set(true);
    this.loading.set(true);
    try {
      const catalog = await firstValueFrom(this.inbox.templates(this.conversationId()));
      if (loadId === this.loadId) this.catalog.set(catalog);
    } catch (error) {
      if (loadId === this.loadId) this.error.set(parseApiError(error).userMessage);
    } finally {
      if (loadId === this.loadId) this.loading.set(false);
    }
  }

  /**
   * Touching the chosen one again keeps what was typed. With the keyboard the
   * focus goes to its data, instead of through the rest of the list.
   */
  protected choose(id: number, withKeyboard: boolean): void {
    if (this.sending()) return;
    if (id !== this.selectedId()) this.select(id);
    this.listOnPhone.set(false);
    afterNextRender(
      () => {
        const details = this.details()?.nativeElement;
        if (!details) return;
        details.scrollTop = 0;
        // On a phone the touched card is hidden now: the focus follows the content.
        const cardHidden = !this.chosenCard()?.getClientRects().length;
        if (cardHidden || withKeyboard) details.focus({ preventScroll: true });
        if (cardHidden) details.scrollIntoView({ block: 'start' });
      },
      { injector: this.injector },
    );
  }

  protected backToList(): void {
    this.listOnPhone.set(true);
    afterNextRender(() => this.chosenCard()?.focus(), { injector: this.injector });
  }

  private chosenCard(): HTMLElement | null | undefined {
    return this.modal()?.nativeElement.querySelector<HTMLElement>(
      '[data-testid="template-option"][aria-pressed="true"]',
    );
  }

  private select(id: number | null): void {
    this.selectedId.set(id);
    this.values.set(
      Object.fromEntries((this.selected()?.fields ?? []).map((field) => [field.key, field.value])),
    );
  }

  protected setValue(key: string, value: string): void {
    this.values.update((values) => ({ ...values, [key]: value ?? '' }));
  }

  protected submit(): void {
    const template = this.selected();
    if (!template || !this.complete() || this.sending()) return;
    this.picked.emit(templateInput(template, this.values()));
  }
}
