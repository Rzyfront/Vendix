import {
  Component,
  Injector,
  computed,
  effect,
  inject,
  input,
  model,
  output,
  signal,
  untracked,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import {
  ButtonComponent,
  IconComponent,
  InputComponent,
  ModalComponent,
  SelectorComponent,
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
  templateLanguageLabel,
  templateOption,
} from '../crm-inbox-templates.utils';
import { formatColombiaDateTime } from '../../shared/crm.utils';

/**
 * QUI-1337 · Template to send on WhatsApp: a searchable list of the approved
 * ones, a field per variable with the customer's data already filled, and the
 * message as the customer gets it. The language is the template's own.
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
    SelectorComponent,
    SpinnerComponent,
    WhatsappTemplatePreviewComponent,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      title="Enviar plantilla"
      subtitle="Elige una plantilla aprobada y revisa cómo le llega al cliente."
      size="md"
      [fullScreenOnMobile]="true"
    >
      <!-- min-h: the open list of the selector fits without scrolling the modal. -->
      <div class="flex min-h-80 flex-col gap-4">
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
            <app-selector
              label="Plantilla"
              placeholder="Busca y elige una plantilla"
              searchPlaceholder="Escribe parte del nombre o del mensaje"
              [searchable]="true"
              [remoteSearch]="true"
              [options]="options()"
              [value]="selectedId()"
              [disabled]="sending()"
              (searchChange)="query.set($event)"
              (valueChange)="select($event)"
            ></app-selector>

            @if (selected(); as template) {
              <p class="text-xs text-text-secondary" data-testid="template-language">
                Idioma: {{ language() }}
              </p>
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
            }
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
    </app-modal>
  `,
})
export class TemplatePickerModalComponent {
  private readonly inbox = inject(CrmInboxService);
  private readonly injector = inject(Injector);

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
  /** Only the answer of the last opening counts. */
  private loadId = 0;

  protected readonly options = computed(() =>
    filterTemplates(this.catalog()?.templates ?? [], this.query()).map(templateOption),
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

  protected select(value: string | number | null): void {
    this.selectedId.set(value === null ? null : Number(value));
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
