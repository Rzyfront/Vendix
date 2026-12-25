import { Component, computed, effect, inject, input, model, output, signal, untracked } from '@angular/core';
import { RouterLink } from '@angular/router';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import {
  ButtonComponent,
  IconComponent,
  InputComponent,
  ModalComponent,
  SpinnerComponent,
  TextareaComponent,
  ToastService,
} from '../../../../../../shared/components';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import {
  WA_TEMPLATE_SCOPE_GROUPS,
  WA_TEMPLATE_TOKENS,
  normalizeWaTemplateBindings,
  waTemplateBodyVariableCount,
} from '../../../../../../shared/constants/whatsapp-templates';
import { WaTemplateRow } from '../../../settings/templates/whatsapp/lib/whatsapp-templates.interface';
import { WhatsappTemplatesService } from '../../../settings/templates/whatsapp/lib/whatsapp-templates.service';
import { WhatsappTemplatePreviewComponent } from '../../../settings/templates/whatsapp/lib/whatsapp-template-preview.component';
import { CrmSegmentsService } from '../shared/crm-segments.service';
import {
  CampaignChannel,
  CampaignContentInput,
  CampaignCoupon,
  CampaignEmailTemplate,
  CampaignEstimate,
  CrmCampaign,
  CrmSegment,
} from '../shared/crm-segments.interface';
import { fromLocalInput } from '../shared/crm.utils';
import { TemplateAssignmentComponent } from '../../../../../../shared/components/template-assignment/template-assignment.component';
import {
  TemplateAssignmentValue,
  TemplateChannel,
} from '../../../../../../shared/components/template-assignment/template-assignment.service';
import {
  CAMPAIGN_CHANNEL_ICONS,
  CAMPAIGN_CHANNEL_LABELS,
  CAMPAIGN_PLACEHOLDERS,
  formatUsd,
} from './segments.utils';
import { templatesUrl } from '../../../../../../shared/constants/templates-module.constant';

type WizardStep = 'content' | 'review';

const CHANNELS: CampaignChannel[] = ['whatsapp', 'sms', 'email'];
const SMS_MAX = 1000;

/** Dotted tokens a campaign knows (customer, promotion, store and extra data) with their labels. */
const CAMPAIGN_TOKENS = WA_TEMPLATE_TOKENS.filter((t) =>
  WA_TEMPLATE_SCOPE_GROUPS.campaign.includes(t.group),
).map((t) => ({ token: `{${t.token}}`, label: t.label }));
const CAMPAIGN_TOKEN_SET = new Set(CAMPAIGN_TOKENS.map((t) => t.token));

/**
 * New campaign over a segment: channel and content, optional schedule, then a
 * review with recipients, exclusions and the USD cost that the owner must
 * confirm. The API recomputes the estimate on send and answers
 * CRM_CAMPAIGN_003 when it changed: the new cost is shown for a new
 * confirmation.
 *
 * Opened without a segment it creates a prepared campaign (QUI-1133): only
 * the content is saved, "ready to launch"; segments, schedule and cost are
 * chosen on each launch from its detail.
 */
@Component({
  selector: 'app-crm-campaign-wizard-modal',
  standalone: true,
  imports: [
    FormsModule,
    RouterLink,
    ButtonComponent,
    IconComponent,
    InputComponent,
    ModalComponent,
    SpinnerComponent,
    TextareaComponent,
    TemplateAssignmentComponent,
    WhatsappTemplatePreviewComponent,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      [title]="prepared() ? 'Nueva campaña prediseñada' : 'Nueva campaña'"
      [subtitle]="
        segment()
          ? 'Segmento: ' + segment()!.name
          : 'Se guarda lista para lanzar; los segmentos se eligen al lanzarla.'
      "
      size="lg"
      [fullScreenOnMobile]="true"
    >
      @if (isOpen()) {
        @if (!prepared()) {
          <ol class="mb-4 flex items-center gap-2 text-xs font-semibold" aria-label="Pasos">
            <li [class]="step() === 'content' ? 'text-primary' : 'text-[var(--color-text-muted)]'">1. Contenido</li>
            <li aria-hidden="true">›</li>
            <li [class]="step() === 'review' ? 'text-primary' : 'text-[var(--color-text-muted)]'">2. Revisión y costo</li>
          </ol>
        }

        @if (step() === 'content') {
          <div class="flex flex-col gap-4">
            <app-input
              label="Nombre de la campaña"
              placeholder="Ej.: Recompra de noviembre"
              [maxlength]="120"
              [ngModel]="name()"
              (ngModelChange)="name.set($event)"
            ></app-input>

            <div class="flex flex-col gap-1">
              <span class="text-sm font-medium text-[var(--color-text-primary)]">Canal</span>
              <div class="grid grid-cols-3 gap-2" role="radiogroup" aria-label="Canal">
                @for (option of channels; track option) {
                  <button
                    type="button"
                    role="radio"
                    class="flex items-center justify-center gap-2 rounded-xl border px-3 py-2 text-sm font-medium"
                    [class]="
                      channel() === option
                        ? 'border-primary bg-primary/10 text-primary'
                        : 'border-[var(--color-border)] bg-surface text-[var(--color-text-secondary)]'
                    "
                    [attr.aria-checked]="channel() === option"
                    (click)="channel.set(option)"
                  >
                    <app-icon [name]="icons[option]" [size]="16"></app-icon>
                    {{ labels[option] }}
                  </button>
                }
              </div>
            </div>

            @switch (channel()) {
              @case ('whatsapp') {
                <div class="flex flex-col gap-3 rounded-2xl border border-[var(--color-border)] p-3">
                  <p class="text-xs text-[var(--color-text-secondary)]">
                    WhatsApp solo permite plantillas de marketing aprobadas por Meta, y solo
                    a clientes que aceptaron recibirlas. Meta cobra cada mensaje de plantilla que se envía.
                  </p>
                  @if (waTemplatesLoading()) {
                    <div class="flex justify-center py-4"><app-spinner></app-spinner></div>
                  } @else if (waTemplatesError()) {
                    <p class="text-sm text-[var(--color-error)]" role="alert">{{ waTemplatesError() }}</p>
                  } @else if (!waTemplates().length) {
                    <div class="rounded-xl bg-[var(--color-warning)]/10 p-3 text-sm text-[var(--color-text-primary)]">
                      <p>Aún no tienes plantillas de marketing aprobadas por Meta que se puedan usar en campañas.</p>
                      @if (!canSyncTemplates()) {
                        <p class="mt-1 text-xs text-[var(--color-text-secondary)]">
                          Si ya las tienes en Meta, pide a quien administra las ventas sociales que pulse «Actualizar estados» en Configuración → Plantillas → WhatsApp.
                        </p>
                      }
                      <a
                        class="mt-1 inline-block font-medium text-primary underline"
                        [routerLink]="whatsappTemplatesRoute"
                        (click)="isOpen.set(false)"
                      >
                        Crear o revisar tus plantillas
                      </a>
                    </div>
                  } @else {
                    <!-- QUI-1132 · Shared template + «Enviar este WhatsApp» switch (contract), saved with the campaign. -->
                    @for (key of [assignmentKey()]; track key) {
                      <app-template-assignment
                        scope="campaign"
                        [channels]="whatsappChannels"
                        label="Plantilla de la campaña"
                        description="Elige una plantilla de marketing aprobada y enciende «Enviar este WhatsApp». Apagado, la campaña no envía nada."
                        (valueChange)="onWhatsappAssignment($event)"
                      />
                    }
                    @if (selectedWaTemplate() && !whatsappEnabled()) {
                      <p class="text-xs text-[var(--color-warning)]" data-testid="campaign-whatsapp-switch-off">
                        Enciende «Enviar este WhatsApp» para poder enviar o programar la campaña.
                      </p>
                    }
                    @if (whatsappEnabled() && coupons().length) {
                      <label class="flex flex-col gap-1 text-sm font-medium text-[var(--color-text-primary)]">
                        Cupón de la campaña
                        <select
                          class="rounded-xl border border-[var(--color-border)] bg-surface px-3 py-2 text-sm font-normal"
                          data-testid="campaign-whatsapp-coupon"
                          [ngModel]="couponId()"
                          (ngModelChange)="couponId.set($event)"
                        >
                          <option [ngValue]="null">Sin cupón</option>
                          @for (coupon of coupons(); track coupon.id) {
                            <option [ngValue]="coupon.id">{{ coupon.code }} · {{ coupon.name }}</option>
                          }
                        </select>
                        <span class="text-xs font-normal text-[var(--color-text-secondary)]">
                          Llena las variables de promoción (código, descuento, vigencia y enlace) con este cupón.
                        </span>
                      </label>
                    }
                    @if (selectedWaTemplate(); as picked) {
                      <app-wa-template-preview [design]="picked.design"></app-wa-template-preview>
                    }
                  }
                  @if (!waTemplatesLoading() && waBlockedTemplates().length) {
                    <p class="text-xs text-[var(--color-text-secondary)]">
                      {{ waBlockedTemplates().length === 1 ? 'Una plantilla aprobada no aparece' : waBlockedTemplates().length + ' plantillas aprobadas no aparecen' }}
                      porque Vendix no puede enviarlas automáticamente (por ejemplo, usan datos que una campaña no tiene).
                    </p>
                  }
                  @if (variables().length) {
                    <p class="text-xs text-[var(--color-text-secondary)]">
                      Cada variable acepta texto fijo o datos como
                      @for (item of campaignTokens; track item.token; let last = $last) {
                        <span [title]="item.label">{{ item.token }}</span>{{ last ? '.' : ', ' }}
                      }
                    </p>
                  }
                  @for (variable of variables(); track $index) {
                    <div class="flex items-end gap-2">
                      <div class="flex-1">
                        <app-input
                          [label]="'Variable ' + ($index + 1) + ' de la plantilla'"
                          placeholder="Ej.: {first_name}"
                          [maxlength]="200"
                          [ngModel]="variable"
                          (ngModelChange)="setVariable($index, $event)"
                        ></app-input>
                      </div>
                    </div>
                  }
                </div>
              }
              @case ('sms') {
                <div class="flex flex-col gap-1">
                  <app-textarea
                    label="Mensaje"
                    [rows]="4"
                    placeholder="Hola {first_name}, en {store_name} tenemos una oferta para ti."
                    [ngModel]="body()"
                    (ngModelChange)="setBody($event)"
                  ></app-textarea>
                  <span class="text-xs text-[var(--color-text-muted)]">{{ body().length }} / {{ smsMax }} caracteres</span>
                </div>
              }
              @case ('email') {
                <!-- QUI-1131: shared template + «Enviar este correo» switch (contract). -->
                @for (key of [assignmentKey()]; track key) {
                  <app-template-assignment
                    scope="campaign"
                    label="Plantilla de correo"
                    description="Enciende «Enviar este correo» para mandar la plantilla diseñada. Apagado, la campaña envía el mensaje de texto."
                    (valueChange)="onTemplateAssignment($event)"
                  />
                }
                <app-input
                  label="Asunto"
                  [helperText]="emailMode() === 'template' ? 'Se propone el asunto de la plantilla; puedes cambiarlo.' : ''"
                  [maxlength]="200"
                  [ngModel]="subject()"
                  (ngModelChange)="subject.set($event)"
                ></app-input>
                @if (emailMode() === 'template') {
                  <div class="flex flex-col gap-3 rounded-2xl border border-[var(--color-border)] p-3" data-testid="campaign-template-options">
                    @if (coupons().length) {
                      <label class="flex flex-col gap-1 text-sm font-medium text-[var(--color-text-primary)]">
                        Cupón de la campaña
                        <select
                          class="rounded-xl border border-[var(--color-border)] bg-surface px-3 py-2 text-sm font-normal"
                          data-testid="campaign-coupon"
                          [ngModel]="couponId()"
                          (ngModelChange)="couponId.set($event)"
                        >
                          <option [ngValue]="null">Sin cupón</option>
                          @for (coupon of coupons(); track coupon.id) {
                            <option [ngValue]="coupon.id">{{ coupon.code }} · {{ coupon.name }}</option>
                          }
                        </select>
                        <span class="text-xs font-normal text-[var(--color-text-secondary)]">
                          Llena las variables de promoción (código, descuento, vigencia y enlace) con este cupón.
                        </span>
                      </label>
                    }
                    <div class="flex flex-wrap items-center gap-2">
                      @if (templateId(); as id) {
                        <a
                          class="inline-flex items-center gap-1 text-sm text-primary underline"
                          [routerLink]="[emailTemplatesRoute, id]"
                          target="_blank"
                        >
                          <app-icon name="external-link" [size]="14"></app-icon>
                          Abrir diseñador
                        </a>
                      }
                      <app-button
                        class="ml-auto"
                        variant="outline"
                        size="sm"
                        [disabled]="!templateId()"
                        [loading]="testing()"
                        (clicked)="sendTest()"
                      >
                        <app-icon name="send" [size]="14" slot="icon"></app-icon>
                        Enviarme una prueba
                      </app-button>
                    </div>
                    <p class="text-xs text-[var(--color-text-muted)]">
                      Cada destinatario recibe el correo con sus propios datos y un enlace para darse de baja.
                    </p>
                  </div>
                } @else {
                  <app-textarea
                    label="Mensaje"
                    [rows]="6"
                    placeholder="Hola {first_name}, ..."
                    [ngModel]="body()"
                    (ngModelChange)="setBody($event)"
                  ></app-textarea>
                }
              }
            }

            @if (channel() === 'sms' || (channel() === 'email' && emailMode() === 'text')) {
              <div class="flex flex-wrap items-center gap-2 text-xs text-[var(--color-text-secondary)]">
                <span>Marcadores:</span>
                @for (placeholder of placeholders; track placeholder) {
                  <button
                    type="button"
                    class="rounded-full border border-[var(--color-border)] bg-surface px-2 py-0.5"
                    (click)="insertPlaceholder(placeholder)"
                  >
                    {{ placeholder }}
                  </button>
                }
              </div>
            } @else if (channel() === 'whatsapp') {
              <p class="text-xs text-[var(--color-text-secondary)]">
                Las variables aceptan los marcadores {{ placeholders.join(', ') }}.
              </p>
            }

            @if (!prepared()) {
              <app-input
                label="Programar envío (opcional)"
                type="datetime-local"
                helperText="Déjalo vacío para enviar apenas confirmes el costo."
                [ngModel]="scheduledAt()"
                (ngModelChange)="scheduledAt.set($event)"
              ></app-input>
              @if (scheduleError()) {
                <p class="text-sm text-[var(--color-error)]">{{ scheduleError() }}</p>
              }
            }
          </div>
        } @else {
          <div class="flex flex-col gap-4">
            @if (estimate(); as est) {
              @if (templateSummary(); as template) {
                <p class="flex items-center gap-2 rounded-xl border border-[var(--color-border)] p-3 text-sm text-[var(--color-text-secondary)]">
                  <app-icon name="layout-template" [size]="16"></app-icon>
                  <span>Plantilla: <strong class="text-[var(--color-text-primary)]">{{ template }}</strong></span>
                </p>
              }
              <div class="grid gap-3 sm:grid-cols-2">
                <div class="rounded-2xl border border-[var(--color-border)] p-3">
                  <p class="text-xs text-[var(--color-text-secondary)]">Destinatarios</p>
                  <p class="text-2xl font-semibold text-[var(--color-text-primary)]">{{ est.recipients }}</p>
                  <p class="text-xs text-[var(--color-text-muted)]">de {{ est.segment_total }} en el segmento</p>
                </div>
                <div class="rounded-2xl border border-[var(--color-border)] p-3">
                  <p class="text-xs text-[var(--color-text-secondary)]">Costo estimado</p>
                  <p class="text-2xl font-semibold text-[var(--color-text-primary)]">{{ usd(est.estimated_cost) }}</p>
                  <p class="text-xs text-[var(--color-text-muted)]">
                    @if (est.channel === 'sms' && est.spend_remaining !== null) {
                      Saldo del tope de SMS: {{ usd(est.spend_remaining) }}
                    } @else if (est.channel === 'sms') {
                      Sin tope de SMS definido
                    } @else {
                      Valor en dólares (USD)
                    }
                  </p>
                </div>
              </div>

              <ul class="flex flex-col gap-1 text-sm text-[var(--color-text-secondary)]" role="list">
                <li>Se dieron de baja: <strong>{{ est.excluded_opted_out ?? 0 }}</strong></li>
                @if (est.excluded_unknown) {
                  <li>Sin permiso registrado: <strong>{{ est.excluded_unknown }}</strong></li>
                }
                <li>Excluidos sin {{ est.channel === 'email' ? 'correo' : 'teléfono' }}: <strong>{{ est.excluded_no_address }}</strong></li>
                <li>Excluidos por duplicado: <strong>{{ est.excluded_duplicate }}</strong></li>
              </ul>

              @if (est.recipients === 0) {
                <p class="rounded-xl bg-[var(--color-error)]/10 p-3 text-sm text-[var(--color-error)]" role="alert">
                  Ningún cliente del segmento puede recibir esta campaña.
                </p>
              }
              @if (est.exceeds_max_recipients) {
                <p class="rounded-xl bg-[var(--color-error)]/10 p-3 text-sm text-[var(--color-error)]" role="alert">
                  La campaña supera el máximo de {{ est.max_recipients }} destinatarios por envío. Acota el segmento.
                </p>
              }
              @if (est.exceeds_spend_limit) {
                <p class="rounded-xl bg-[var(--color-error)]/10 p-3 text-sm text-[var(--color-error)]" role="alert">
                  El costo supera lo que queda del tope mensual de SMS. Sube el tope en Configuración → Conectores → Mensajes (SMS) o reduce el segmento.
                </p>
              }
              @if (est.channel === 'whatsapp') {
                <p class="rounded-xl bg-[var(--color-surface-muted)] p-3 text-sm text-[var(--color-text-secondary)]">
                  Meta cobra por cada mensaje de plantilla enviado. Revisa el costo estimado antes de confirmar el envío.
                </p>
              }
              @if (est.channel === 'whatsapp' && est.template_verified === null) {
                <p class="rounded-xl bg-[var(--color-warning)]/10 p-3 text-sm text-[var(--color-text-primary)]">
                  No pudimos verificar la plantilla en tu cuenta; Meta la validará al enviar.
                </p>
              }
              @if (costChanged()) {
                <p class="rounded-xl bg-[var(--color-warning)]/10 p-3 text-sm text-[var(--color-text-primary)]" role="alert">
                  El costo cambió desde tu última revisión. Revisa la nueva estimación y vuelve a confirmarla.
                </p>
              }

              <label class="flex items-start gap-2 text-sm text-[var(--color-text-primary)]">
                <input
                  type="checkbox"
                  class="mt-1 h-4 w-4 accent-[var(--color-primary)]"
                  [disabled]="!canSend()"
                  [ngModel]="confirmed()"
                  (ngModelChange)="confirmed.set($event)"
                />
                <span>Confirmo el costo estimado de <strong>{{ usd(est.estimated_cost) }}</strong> para {{ est.recipients }} destinatarios.</span>
              </label>
            }
          </div>
        }

        @if (error()) {
          <p class="mt-3 text-sm text-[var(--color-error)]" role="alert">{{ error() }}</p>
        }
      }

      <div slot="footer" class="flex flex-wrap justify-end gap-3">
        @if (prepared()) {
          <app-button variant="outline" size="md" (clicked)="isOpen.set(false)">Cancelar</app-button>
          <app-button
            variant="primary"
            size="md"
            [disabled]="!contentValid()"
            [loading]="busy()"
            (clicked)="savePrepared()"
          >
            Guardar lista para lanzar
          </app-button>
        } @else if (step() === 'content') {
          <app-button variant="outline" size="md" (clicked)="isOpen.set(false)">Cancelar</app-button>
          <app-button
            variant="primary"
            size="md"
            [disabled]="!contentValid()"
            [loading]="busy()"
            (clicked)="goToReview()"
          >
            Estimar costo
          </app-button>
        } @else {
          @if (draftId()) {
            <app-button variant="outline" size="md" [disabled]="busy()" (clicked)="discard()">Descartar campaña</app-button>
          } @else {
            <app-button variant="outline" size="md" [disabled]="busy()" (clicked)="step.set('content')">Volver</app-button>
          }
          @if (!draftId()) {
            <app-button variant="outline" size="md" [disabled]="busy() || !canSend()" (clicked)="saveDraft()">
              Guardar borrador
            </app-button>
          }
          <app-button
            variant="primary"
            size="md"
            [disabled]="!confirmed() || !canSend()"
            [loading]="busy()"
            (clicked)="confirmAndSend()"
          >
            {{ scheduledAt() ? 'Programar envío' : 'Enviar ahora' }}
          </app-button>
        }
      </div>
    </app-modal>
  `,
})
export class CampaignWizardModalComponent {
  /** Configuración → Plantillas (QUI-1199). */
  protected readonly whatsappTemplatesRoute = templatesUrl('whatsapp');
  protected readonly emailTemplatesRoute = templatesUrl('email');
  private readonly api = inject(CrmSegmentsService);
  private readonly templatesApi = inject(WhatsappTemplatesService);
  private readonly auth = inject(AuthFacade);
  /** Only managers can pull the templates from Meta (`store:social_sales:manage`). */
  protected readonly canSyncTemplates = computed(
    () => this.auth.isOwner() || this.auth.hasPermission('store:social_sales:manage'),
  );
  private readonly toast = inject(ToastService);

  readonly isOpen = model(false);
  /** Without a segment the wizard creates a prepared campaign (QUI-1133). */
  readonly segment = input<CrmSegment | null>(null);
  /** Emits the campaign once created (as draft, scheduled or sending). */
  readonly created = output<CrmCampaign>();

  protected readonly channels = CHANNELS;
  protected readonly labels = CAMPAIGN_CHANNEL_LABELS;
  protected readonly icons = CAMPAIGN_CHANNEL_ICONS;
  protected readonly placeholders = CAMPAIGN_PLACEHOLDERS;
  protected readonly campaignTokens = CAMPAIGN_TOKENS;
  protected readonly smsMax = SMS_MAX;
  protected readonly usd = formatUsd;

  protected readonly prepared = computed(() => !this.segment());
  protected readonly step = signal<WizardStep>('content');
  protected readonly name = signal('');
  protected readonly channel = signal<CampaignChannel>('whatsapp');
  protected readonly templateName = signal('');
  protected readonly templateLanguage = signal('es');
  protected readonly variables = signal<string[]>([]);
  /** WhatsApp (QUI-1132): approved marketing templates; the only ones a campaign can use. */
  protected readonly waTemplates = signal<WaTemplateRow[]>([]);
  /** Approved marketing templates campaigns cannot send yet (header variable, coupon...). */
  protected readonly waBlockedTemplates = signal<WaTemplateRow[]>([]);
  protected readonly waTemplatesLoading = signal(false);
  protected readonly waTemplatesError = signal<string | null>(null);
  protected readonly selectedWaTemplateId = signal<number | null>(null);
  protected readonly selectedWaTemplate = computed(
    () => this.waTemplates().find((t) => t.id === this.selectedWaTemplateId()) ?? null,
  );
  /**
   * QUI-1132 · «Enviar este WhatsApp» of the shared `<app-template-assignment>`:
   * off by default; the campaign is only saved and sent with it on.
   */
  protected readonly whatsappChannels: TemplateChannel[] = ['whatsapp'];
  protected readonly whatsappEnabled = signal(false);
  private waTemplatesLoaded = false;
  protected readonly body = signal('');
  protected readonly subject = signal('');
  protected readonly scheduledAt = signal('');
  /**
   * Email (QUI-1131): template chosen in the shared `<app-template-assignment>`
   * and its «Enviar este correo» switch. Only with the switch on does the
   * template replace the plain-text message.
   */
  protected readonly templates = signal<CampaignEmailTemplate[]>([]);
  protected readonly templatesLoading = signal(false);
  protected readonly templateId = signal<number | null>(null);
  protected readonly templateEnabled = signal(false);
  protected readonly emailMode = computed<'text' | 'template'>(() =>
    this.templateEnabled() && this.templateId() ? 'template' : 'text',
  );
  /** Recreates the shared component on each opening (fresh, switch off). */
  protected readonly assignmentKey = signal(0);
  protected readonly coupons = signal<CampaignCoupon[]>([]);
  protected readonly couponId = signal<number | null>(null);
  private couponsRequested = false;
  protected readonly testing = signal(false);
  protected readonly templateSummary = computed(() => {
    if (this.channel() !== 'email' || this.emailMode() !== 'template') return null;
    const id = this.templateId();
    return this.templates().find((template) => template.id === id)?.name ?? null;
  });

  protected readonly estimate = signal<CampaignEstimate | null>(null);
  protected readonly confirmed = signal(false);
  protected readonly costChanged = signal(false);
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);
  /** Campaign already created in this session: content is locked. */
  protected readonly draftId = signal<number | null>(null);

  protected readonly scheduleError = computed(() => {
    const value = this.scheduledAt();
    if (!value) return null;
    const iso = fromLocalInput(value);
    return !iso || new Date(iso).getTime() <= Date.now()
      ? 'La fecha de programación debe ser futura.'
      : null;
  });

  protected readonly contentValid = computed(() => {
    if (!this.name().trim() || this.scheduleError()) return false;
    switch (this.channel()) {
      case 'whatsapp':
        return (
          !!this.selectedWaTemplate() &&
          this.whatsappEnabled() &&
          /^[a-z0-9_]+$/.test(this.templateName().trim()) &&
          !!this.templateLanguage().trim()
        );
      case 'sms':
        return !!this.body().trim();
      case 'email':
        return this.emailMode() === 'template'
          ? !!this.templateId() && !!this.subject().trim()
          : !!this.subject().trim() && !!this.body().trim();
    }
  });

  /** The send button needs at least one recipient and no blocking limit. */
  protected readonly canSend = computed(() => {
    const est = this.estimate();
    return !!est && est.recipients > 0 && !est.exceeds_max_recipients && !est.exceeds_spend_limit;
  });

  constructor() {
    effect(() => {
      if (!this.isOpen()) return;
      this.segment();
      untracked(() => this.reset());
    });
    // Approved WhatsApp templates are fetched once per open, when the channel is shown.
    effect(() => {
      if (!this.isOpen() || this.channel() !== 'whatsapp') return;
      untracked(() => void this.loadWaTemplates());
    });
    // A previous error does not apply to another channel.
    effect(() => {
      this.channel();
      untracked(() => this.error.set(null));
    });
  }

  /** Value of the shared template component (deferred: saved with the campaign). */
  protected onTemplateAssignment(values: TemplateAssignmentValue[]): void {
    const email = values.find((value) => value.channel === 'email');
    const id = email?.template_id ?? null;
    const changed = id !== this.templateId();
    this.templateId.set(id);
    this.templateEnabled.set(!!email?.enabled && !!id);
    this.error.set(null);
    void this.loadTemplates().then(() => {
      // Picking a template prefills the subject, which stays editable.
      const template = this.templates().find((item) => item.id === id);
      if (changed && template) this.subject.set(template.subject.slice(0, 200));
    });
    if (this.templateEnabled()) void this.loadCoupons();
  }

  private async loadCoupons(): Promise<void> {
    if (this.couponsRequested) return;
    this.couponsRequested = true;
    try {
      this.coupons.set(await firstValueFrom(this.api.activeCoupons()));
    } catch {
      // Without coupon permission the selector simply does not show.
      this.coupons.set([]);
    }
  }

  private async loadTemplates(): Promise<void> {
    if (this.templates().length || this.templatesLoading()) return;
    this.templatesLoading.set(true);
    try {
      this.templates.set(await firstValueFrom(this.api.emailTemplates()));
    } catch (error) {
      this.error.set(parseApiError(error).userMessage);
    } finally {
      this.templatesLoading.set(false);
    }
  }

  private async loadWaTemplates(): Promise<void> {
    if (this.waTemplatesLoaded || this.waTemplatesLoading()) return;
    this.waTemplatesLoaded = true;
    this.waTemplatesLoading.set(true);
    this.waTemplatesError.set(null);
    try {
      const query = { status: 'APPROVED', category: 'MARKETING' } as const;
      let rows = await firstValueFrom(this.templatesApi.list(query));
      // Empty cache: a manager pulls the templates already approved in Meta once.
      if (!rows.length && this.canSyncTemplates()) {
        const synced = await firstValueFrom(this.templatesApi.sync()).catch(() => null);
        if (synced && synced.created + synced.updated > 0) {
          rows = await firstValueFrom(this.templatesApi.list(query));
        }
      }
      const blockerOf = (row: WaTemplateRow) => row.send_blocker ?? row.campaign_blocker ?? null;
      // QUI-1199: a template switched off in Plantillas sends nothing, so it is not offered.
      const offered = rows.filter((row) => row.is_active !== false);
      this.waTemplates.set(offered.filter((row) => !blockerOf(row)));
      this.waBlockedTemplates.set(offered.filter((row) => !!blockerOf(row)));
    } catch (error) {
      this.waTemplatesLoaded = false;
      this.waTemplatesError.set(parseApiError(error).userMessage);
    } finally {
      this.waTemplatesLoading.set(false);
    }
  }

  /**
   * Picks a WhatsApp template: sets its name and language and prefills one
   * variable per body variable with the binding token ({customer.first_name}...)
   * when a campaign has that data, or with the example as fixed text. The
   * owner can still edit each value.
   */
  protected selectWaTemplate(value: string | number | null): void {
    const row = this.waTemplates().find((t) => t.id === Number(value)) ?? null;
    this.selectedWaTemplateId.set(row?.id ?? null);
    this.templateName.set(row?.name ?? '');
    this.templateLanguage.set(row?.language ?? 'es');
    // One field per `{{n}}` of the body: synced templates may come without examples.
    const count = row ? waTemplateBodyVariableCount(row.design.body.text) : 0;
    const bound = normalizeWaTemplateBindings(row?.variable_bindings).body;
    this.variables.set(
      Array.from({ length: count }, (_, i) =>
        // Data a campaign does not have (an order, a booking) starts as the example text.
        bound[i] && CAMPAIGN_TOKEN_SET.has(`{${bound[i]}}`)
          ? `{${bound[i]}}`
          : (row?.design.body.examples[i] ?? ''),
      ),
    );
  }

  /** WhatsApp value of the shared template component (deferred: saved with the campaign). */
  protected onWhatsappAssignment(values: TemplateAssignmentValue[]): void {
    const whatsapp = values.find((value) => value.channel === 'whatsapp');
    const id = whatsapp?.template_id ?? null;
    if (id !== this.selectedWaTemplateId()) this.selectWaTemplate(id);
    this.whatsappEnabled.set(!!whatsapp?.enabled && !!id);
    this.error.set(null);
    // QUI-1132: the coupon fills the `promotion.*` variables of WhatsApp too.
    if (this.whatsappEnabled()) void this.loadCoupons();
  }

  protected async sendTest(): Promise<void> {
    const id = this.templateId();
    if (!id || this.testing()) return;
    this.testing.set(true);
    try {
      const result = await firstValueFrom(this.api.sendCampaignTestEmail(id));
      this.toast.success(`Te enviamos una prueba a ${result.sent_to}`);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.testing.set(false);
    }
  }

  protected setVariable(index: number, value: string): void {
    this.variables.update((list) => list.map((item, i) => (i === index ? value : item)));
  }

  protected setBody(value: string): void {
    this.body.set((value ?? '').slice(0, this.bodyLimit()));
  }

  private bodyLimit(): number {
    return this.channel() === 'sms' ? SMS_MAX : 5000;
  }

  protected insertPlaceholder(placeholder: string): void {
    this.body.update((text) => (text + placeholder).slice(0, this.bodyLimit()));
  }

  async goToReview(): Promise<void> {
    if (!this.contentValid() || this.busy()) return;
    this.busy.set(true);
    this.error.set(null);
    try {
      const estimate = await firstValueFrom(this.api.estimateCampaign(this.content()));
      this.estimate.set(estimate);
      this.confirmed.set(false);
      this.costChanged.set(false);
      this.step.set('review');
    } catch (error) {
      this.error.set(parseApiError(error).userMessage);
    } finally {
      this.busy.set(false);
    }
  }

  /** Saves the content ready to launch later, without recipients. */
  async savePrepared(): Promise<void> {
    if (!this.prepared() || !this.contentValid() || this.busy()) return;
    this.busy.set(true);
    this.error.set(null);
    try {
      const created = await firstValueFrom(
        this.api.createCampaign({ ...this.content(), name: this.name().trim(), prepared: true }),
      );
      this.toast.success('Campaña guardada lista para lanzar');
      this.created.emit(created);
      this.isOpen.set(false);
    } catch (error) {
      this.error.set(parseApiError(error).userMessage);
    } finally {
      this.busy.set(false);
    }
  }

  async saveDraft(): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set(null);
    try {
      const campaign = await this.createDraft();
      if (!campaign) return;
      this.toast.success('Campaña guardada como borrador');
      this.created.emit(campaign);
      this.isOpen.set(false);
    } catch (error) {
      this.error.set(parseApiError(error).userMessage);
    } finally {
      this.busy.set(false);
    }
  }

  async confirmAndSend(): Promise<void> {
    const confirmedCost = this.estimate()?.estimated_cost;
    if (!this.confirmed() || confirmedCost === undefined || this.busy()) return;
    this.busy.set(true);
    this.error.set(null);
    try {
      const campaign = await this.createDraft();
      if (!campaign) return;
      // Creating re-estimated: if the cost moved, ask again before sending.
      if (this.draftCostChanged(confirmedCost)) return;
      const sent = await firstValueFrom(this.api.sendCampaign(campaign.id, confirmedCost));
      this.toast.success(sent.status === 'scheduled' ? 'Campaña programada' : 'Envío iniciado');
      this.created.emit(sent);
      this.isOpen.set(false);
    } catch (error) {
      const parsed = parseApiError(error);
      const fresh = (parsed.details as { estimated_cost?: unknown } | null)?.estimated_cost;
      if (parsed.errorCode === 'CRM_CAMPAIGN_003' && typeof fresh === 'number') {
        this.estimate.update((est) => (est ? { ...est, estimated_cost: fresh } : est));
        this.confirmed.set(false);
        this.costChanged.set(true);
      } else {
        this.error.set(parsed.userMessage);
      }
    } finally {
      this.busy.set(false);
    }
  }

  async discard(): Promise<void> {
    const id = this.draftId();
    if (!id || this.busy()) return;
    this.busy.set(true);
    try {
      await firstValueFrom(this.api.cancelCampaign(id));
      this.toast.success('Campaña descartada');
      this.draftId.set(null);
      this.isOpen.set(false);
    } catch (error) {
      this.error.set(parseApiError(error).userMessage);
    } finally {
      this.busy.set(false);
    }
  }

  private lastCreated: CrmCampaign | null = null;
  private lastCreatedEstimate: CampaignEstimate | null = null;

  /** Creates the campaign once; later attempts reuse it. */
  private async createDraft(): Promise<CrmCampaign | null> {
    if (this.lastCreated) return this.lastCreated;
    const segment = this.segment();
    if (!segment) return null;
    const scheduled = fromLocalInput(this.scheduledAt());
    const created = await firstValueFrom(
      this.api.createCampaign({
        ...this.content(),
        name: this.name().trim(),
        ...(scheduled ? { scheduled_at: scheduled } : {}),
      }),
    );
    this.lastCreated = created;
    this.lastCreatedEstimate = created.estimate;
    this.draftId.set(created.id);
    return created;
  }

  /** True (and asks for a new confirmation) when the created campaign re-estimated a different cost. */
  private draftCostChanged(confirmedCost: number): boolean {
    const fresh = this.lastCreatedEstimate;
    this.lastCreatedEstimate = null;
    if (!fresh || Math.abs(fresh.estimated_cost - confirmedCost) <= 0.00005) return false;
    this.estimate.set(fresh);
    this.confirmed.set(false);
    this.costChanged.set(true);
    return true;
  }

  private content(): CampaignContentInput {
    const segmentId = this.segment()?.id;
    const audience = segmentId ? { segment_id: segmentId } : {};
    const channel = this.channel();
    if (channel === 'whatsapp') {
      const variables = this.variables().map((v) => v.trim()).filter(Boolean);
      return {
        ...audience,
        channel,
        template: {
          name: this.templateName().trim(),
          language: this.templateLanguage().trim(),
          ...(variables.length ? { variables } : {}),
        },
        whatsapp_template_enabled: this.whatsappEnabled(),
        ...(this.whatsappEnabled() && this.couponId() ? { coupon_id: this.couponId() as number } : {}),
      };
    }
    if (channel === 'email' && this.templateId()) {
      const enabled = this.emailMode() === 'template';
      return {
        ...audience,
        channel,
        email_template_id: this.templateId() as number,
        email_template_enabled: enabled,
        subject: this.subject().trim(),
        ...(enabled ? {} : { body: this.body().trim() }),
        ...(enabled && this.couponId() ? { coupon_id: this.couponId() as number } : {}),
      };
    }
    return {
      ...audience,
      channel,
      body: this.body().trim(),
      ...(channel === 'email' ? { subject: this.subject().trim() } : {}),
    };
  }

  private reset(): void {
    this.step.set('content');
    this.name.set('');
    this.channel.set('whatsapp');
    this.templateName.set('');
    this.templateLanguage.set('es');
    this.variables.set([]);
    this.selectedWaTemplateId.set(null);
    this.whatsappEnabled.set(false);
    this.waBlockedTemplates.set([]);
    this.waTemplatesLoaded = false;
    this.body.set('');
    this.subject.set('');
    this.scheduledAt.set('');
    this.templateId.set(null);
    this.templateEnabled.set(false);
    this.couponId.set(null);
    this.assignmentKey.update((key) => key + 1);
    this.estimate.set(null);
    this.confirmed.set(false);
    this.costChanged.set(false);
    this.error.set(null);
    this.draftId.set(null);
    this.lastCreated = null;
    this.lastCreatedEstimate = null;
  }
}
