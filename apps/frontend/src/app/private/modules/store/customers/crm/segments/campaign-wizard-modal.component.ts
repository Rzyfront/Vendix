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
import { AccessGateService } from '../../../../../../core/services/access-gate.service';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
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
  CampaignPrizeCost,
  CrmCampaign,
  CrmCampaignDetail,
  CrmSegment,
  ScheduledSendsEstimate,
} from '../shared/crm-segments.interface';
import { formatColombiaDateTime, formatDateTime, fromLocalInput, toLocalInput } from '../shared/crm.utils';
import { CampaignEstimateComponent } from './campaign-estimate.component';
import { CampaignLoyaltyFieldComponent } from './campaign-loyalty-field.component';
import {
  CARD_MESSAGE_MAX,
  LoyaltyDraft,
  LoyaltySendContext,
  NEW_LOYALTY_DRAFT,
  draftFromBenefit,
  loyaltyContent,
  loyaltyProblem,
} from './campaign-loyalty.utils';
import { CampaignSegmentsFieldComponent } from './campaign-segments-field.component';
import { TemplateAssignmentComponent } from '../../../../../../shared/components/template-assignment/template-assignment.component';
import {
  TemplateAssignmentValue,
  TemplateChannel,
} from '../../../../../../shared/components/template-assignment/template-assignment.service';
import {
  CAMPAIGN_CHANNEL_ICONS,
  CAMPAIGN_CHANNEL_LABELS,
  CAMPAIGN_PLACEHOLDERS,
  campaignChannels,
  confirmedPrizes,
  estimateBlocker,
  formatUsd,
  prizeCostText,
  scheduleProblem,
  sentText,
  SCHEDULED_TEMPLATE_NOTE,
} from './segments.utils';
import { templatesUrl } from '../../../../../../shared/constants/templates-module.constant';

/**
 * `scheduled`: an edited prepared campaign has sends waiting their date;
 * `saved`: a prepared campaign was saved, send it now or schedule it.
 */
type WizardStep = 'content' | 'review' | 'scheduled' | 'saved';

const SMS_MAX = 1000;
const BODY_LIMIT: Record<CampaignChannel, number> = {
  whatsapp: 5000,
  sms: SMS_MAX,
  email: 5000,
  loyalty_card: CARD_MESSAGE_MAX,
};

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
 * the content is saved, "ready to launch", with its suggested segments;
 * schedule and cost are chosen on each launch. With `campaign` it edits a
 * draft or a prepared one (QUI-1482).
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
    CampaignEstimateComponent,
    CampaignLoyaltyFieldComponent,
    CampaignSegmentsFieldComponent,
    TemplateAssignmentComponent,
    WhatsappTemplatePreviewComponent,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      [title]="title()"
      [subtitle]="subtitle()"
      size="lg"
      [fullScreenOnMobile]="true"
    >
      @if (isOpen()) {
        @if (!prepared() && (step() === 'content' || step() === 'review')) {
          <ol class="mb-4 flex items-center gap-2 text-xs font-semibold" aria-label="Pasos">
            <li [class]="step() === 'content' ? 'text-primary' : 'text-[var(--color-text-muted)]'">1. Contenido</li>
            <li aria-hidden="true">›</li>
            <li [class]="step() === 'review' ? 'text-primary' : 'text-[var(--color-text-muted)]'">2. Revisión y costo</li>
          </ol>
        }

        @if (loadingCampaign()) {
          <div class="flex justify-center py-10"><app-spinner></app-spinner></div>
        } @else if (step() === 'content') {
          <div class="flex flex-col gap-4">
            <app-input
              label="Nombre de la campaña"
              placeholder="Ej.: Recompra de noviembre"
              [maxlength]="120"
              [ngModel]="name()"
              (ngModelChange)="name.set($event)"
            ></app-input>

            <app-crm-campaign-segments-field
              [segments]="allSegments()"
              [known]="knownSegments()"
              [label]="prepared() ? 'Segmentos sugeridos (opcional)' : 'Segmentos'"
              [help]="
                prepared()
                  ? 'Quedan marcados al enviarla y se pueden cambiar en cada envío.'
                  : 'Un cliente que esté en varios recibe un solo mensaje.'
              "
              [selected]="segmentIds()"
              (selectedChange)="segmentIds.set($event)"
            ></app-crm-campaign-segments-field>

            <div class="flex flex-col gap-1">
              <span class="text-sm font-medium text-[var(--color-text-primary)]">Canal</span>
              <div class="grid gap-2" [class]="channels().length > 3 ? 'grid-cols-2' : 'grid-cols-3'" role="radiogroup" aria-label="Canal">
                @for (option of channels(); track option) {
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
              @case ('loyalty_card') {
                <app-crm-campaign-loyalty-field
                  [(draft)]="loyalty"
                  [context]="loyaltyContext()"
                  [segments]="allSegments()"
                  [(segmentIds)]="segmentIds"
                  (segmentCreated)="onSegmentCreated($event)"
                ></app-crm-campaign-loyalty-field>
              }
              @case ('whatsapp') {
                <div class="flex flex-col gap-3 rounded-2xl border border-[var(--color-border)] p-3">
                  <p class="text-xs text-[var(--color-text-secondary)]">
                    WhatsApp solo permite plantillas de marketing aprobadas por Meta. No le
                    llega a quien se dio de baja; a quien no tiene permiso registrado, sí. Meta cobra cada mensaje de plantilla que se envía.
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
                    @if (missingTemplate(); as missing) {
                      <p class="rounded-xl bg-[var(--color-warning)]/10 p-3 text-sm text-[var(--color-text-primary)]" role="alert">
                        La plantilla «{{ missing }}» ya no se puede enviar: no está aprobada o está desactivada. Elige otra.
                      </p>
                    }
                    <!-- QUI-1132 · Shared template + «Enviar este WhatsApp» switch (contract), saved with the campaign. -->
                    @for (key of [assignmentKey()]; track key) {
                      <app-template-assignment
                        scope="campaign"
                        [channels]="whatsappChannels"
                        label="Plantilla de la campaña"
                        description="Elige una plantilla de marketing aprobada y enciende «Enviar este WhatsApp». Apagado, la campaña no envía nada."
                        [initial]="whatsappChoice()"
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
                    [initial]="emailChoice()"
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
                [helperText]="scheduleHelp()"
                [ngModel]="scheduledAt()"
                (ngModelChange)="scheduledAt.set($event)"
              ></app-input>
              @if (scheduleError()) {
                <p class="text-sm text-[var(--color-error)]">{{ scheduleError() }}</p>
              }
            }
          </div>
        } @else if (step() === 'review') {
          <div class="flex flex-col gap-4">
            @if (estimate(); as est) {
              @if (templateSummary(); as template) {
                <p class="flex items-center gap-2 rounded-xl border border-[var(--color-border)] p-3 text-sm text-[var(--color-text-secondary)]">
                  <app-icon name="layout-template" [size]="16"></app-icon>
                  <span>Plantilla: <strong class="text-[var(--color-text-primary)]">{{ template }}</strong></span>
                </p>
              }
              <app-crm-campaign-estimate
                [estimate]="est"
                [benefitKind]="channel() === 'loyalty_card' ? loyalty().kind : null"
                [templateName]="templateName()"
                [emailTemplateName]="templateSummary()"
                [scheduled]="!!scheduledAt() || moved()"
                [sendAt]="sendAt()"
                (movedChange)="moved.set($event)"
                [costChanged]="costChanged()"
                [confirmed]="confirmed()"
                (confirmedChange)="confirmed.set($event)"
              ></app-crm-campaign-estimate>
            }
          </div>
        } @else if (step() === 'scheduled') {
          <div class="flex flex-col gap-4" data-testid="campaign-scheduled-question">
            <p class="text-sm text-[var(--color-text-primary)]">
              Esta campaña tiene {{ scheduledCount() }}
              {{ scheduledCount() === 1 ? 'envío programado' : 'envíos programados' }}. ¿También
              {{ scheduledCount() === 1 ? 'lo actualizas' : 'los actualizas' }} con los cambios?
            </p>
            <fieldset class="flex flex-col gap-2">
              <legend class="sr-only">Qué se actualiza</legend>
              @for (option of scheduledOptions(); track option.update) {
                <label class="flex min-h-11 cursor-pointer items-start gap-3 rounded-xl border border-[var(--color-border)] p-3 text-sm">
                  <input
                    type="radio"
                    name="campaign-update-scheduled"
                    class="mt-0.5 h-4 w-4 accent-[var(--color-primary)]"
                    [checked]="updateScheduled() === option.update"
                    (change)="chooseScheduled(option.update)"
                  />
                  <span class="flex flex-col">
                    <span class="font-medium text-[var(--color-text-primary)]">{{ option.label }}</span>
                    <span class="text-xs text-[var(--color-text-secondary)]">{{ option.hint }}</span>
                  </span>
                </label>
              }
            </fieldset>
            @if (updateScheduled() && scheduledEstimate(); as sends) {
              <ul class="flex flex-col divide-y divide-[var(--color-border)] rounded-xl border border-[var(--color-border)] px-3" role="list">
                @for (send of sends.sends; track send.id) {
                  <li class="flex flex-wrap items-center justify-between gap-x-3 py-2 text-sm">
                    <span class="min-w-0 break-words text-[var(--color-text-primary)]">
                      {{ dateTime(send.scheduled_at) }} · {{ segmentNames(send.segments) }}
                    </span>
                    <span class="text-xs text-[var(--color-text-secondary)]">
                      {{ send.recipients }} destinatarios ·
                      @if (send.prize_cost) {
                        premios: {{ prizeText(send.prize_cost) }}
                      } @else {
                        {{ usd(send.estimated_cost) }} (antes {{ usd(send.confirmed_cost) }})
                      }
                    </span>
                  </li>
                }
              </ul>
              @if (costChanged()) {
                <p class="rounded-xl bg-[var(--color-warning)]/10 p-3 text-sm text-[var(--color-text-primary)]" role="alert">
                  El costo cambió. Revisa los nuevos valores y vuelve a confirmar.
                </p>
              }
              <label class="flex min-h-11 items-center gap-3 text-sm text-[var(--color-text-primary)]">
                <input
                  type="checkbox"
                  class="h-5 w-5 shrink-0 accent-[var(--color-primary)]"
                  [ngModel]="confirmed()"
                  (ngModelChange)="confirmed.set($event)"
                />
                <span>
                  Confirmo <strong>{{ sends.recipients }}</strong> destinatarios y un costo estimado
                  @if (sends.prize_cost) {
                    de los premios, en total: <strong>{{ prizeText(sends.prize_cost) }}</strong>.
                    @if (loyalty().kind === 'early_reward') {
                      La tarjeta de cada persona vuelve a 0 sellos; no se puede deshacer.
                    }
                  } @else {
                    de <strong>{{ usd(sends.estimated_cost) }}</strong> en total.
                  }
                  @if (sends.recipients_unknown_consent) {
                    Sin permiso registrado: <strong>{{ sends.recipients_unknown_consent }}</strong>, también la reciben.
                  }
                </span>
              </label>
            }
          </div>
        } @else {
          <div class="flex flex-col items-center gap-2 py-6 text-center" role="status" data-testid="campaign-saved">
            <app-icon name="check-circle" [size]="32" class="text-primary"></app-icon>
            <p class="text-base font-semibold text-[var(--color-text-primary)]">«{{ savedCampaign()?.name }}» quedó guardada</p>
            <p class="text-sm text-[var(--color-text-secondary)]">
              Puedes enviarla ya, programarla o dejarla lista para después. Antes de salir verás los destinatarios y el costo.
            </p>
          </div>
        }

        @if (error()) {
          <p class="mt-3 text-sm text-[var(--color-error)]" role="alert">{{ error() }}</p>
        }
      }

      <div slot="footer" class="flex flex-wrap justify-end gap-3">
        @switch (step()) {
          @case ('saved') {
            <app-button variant="outline" size="md" (clicked)="isOpen.set(false)">Listo</app-button>
            <app-button variant="outline" size="md" (clicked)="sendSaved(true)">
              <app-icon name="calendar-clock" [size]="16" slot="icon"></app-icon>
              Programar
            </app-button>
            <app-button variant="primary" size="md" (clicked)="sendSaved(false)">
              <app-icon name="send" [size]="16" slot="icon"></app-icon>
              Enviar ahora
            </app-button>
          }
          @case ('scheduled') {
            <app-button variant="outline" size="md" [disabled]="busy()" (clicked)="step.set('content')">Volver</app-button>
            <app-button
              variant="primary"
              size="md"
              [disabled]="updateScheduled() && (!scheduledEstimate() || !confirmed())"
              [loading]="busy()"
              (clicked)="saveWithScheduled()"
            >
              Guardar cambios
            </app-button>
          }
          @case ('content') {
            <app-button variant="outline" size="md" (clicked)="isOpen.set(false)">Cancelar</app-button>
            @if (prepared()) {
              <app-button
                variant="primary"
                size="md"
                [disabled]="!contentValid()"
                [loading]="busy()"
                (clicked)="savePrepared()"
              >
                {{ campaign() ? 'Guardar cambios' : 'Guardar campaña' }}
              </app-button>
            } @else {
              <app-button variant="outline" size="md" [disabled]="busy() || !contentValid()" (clicked)="savePrepared()">
                Guardar como prediseñada
              </app-button>
              <app-button
                variant="primary"
                size="md"
                [disabled]="!contentValid()"
                [loading]="busy()"
                (clicked)="goToReview()"
              >
                Estimar costo
              </app-button>
            }
          }
          @default {
            @if (draftId() && !campaign()) {
              <app-button variant="outline" size="md" [disabled]="busy()" (clicked)="discard()">Descartar campaña</app-button>
            } @else {
              <app-button variant="outline" size="md" [disabled]="busy()" (clicked)="step.set('content')">Volver</app-button>
            }
            @if (!draftId()) {
              <app-button variant="outline" size="md" [disabled]="busy()" (clicked)="saveDraft()">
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
              {{ scheduledAt() || moved() ? 'Programar envío' : 'Enviar ahora' }}
            </app-button>
          }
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
  private readonly gate = inject(AccessGateService);
  private readonly money = inject(CurrencyFormatService);

  readonly isOpen = model(false);
  /** Without a segment the wizard creates a prepared campaign (QUI-1133). */
  readonly segment = input<CrmSegment | null>(null);
  /** Draft or prepared campaign to edit (QUI-1482). */
  readonly campaign = input<CrmCampaign | null>(null);
  /** Segments of the store, to choose from. */
  readonly segments = input<CrmSegment[]>([]);
  /** Emits the campaign once created (as draft, scheduled or sending) or edited. */
  readonly created = output<CrmCampaign>();
  /** Send the prepared campaign just saved, now or on a date (QUI-1482). */
  readonly sendRequested = output<{ campaign: CrmCampaign; schedule: boolean }>();

  /** A segment was created from here: the page lists it. */
  readonly segmentCreated = output<void>();

  /** The card shows only with the function on, or in a campaign that already uses it. */
  protected readonly channels = computed(() =>
    campaignChannels(this.gate.loyaltyAvailable() || this.channel() === 'loyalty_card'),
  );
  /** What the loyalty card campaign gives and says (QUI-1492). */
  protected readonly loyalty = signal<LoyaltyDraft>(NEW_LOYALTY_DRAFT);
  protected readonly loyaltyContext = computed<LoyaltySendContext>(() => ({
    sendAt: this.sendAt(),
    prepared: this.prepared(),
    coupons: this.coupons(),
  }));
  private readonly createdSegments = signal<CrmSegment[]>([]);
  protected readonly allSegments = computed(() => {
    const listed = new Set(this.segments().map((segment) => segment.id));
    return [...this.segments(), ...this.createdSegments().filter((segment) => !listed.has(segment.id))];
  });
  protected readonly scheduleHelp = computed(() =>
    this.channel() === 'loyalty_card'
      ? 'Déjalo vacío para entregar el beneficio apenas confirmes. El aviso suena en el horario de la sede.'
      : 'Déjalo vacío para enviar apenas confirmes. Fuera del horario legal de publicidad sale en la siguiente hora permitida.',
  );
  protected readonly labels = CAMPAIGN_CHANNEL_LABELS;
  protected readonly icons = CAMPAIGN_CHANNEL_ICONS;
  protected readonly placeholders = CAMPAIGN_PLACEHOLDERS;
  protected readonly campaignTokens = CAMPAIGN_TOKENS;
  protected readonly smsMax = SMS_MAX;
  protected readonly usd = formatUsd;
  protected readonly prizeText = (prize: CampaignPrizeCost) =>
    prizeCostText(prize, (amount) => this.money.format(amount));

  protected readonly dateTime = formatDateTime;
  protected readonly prepared = computed(() => {
    const campaign = this.campaign();
    return campaign ? campaign.is_prepared : !this.segment();
  });
  protected readonly title = computed(() => {
    if (this.campaign()) return this.prepared() ? 'Editar campaña prediseñada' : 'Editar borrador';
    return this.prepared() ? 'Nueva campaña prediseñada' : 'Nueva campaña';
  });
  protected readonly subtitle = computed(() => {
    if (this.campaign()) {
      return this.prepared() ? 'Lo que ya se envió no cambia.' : 'Cambia el mensaje y los segmentos antes de enviarlo.';
    }
    const segment = this.segment();
    return segment ? 'Segmento: ' + segment.name : 'Queda guardada para enviarla cuando quieras.';
  });
  protected readonly segmentIds = signal<number[]>([]);
  protected readonly knownSegments = computed(() => {
    const segment = this.segment();
    return this.editing()?.segments ?? (segment ? [{ id: segment.id, name: segment.name }] : []);
  });
  /** Fresh detail of the campaign being edited. */
  private readonly editing = signal<CrmCampaignDetail | null>(null);
  protected readonly loadingCampaign = signal(false);
  protected readonly savedCampaign = signal<CrmCampaign | null>(null);
  /** WhatsApp template of the edited campaign that can no longer be sent. */
  protected readonly missingTemplate = signal<string | null>(null);

  /** An edited prepared campaign with sends still waiting their date. */
  protected readonly scheduledCount = computed(() => {
    const campaign = this.editing();
    return campaign?.is_prepared
      ? campaign.launches.filter((run) => run.status === 'scheduled').length
      : 0;
  });
  protected readonly scheduledOptions = computed(() => {
    const email = this.editing()?.launches.some((run) => run.status === 'scheduled' && run.channel === 'email');
    const kept = 'Lo programado conserva el mensaje que confirmaste.';
    return [
      { update: false, label: 'Solo la campaña', hint: email ? `${kept} ${SCHEDULED_TEMPLATE_NOTE}` : kept },
      { update: true, label: 'También lo programado', hint: 'Sale con los cambios; confirmas otra vez destinatarios y costo.' },
    ];
  });
  protected readonly updateScheduled = signal(false);
  protected readonly scheduledEstimate = signal<ScheduledSendsEstimate | null>(null);

  /** What the shared template component shows at first: the current choice. */
  protected readonly whatsappChoice = computed<TemplateAssignmentValue[]>(() => [
    { channel: 'whatsapp', template_id: this.selectedWaTemplateId(), enabled: this.whatsappEnabled() },
  ]);
  protected readonly emailChoice = computed<TemplateAssignmentValue[]>(() => [
    { channel: 'email', template_id: this.templateId(), enabled: this.templateEnabled() },
  ]);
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
  private waTemplatesRequest: Promise<void> = Promise.resolve();
  protected readonly body = signal('');
  protected readonly subject = signal('');
  protected readonly scheduledAt = signal('');
  protected readonly sendAt = computed(() => fromLocalInput(this.scheduledAt()));
  /** Outside the legal hours: it is scheduled for the next allowed time (QUI-1495). */
  protected readonly moved = signal(false);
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
    return value ? scheduleProblem(value) : null;
  });

  protected readonly contentValid = computed(() => {
    if (!this.name().trim() || this.scheduleError()) return false;
    if (!this.prepared() && !this.segmentIds().length) return false;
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
      case 'loyalty_card':
        return !loyaltyProblem(this.loyalty(), this.loyaltyContext());
    }
  });

  /** The send button needs at least one recipient and no blocking limit. */
  protected readonly canSend = computed(() => {
    const est = this.estimate();
    return !!est && !estimateBlocker(est);
  });

  constructor() {
    effect(() => {
      if (!this.isOpen()) return;
      this.segment();
      const campaign = this.campaign();
      untracked(() => {
        this.reset();
        if (campaign) void this.loadCampaign(campaign.id);
      });
    });
    // Approved WhatsApp templates are fetched once per open, when the channel is shown.
    effect(() => {
      if (!this.isOpen() || this.channel() !== 'whatsapp') return;
      untracked(() => void this.loadWaTemplates());
    });
    // A previous error does not apply to another channel.
    effect(() => {
      const channel = this.channel();
      untracked(() => {
        this.error.set(null);
        if (channel === 'loyalty_card') void this.loadCoupons();
      });
    });
  }

  /** Fills the form with the campaign to edit, read again: the list may be old. */
  private async loadCampaign(id: number): Promise<void> {
    this.loadingCampaign.set(true);
    try {
      const campaign = await firstValueFrom(this.api.campaign(id));
      if (this.campaign()?.id !== id) return;
      this.editing.set(campaign);
      this.name.set(campaign.name);
      this.segmentIds.set(campaign.segments.map((segment) => segment.id));
      const upcoming = toLocalInput(campaign.scheduled_at);
      this.scheduledAt.set(upcoming && !scheduleProblem(upcoming) ? upcoming : '');
      this.channel.set(campaign.channel);
      if (campaign.channel === 'loyalty_card') this.loyalty.set(draftFromBenefit(campaign));
      this.subject.set(campaign.subject ?? '');
      this.couponId.set(campaign.coupon_id ?? null);
      if (campaign.coupon_id) void this.loadCoupons();
      const templated = campaign.channel === 'email' && !!campaign.email_template_id;
      if (templated) {
        this.templateId.set(campaign.email_template_id ?? null);
        this.templateEnabled.set(!!campaign.email_template_enabled);
        void this.loadTemplates();
      }
      // With the template on, `body` only keeps its name.
      this.body.set(templated && campaign.email_template_enabled ? '' : (campaign.body ?? ''));
      if (campaign.channel === 'whatsapp') {
        await this.loadWaTemplates();
        this.restoreWaTemplate(campaign);
      }
    } catch (error) {
      this.error.set(parseApiError(error).userMessage);
    } finally {
      this.loadingCampaign.set(false);
    }
  }

  private restoreWaTemplate(campaign: CrmCampaign): void {
    const row = this.waTemplates().find(
      (item) => item.name === campaign.template_name && item.language === campaign.template_language,
    );
    if (!row) {
      if (!this.waTemplatesError()) this.missingTemplate.set(campaign.template_name);
      return;
    }
    this.selectWaTemplate(row.id);
    const saved = campaign.template_variables ?? [];
    this.variables.update((list) => list.map((value, index) => saved[index] ?? value));
    this.whatsappEnabled.set(true);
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

  /** One request per opening, shared by who asks while it runs. */
  private loadWaTemplates(): Promise<void> {
    if (!this.waTemplatesLoaded) {
      this.waTemplatesLoaded = true;
      this.waTemplatesRequest = this.fetchWaTemplates();
    }
    return this.waTemplatesRequest;
  }

  private async fetchWaTemplates(): Promise<void> {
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
    if (id) this.missingTemplate.set(null);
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

  protected onSegmentCreated(segment: CrmSegment): void {
    this.createdSegments.update((list) => [...list, segment]);
    this.segmentCreated.emit();
  }

  protected setVariable(index: number, value: string): void {
    this.variables.update((list) => list.map((item, i) => (i === index ? value : item)));
  }

  protected setBody(value: string): void {
    this.body.set((value ?? '').slice(0, this.bodyLimit()));
  }

  private bodyLimit(): number {
    return BODY_LIMIT[this.channel()];
  }

  protected insertPlaceholder(placeholder: string): void {
    this.body.update((text) => (text + placeholder).slice(0, this.bodyLimit()));
  }

  async goToReview(): Promise<void> {
    if (!this.contentValid() || this.busy()) return;
    this.busy.set(true);
    this.error.set(null);
    try {
      const date = this.channel() === 'loyalty_card' ? this.sendAt() : null;
      const estimate = await firstValueFrom(
        this.api.estimateCampaign({ ...this.content(), ...(date && { scheduled_at: date }) }),
      );
      this.estimate.set(estimate);
      // Reviewed again: the draft is saved with what is on screen now.
      this.lastCreated = null;
      this.confirmed.set(false);
      this.costChanged.set(false);
      this.step.set('review');
    } catch (error) {
      this.error.set(parseApiError(error).userMessage);
    } finally {
      this.busy.set(false);
    }
  }

  /**
   * Saves the content ready to launch later. A draft becomes a prepared
   * campaign; one already prepared asks first about its scheduled sends.
   */
  async savePrepared(): Promise<void> {
    if (!this.contentValid() || this.busy()) return;
    if (this.scheduledCount() > 0) {
      this.updateScheduled.set(false);
      this.scheduledEstimate.set(null);
      this.confirmed.set(false);
      this.error.set(null);
      this.step.set('scheduled');
      return;
    }
    await this.persistPrepared();
  }

  protected async chooseScheduled(update: boolean): Promise<void> {
    this.updateScheduled.set(update);
    this.confirmed.set(false);
    this.costChanged.set(false);
    this.error.set(null);
    if (update) await this.loadScheduledEstimate();
  }

  private async loadScheduledEstimate(): Promise<void> {
    const id = this.campaign()?.id;
    if (!id || this.busy()) return;
    this.busy.set(true);
    this.scheduledEstimate.set(null);
    try {
      this.scheduledEstimate.set(await firstValueFrom(this.api.estimateScheduledSends(id, this.content())));
    } catch (error) {
      this.error.set(parseApiError(error).userMessage);
    } finally {
      this.busy.set(false);
    }
  }

  async saveWithScheduled(): Promise<void> {
    const sends = this.scheduledEstimate();
    if (!this.updateScheduled()) return this.persistPrepared();
    if (!sends || !this.confirmed()) return;
    await this.persistPrepared(sends);
  }

  /** `sends`: also updates the scheduled sends, at that confirmed cost. */
  private async persistPrepared(sends?: ScheduledSendsEstimate): Promise<void> {
    if (this.busy()) return;
    const prizes = sends && confirmedPrizes(sends);
    this.busy.set(true);
    this.error.set(null);
    let costMoved = false;
    try {
      const body = { ...this.content(), name: this.name().trim(), prepared: true };
      const id = this.campaign()?.id ?? this.draftId();
      const saved = await firstValueFrom(
        id
          ? this.api.updateCampaign(id, {
              ...body,
              ...(sends && {
                update_scheduled: true,
                confirm_scheduled_cost: sends.estimated_cost,
                ...(prizes && { confirm_scheduled_prizes: prizes }),
              }),
            })
          : this.api.createCampaign(body),
      );
      this.toast.success(id ? 'Cambios guardados' : 'Campaña guardada');
      this.savedCampaign.set(saved);
      this.created.emit(saved);
      this.step.set('saved');
    } catch (error) {
      const parsed = parseApiError(error);
      costMoved = parsed.errorCode === 'CRM_CAMPAIGN_003';
      if (!costMoved) this.error.set(parsed.userMessage);
    } finally {
      this.busy.set(false);
    }
    if (costMoved) {
      this.confirmed.set(false);
      await this.loadScheduledEstimate();
      this.costChanged.set(true);
    }
  }

  protected sendSaved(schedule: boolean): void {
    const campaign = this.savedCampaign();
    if (!campaign) return;
    this.isOpen.set(false);
    this.sendRequested.emit({ campaign, schedule });
  }

  protected segmentNames(segments: Array<{ name: string }>): string {
    return segments.map((segment) => segment.name).join(', ') || 'Segmentos eliminados';
  }

  async saveDraft(): Promise<void> {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set(null);
    try {
      const campaign = await this.createDraft();
      if (!campaign) return;
      // Outside the legal hours the date moves: say which one was saved (QUI-1495).
      this.toast.success(
        this.moved() && campaign.scheduled_at
          ? `Campaña guardada como borrador para el ${formatColombiaDateTime(campaign.scheduled_at)}, la siguiente hora permitida`
          : 'Campaña guardada como borrador',
      );
      this.created.emit(campaign);
      this.isOpen.set(false);
    } catch (error) {
      this.error.set(parseApiError(error).userMessage);
    } finally {
      this.busy.set(false);
    }
  }

  async confirmAndSend(): Promise<void> {
    const est = this.estimate();
    if (!this.confirmed() || !est || this.busy()) return;
    const confirmedCost = est.estimated_cost;
    const prizes = confirmedPrizes(est);
    this.busy.set(true);
    this.error.set(null);
    try {
      const campaign = await this.createDraft();
      if (!campaign) return;
      // Creating re-estimated: if the cost moved, ask again before sending.
      if (this.draftCostChanged(confirmedCost)) return;
      const sent = await firstValueFrom(
        prizes
          ? this.api.sendCampaign(campaign.id, confirmedCost, prizes)
          : this.api.sendCampaign(campaign.id, confirmedCost),
      );
      this.toast.success(sentText(sent, 'Campaña programada'));
      this.created.emit(sent);
      this.isOpen.set(false);
    } catch (error) {
      const parsed = parseApiError(error);
      const id = this.draftId();
      if (parsed.errorCode === 'CRM_CAMPAIGN_003' && id) {
        this.confirmed.set(false);
        await this.readSummaryAgain(id);
      } else {
        this.error.set(parsed.userMessage);
      }
    } finally {
      this.busy.set(false);
    }
  }

  /** The cost moved while sending: recipients may have too, so the whole summary is read again. */
  private async readSummaryAgain(id: number): Promise<void> {
    try {
      this.estimate.set(await firstValueFrom(this.api.estimateSavedCampaign(id)));
      this.costChanged.set(true);
    } catch (error) {
      this.error.set(parseApiError(error).userMessage);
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

  /** Saves the draft (new or edited) once; later attempts reuse it. */
  private async createDraft(): Promise<CrmCampaign | null> {
    if (this.lastCreated) return this.lastCreated;
    if (!this.segmentIds().length) return null;
    const scheduled = fromLocalInput(this.scheduledAt());
    const body = {
      ...this.content(),
      name: this.name().trim(),
      ...(scheduled ? { scheduled_at: scheduled } : {}),
    };
    // Back from the review with a draft already saved: it is updated, not repeated.
    const id = this.campaign()?.id ?? this.draftId();
    const created = await firstValueFrom(
      id ? this.api.updateCampaign(id, body) : this.api.createCampaign(body),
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
    const ids = this.segmentIds();
    const audience =
      ids.length === 1 ? { segment_id: ids[0] } : ids.length ? { segment_ids: ids } : {};
    const channel = this.channel();
    if (channel === 'loyalty_card') {
      return { ...audience, channel, ...loyaltyContent(this.loyalty(), this.loyaltyContext()) };
    }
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
    this.loyalty.set(NEW_LOYALTY_DRAFT);
    this.scheduledAt.set('');
    this.moved.set(false);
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
    const segment = this.segment();
    this.segmentIds.set(segment ? [segment.id] : []);
    this.editing.set(null);
    this.savedCampaign.set(null);
    this.missingTemplate.set(null);
    this.updateScheduled.set(false);
    this.scheduledEstimate.set(null);
  }
}
