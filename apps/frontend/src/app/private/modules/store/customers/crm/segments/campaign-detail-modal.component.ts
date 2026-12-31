import { Component, computed, effect, inject, input, model, output, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import {
  BadgeComponent,
  ButtonComponent,
  ConfirmationModalComponent,
  IconComponent,
  InputComponent,
  ModalComponent,
  SpinnerComponent,
  ToastService,
} from '../../../../../../shared/components';
import { downloadBlob } from '../../../../../../shared/utils/download-blob.util';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import { CrmSegmentsService } from '../shared/crm-segments.service';
import {
  CampaignEstimate,
  CampaignRecipient,
  CrmCampaign,
  CrmCampaignDetail,
  CrmSegment,
} from '../shared/crm-segments.interface';
import { formatColombiaDateTime, formatDateTime, fromLocalInput, toLocalInput } from '../shared/crm.utils';
import { CampaignContentComponent } from './campaign-content.component';
import { CampaignEstimateComponent } from './campaign-estimate.component';
import { CampaignFollowUpComponent } from './campaign-follow-up.component';
import { CampaignLaunchComponent } from './campaign-launch.component';
import { CampaignResultsComponent } from './campaign-results.component';
import { CampaignRetryComponent } from './campaign-retry.component';
import {
  CAMPAIGN_CHANNEL_COPY,
  CAMPAIGN_CHANNEL_LABELS,
  CAMPAIGN_STATUS_META,
  campaignSenderLabel,
  confirmedPrizes,
  customerName,
  estimateBlocker,
  formatUsd,
  prizeCostText,
  scheduleProblem,
  SCHEDULED_TEMPLATE_NOTE,
  sentText,
} from './segments.utils';

/** How often an open send is read again: its messages are going out, or answers may still arrive. */
const SENDING_MS = 10_000;
const LIVE_MS = 30_000;
/** Answers count for 7 days: after that nothing changes by itself. */
const LIVE_FOR_MS = 7 * 24 * 60 * 60 * 1000;

/** «Enviar de nuevo» starts without segments: it is for others. */
const NO_SEGMENTS: number[] = [];

type SendPanel = 'again' | 'retry' | 'follow';

/**
 * Campaign detail: what was sent, by whom and to whom, its results customer by
 * customer, what to do next with them (QUI-1482), and the actions its status
 * allows (confirm the cost and send a draft; cancel a draft, scheduled or
 * sending campaign).
 *
 * A scheduled send can move to another date or be cancelled until it starts.
 *
 * A prepared campaign (QUI-1133) shows its content, how to send it and the
 * history of its sends. In `send` mode (QUI-1482) only what is needed to send.
 */
@Component({
  selector: 'app-crm-campaign-detail-modal',
  standalone: true,
  imports: [
    FormsModule,
    BadgeComponent,
    ButtonComponent,
    ConfirmationModalComponent,
    IconComponent,
    InputComponent,
    ModalComponent,
    SpinnerComponent,
    CampaignContentComponent,
    CampaignEstimateComponent,
    CampaignFollowUpComponent,
    CampaignLaunchComponent,
    CampaignResultsComponent,
    CampaignRetryComponent,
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
      @if (loading() && !campaign()) {
        <div class="flex justify-center py-10"><app-spinner></app-spinner></div>
      } @else if (campaign(); as c) {
        <div class="flex flex-col gap-4">
          <div class="flex flex-wrap items-center gap-2">
            @if (c.is_prepared) {
              <app-badge [variant]="c.status === 'draft' ? 'info' : 'neutral'">
                {{ c.status === 'draft' ? 'Prediseñada' : 'Archivada' }}
              </app-badge>
            } @else {
              <app-badge [variant]="statusMeta(c.status).variant">{{ statusMeta(c.status).label }}</app-badge>
            }
            @if (c.launched_from; as origin) {
              <button
                type="button"
                class="inline-flex items-center gap-1 text-xs text-primary underline-offset-2 hover:underline"
                (click)="openCampaign.emit(origin.id)"
              >
                <app-icon name="layers" [size]="12"></app-icon>
                Envío de «{{ origin.name }}»
              </button>
            }
            @if (c.scheduled_at && c.status === 'scheduled') {
              <span class="text-xs text-[var(--color-text-secondary)]">Sale el {{ dateTime(c.scheduled_at) }}</span>
            }
            @if (c.email_template_name) {
              <span class="inline-flex items-center gap-1 text-xs text-[var(--color-text-secondary)]">
                <app-icon name="layout-template" [size]="14"></app-icon>
                Plantilla: {{ c.email_template_name }}
                @if (c.email_template_enabled === false) {
                  (apagada: se envía el mensaje de texto)
                }
              </span>
            }
            <app-button variant="ghost" size="sm" class="ml-auto" [loading]="loading()" (clicked)="reload()">
              <app-icon name="refresh-cw" [size]="14" slot="icon"></app-icon>
              Actualizar
            </app-button>
          </div>

          @if (c.is_prepared) {
            <app-crm-campaign-content [campaign]="c"></app-crm-campaign-content>

            @if (c.status === 'draft') {
              <app-crm-campaign-launch
                [campaign]="c"
                [segments]="segments()"
                [scheduleFirst]="scheduleFirst()"
                (launched)="onLaunched($event)"
              ></app-crm-campaign-launch>
            } @else {
              <p class="text-sm text-[var(--color-text-secondary)]">
                Está archivada: no se puede enviar. Duplícala para usarla otra vez.
              </p>
            }

            @if (!sendOnly()) {
            <div class="flex flex-col gap-2">
              <span class="text-sm font-medium text-[var(--color-text-primary)]">Historial de envíos</span>
              @if (c.launches.length) {
                <ul class="flex flex-col divide-y divide-[var(--color-border)]" role="list">
                  @for (run of c.launches; track run.id) {
                    <li>
                      <button
                        type="button"
                        class="flex w-full flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2 text-left text-sm"
                        (click)="openCampaign.emit(run.id)"
                      >
                        <span class="min-w-0">
                          <span class="block font-medium text-[var(--color-text-primary)]">{{ launchDate(run) }}</span>
                          <span class="block text-xs text-[var(--color-text-secondary)]">{{ segmentNames(run) }}</span>
                        </span>
                        <span class="flex flex-wrap items-center gap-3 text-xs text-[var(--color-text-secondary)]">
                          <span>{{ run.recipients_sent }} {{ copies[run.channel].sent.many }}</span>
                          @if (copies[run.channel].arrivals) {
                            <span>{{ run.recipients_delivered ?? 0 }} entregados</span>
                          }
                          @if (run.recipients_pending) {
                            <span>{{ run.recipients_pending }} en proceso</span>
                          }
                          @if (run.recipients_failed) {
                            <span class="text-[var(--color-error)]">{{ run.recipients_failed }} fallidos</span>
                          }
                          @if (run.cost ?? run.estimated_cost; as cost) {
                            <span>{{ usd(cost) }} estimado</span>
                          }
                          <app-badge [variant]="statusMeta(run.status).variant">{{ statusMeta(run.status).label }}</app-badge>
                        </span>
                        @if (run.failure_reason) {
                          <span class="w-full text-xs text-[var(--color-error)]">{{ run.failure_reason }}</span>
                        }
                      </button>
                    </li>
                  }
                </ul>
              } @else {
                <p class="text-sm text-[var(--color-text-secondary)]">Aún no se ha enviado.</p>
              }
            </div>
            }
          } @else {
          @if (c.failure_reason) {
            <p class="rounded-xl bg-[var(--color-error)]/10 p-3 text-sm text-[var(--color-error)]" role="alert">
              No salió: {{ c.failure_reason }}
            </p>
          }
          @if (c.waiting_until) {
            <p class="rounded-xl bg-[var(--color-warning)]/10 p-3 text-sm text-[var(--color-text-primary)]" role="status" data-testid="campaign-waiting">
              Por el horario legal de publicidad, {{ c.recipients_pending === 1 ? 'el mensaje que falta sale' : 'los ' + c.recipients_pending + ' mensajes que faltan salen' }}
              el <strong>{{ colombiaTime(c.waiting_until) }}</strong>, hora de Colombia.
            </p>
          }
          @if (c.status !== 'draft') {
            <div class="grid items-start gap-3 md:grid-cols-2">
              <dl class="flex flex-col gap-2 rounded-2xl border border-[var(--color-border)] p-3 text-sm" data-testid="campaign-summary">
                @for (item of summary(); track item.label) {
                  <div class="flex flex-wrap items-baseline justify-between gap-x-3">
                    <dt class="text-xs text-[var(--color-text-secondary)]">{{ item.label }}</dt>
                    <dd class="min-w-0 break-words text-right font-medium text-[var(--color-text-primary)]">{{ item.value }}</dd>
                  </div>
                }
              </dl>
              <div class="flex min-w-0 flex-col gap-1">
                <p class="text-xs text-[var(--color-text-secondary)]">{{ sampleLabel() }}</p>
                <app-crm-campaign-content [campaign]="c" [sent]="sample()"></app-crm-campaign-content>
              </div>
            </div>
          } @else {
            <app-crm-campaign-content [campaign]="c"></app-crm-campaign-content>
          }

          @if (finished()) {
            @if (!panel()) {
              <div class="flex flex-wrap gap-2" data-testid="campaign-send-actions">
                <app-button variant="outline" size="md" (clicked)="panel.set('again')">
                  <app-icon name="send" [size]="16" slot="icon"></app-icon>
                  Enviar de nuevo
                </app-button>
                @if (c.retryable) {
                  <app-button variant="outline" size="md" (clicked)="panel.set('retry')">
                    <app-icon name="rotate-ccw" [size]="16" slot="icon"></app-icon>
                    Reintentar fallidos ({{ c.retryable }})
                  </app-button>
                }
                @if (c.metrics.sent && canFollowUp()) {
                  <app-button variant="outline" size="md" (clicked)="panel.set('follow')">
                    <app-icon name="users" [size]="16" slot="icon"></app-icon>
                    Hacer seguimiento
                  </app-button>
                }
                <app-button variant="outline" size="md" [loading]="exporting()" (clicked)="export()">
                  <app-icon name="download" [size]="16" slot="icon"></app-icon>
                  Exportar
                </app-button>
              </div>
            } @else {
              <section class="flex flex-col gap-3 rounded-2xl border border-primary p-3" [attr.aria-label]="panelTitle()">
                <h3 class="text-sm font-semibold text-[var(--color-text-primary)]">{{ panelTitle() }}</h3>
                @switch (panel()) {
                  @case ('again') {
                    <p class="text-sm text-[var(--color-text-secondary)]">
                      Elige a qué segmentos va el mismo mensaje. Queda como un envío aparte, con sus propios resultados.
                    </p>
                    <app-crm-campaign-launch
                      [campaign]="c"
                      [segments]="segments()"
                      [initialSegmentIds]="noSegments"
                      (launched)="onLaunched($event)"
                    ></app-crm-campaign-launch>
                    <div class="flex justify-end">
                      <app-button variant="ghost" size="md" (clicked)="panel.set(null)">Volver</app-button>
                    </div>
                  }
                  @case ('retry') {
                    <app-crm-campaign-retry
                      [campaign]="c"
                      (retried)="onRetried($event)"
                      (closed)="panel.set(null)"
                    ></app-crm-campaign-retry>
                  }
                  @case ('follow') {
                    <app-crm-campaign-follow-up
                      [campaign]="c"
                      (sendTo)="sendTo.emit($event)"
                      (segmentCreated)="segmentCreated.emit()"
                      (outdated)="refresh()"
                      (closed)="panel.set(null)"
                    ></app-crm-campaign-follow-up>
                  }
                }
              </section>
            }
          }

          @if (c.status === 'draft') {
            <div class="flex flex-col gap-3 rounded-2xl border border-[var(--color-border)] p-3">
              @if (!estimate()) {
                <p class="text-sm text-[var(--color-text-secondary)]">
                  Esta campaña es un borrador. Revisa el costo para confirmarla.
                </p>
                <div>
                  <app-button variant="primary" size="sm" [loading]="busy()" (clicked)="loadEstimate()">
                    Revisar costo y enviar
                  </app-button>
                </div>
              } @else {
                <app-crm-campaign-estimate
                  [estimate]="estimate()!"
                  [benefitKind]="c.loyalty_benefit?.kind ?? null"
                  [templateName]="c.template_name"
                  [emailTemplateName]="c.email_template_enabled ? (c.email_template_name ?? null) : null"
                  [scheduled]="!!c.scheduled_at || moved()"
                  [sendAt]="c.scheduled_at"
                  (movedChange)="moved.set($event)"
                  [costChanged]="costChanged()"
                  [confirmed]="confirmed()"
                  (confirmedChange)="confirmed.set($event)"
                ></app-crm-campaign-estimate>
                <div>
                  <app-button variant="primary" size="md" [disabled]="!canConfirm()" [loading]="busy()" (clicked)="send()">
                    {{ c.scheduled_at || moved() ? 'Programar envío' : 'Enviar ahora' }}
                  </app-button>
                </div>
              }
            </div>
          }

          @if (c.status === 'scheduled') {
            <div class="flex flex-col gap-3 rounded-2xl border border-[var(--color-border)] p-3" data-testid="campaign-reschedule">
              <p class="text-sm text-[var(--color-text-primary)]">
                Sale el <strong>{{ dateTime(c.scheduled_at) }}</strong> a {{ segmentNames(c) }}, por
                {{ usd(c.estimated_cost) }}. Puedes cambiar la fecha o cancelarla mientras no haya empezado.
              </p>
              @if (c.email_template_name && c.email_template_enabled) {
                <p class="text-xs text-[var(--color-text-secondary)]" data-testid="campaign-template-live">{{ templateNote }}</p>
              }
              @if (!moving()) {
                <div>
                  <app-button variant="outline" size="md" (clicked)="startMoving()">
                    <app-icon name="calendar-clock" [size]="16" slot="icon"></app-icon>
                    Cambiar fecha
                  </app-button>
                </div>
              } @else {
                <app-input
                  label="Nueva fecha y hora"
                  type="datetime-local"
                  [ngModel]="newDate()"
                  (ngModelChange)="setNewDate($event)"
                ></app-input>
                @if (newDate() && newDateProblem()) {
                  <p class="text-sm text-[var(--color-error)]" role="alert">{{ newDateProblem() }}</p>
                }
                @if (estimate(); as est) {
                  <app-crm-campaign-estimate
                    [estimate]="est"
                    [benefitKind]="c.loyalty_benefit?.kind ?? null"
                    [templateName]="c.template_name"
                    [emailTemplateName]="c.email_template_enabled ? (c.email_template_name ?? null) : null"
                    [sendAt]="newSendAt()"
                    [costChanged]="costChanged()"
                    [confirmed]="confirmed()"
                    (confirmedChange)="confirmed.set($event)"
                  ></app-crm-campaign-estimate>
                }
                <div class="flex flex-wrap gap-2">
                  <app-button variant="outline" size="md" [disabled]="busy()" (clicked)="stopMoving()">Dejar como está</app-button>
                  @if (!estimate()) {
                    <app-button variant="primary" size="md" [disabled]="!!newDateProblem()" [loading]="busy()" (clicked)="loadEstimate()">
                      Ver destinatarios y costo
                    </app-button>
                  } @else {
                    <app-button
                      variant="primary"
                      size="md"
                      [disabled]="!canConfirm() || !!newDateProblem()"
                      [loading]="busy()"
                      (clicked)="reschedule()"
                    >
                      Guardar nueva fecha
                    </app-button>
                  }
                </div>
              }
            </div>
          }

          @if (error()) {
            <p class="text-sm text-[var(--color-error)]" role="alert">{{ error() }}</p>
          }

          @if (c.recipients_total > 0) {
            <app-crm-campaign-results [campaign]="c"></app-crm-campaign-results>
          } @else if (c.status === 'draft' || c.status === 'scheduled') {
            <p class="text-sm text-[var(--color-text-secondary)]">Los clientes y los resultados aparecen cuando sale.</p>
          }
          }
          @if (c.is_prepared && error()) {
            <p class="text-sm text-[var(--color-error)]" role="alert">{{ error() }}</p>
          }
        </div>
      } @else if (error()) {
        <p class="text-sm text-[var(--color-error)]" role="alert">{{ error() }}</p>
      }

      <div slot="footer" class="flex flex-wrap justify-end gap-3">
        @if (campaign(); as c) {
          @if (!sendOnly() && c.is_prepared) {
            <app-button variant="outline" size="md" [disabled]="busy()" (clicked)="duplicateCampaign.emit(c)">Duplicar</app-button>
          }
          @if (!sendOnly() && c.status === 'draft') {
            <app-button variant="outline" size="md" [disabled]="busy()" (clicked)="editCampaign.emit(c)">Editar</app-button>
          }
        }
        @if (campaign() && canCancel() && !sendOnly()) {
          <app-button variant="danger" size="md" [disabled]="busy()" (clicked)="confirmCancel.set(true)">
            {{ cancelLabel() }}
          </app-button>
        }
        <app-button variant="outline" size="md" (clicked)="isOpen.set(false)">Cerrar</app-button>
      </div>
    </app-modal>

    <app-confirmation-modal
      [(isOpen)]="confirmCancel"
      [title]="cancelLabel()"
      [message]="cancelMessage()"
      [confirmText]="campaign()?.is_prepared ? 'Archivar' : cancelLabel()"
      cancelText="Volver"
      confirmVariant="danger"
      (confirm)="cancel()"
    ></app-confirmation-modal>
  `,
})
export class CampaignDetailModalComponent {
  private readonly api = inject(CrmSegmentsService);
  private readonly toast = inject(ToastService);
  private readonly auth = inject(AuthFacade);
  private readonly money = inject(CurrencyFormatService);

  readonly isOpen = model(false);
  readonly campaignId = input<number | null>(null);
  /** Segments of the store, to send a prepared campaign. */
  readonly segments = input<CrmSegment[]>([]);
  /** `send`: a prepared campaign opens only to be sent. */
  readonly mode = input<'detail' | 'send'>('detail');
  readonly scheduleFirst = input(false);
  /** The campaign was sent, scheduled or cancelled from here. */
  readonly changed = output<void>();
  /** Open another campaign: a launch from the history or its prepared origin. */
  readonly openCampaign = output<number>();
  readonly editCampaign = output<CrmCampaign>();
  readonly duplicateCampaign = output<CrmCampaign>();
  /** Follow-up: choose a campaign for this new segment. */
  readonly sendTo = output<{ id: number; name: string }>();
  readonly segmentCreated = output<void>();

  protected readonly campaign = signal<CrmCampaignDetail | null>(null);
  protected readonly loading = signal(false);
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly estimate = signal<CampaignEstimate | null>(null);
  protected readonly confirmed = signal(false);
  protected readonly costChanged = signal(false);
  protected readonly confirmCancel = signal(false);

  /** What the person is doing with a finished send; meanwhile it is not read again. */
  protected readonly panel = signal<SendPanel | null>(null);
  protected readonly exporting = signal(false);
  /** First customer it reached: shows the message exactly as it left. */
  protected readonly sample = signal<CampaignRecipient | null>(null);
  protected readonly noSegments = NO_SEGMENTS;
  protected readonly templateNote = SCHEDULED_TEMPLATE_NOTE;
  private readonly tick = signal(0);

  protected readonly finished = computed(() => {
    const c = this.campaign();
    return !!c && !c.is_prepared && (c.status === 'sent' || c.status === 'failed' || c.status === 'cancelled');
  });
  protected readonly canFollowUp = computed(
    () =>
      this.auth.isOwner() ||
      ['store:crm_segments:manage', 'store:crm_tasks:manage', 'store:crm_pipeline:manage'].some((permission) =>
        this.auth.hasPermission(permission),
      ),
  );
  protected readonly panelTitle = computed(() => {
    switch (this.panel()) {
      case 'again':
        return 'Enviar de nuevo';
      case 'retry':
        return 'Reintentar fallidos';
      default:
        return 'Hacer seguimiento';
    }
  });
  protected readonly sampleLabel = computed(() => {
    const sample = this.sample();
    if (sample) return `Así le llegó a ${sample.customer ? customerName(sample.customer) : 'un cliente'}`;
    return this.campaign()?.status === 'scheduled' ? 'Lo que se va a enviar' : 'Mensaje';
  });

  /** New date of a scheduled send (QUI-1482). */
  protected readonly moving = signal(false);
  protected readonly newDate = signal('');
  protected readonly newSendAt = computed(() => fromLocalInput(this.newDate()));
  /** Outside the legal hours: it is scheduled for the next allowed time (QUI-1495). */
  protected readonly moved = signal(false);
  protected readonly newDateProblem = computed(() => scheduleProblem(this.newDate()));
  protected readonly canConfirm = computed(() => {
    const est = this.estimate();
    return !!est && this.confirmed() && !estimateBlocker(est);
  });

  protected readonly sendOnly = computed(() => {
    const c = this.campaign();
    return this.mode() === 'send' && !!c?.is_prepared && c.status === 'draft';
  });
  protected readonly title = computed(() => {
    const c = this.campaign();
    if (!c) return 'Campaña';
    return this.sendOnly() ? `Enviar «${c.name}»` : c.name;
  });
  /** Sending again only what failed: just a retry leaves an end date behind. */
  private readonly retrying = computed(() => {
    const c = this.campaign();
    return c?.status === 'sending' && !!c.finished_at;
  });
  protected readonly cancelLabel = computed(() => {
    const c = this.campaign();
    if (c?.is_prepared) return 'Archivar campaña';
    if (this.retrying()) return 'Cancelar reintento';
    return c?.status === 'draft' ? 'Descartar borrador' : 'Cancelar envío';
  });
  protected readonly cancelMessage = computed(() => {
    const c = this.campaign();
    if (c?.is_prepared) {
      const waiting = c.launches.filter((run) => run.status === 'scheduled').length;
      const kept = waiting
        ? ` ${waiting === 1 ? 'Su envío programado sigue' : `Sus ${waiting} envíos programados siguen`} en pie: si no quieres que salgan, cancélalos en el historial.`
        : '';
      return `No se podrá enviar de nuevo. Su historial se conserva.${kept}`;
    }
    if (c?.status === 'draft') return 'El borrador no se podrá enviar.';
    if (c?.status === 'scheduled') return 'No le llegará a nadie.';
    if (this.retrying()) {
      return 'Los mensajes que sigan en cola no se volverán a enviar. El envío conserva sus resultados.';
    }
    if (c?.channel === 'loyalty_card') {
      return 'Quienes sigan en cola no recibirán el beneficio. Quienes ya lo tienen en su tarjeta lo conservan.';
    }
    return 'Los mensajes que sigan en cola no se enviarán. Los ya enviados no se pueden recuperar.';
  });

  protected readonly copies = CAMPAIGN_CHANNEL_COPY;
  protected readonly usd = formatUsd;
  protected readonly dateTime = formatDateTime;
  protected readonly colombiaTime = formatColombiaDateTime;

  protected readonly subtitle = computed(() => {
    const c = this.campaign();
    if (!c) return '';
    const parts = [CAMPAIGN_CHANNEL_LABELS[c.channel]];
    const segments = c.segments?.length ? c.segments : c.segment ? [c.segment] : [];
    if (segments.length) {
      parts.push(`${segments.length > 1 ? 'Segmentos' : 'Segmento'}: ${segments.map((s) => s.name).join(', ')}`);
    }
    return parts.join(' · ');
  });

  /** What was sent, when, by whom, to whom and for how much. */
  protected readonly summary = computed(() => {
    const c = this.campaign();
    if (!c) return [];
    const scheduled = c.status === 'scheduled';
    const sender = campaignSenderLabel(c.sent_by);
    const rows: Array<{ label: string; value: string }> = [
      { label: 'Canal', value: CAMPAIGN_CHANNEL_LABELS[c.channel] },
      { label: 'Segmentos', value: this.segmentNames(c) },
      {
        label: scheduled ? 'Sale el' : 'Fecha',
        value: formatDateTime(c.started_at || c.scheduled_at || c.created_at),
      },
    ];
    if (sender) rows.push({ label: c.scheduled_at ? 'La programó' : 'La envió', value: sender });
    rows.push({ label: 'Costo estimado', value: formatUsd(c.estimated_cost) });
    if (!scheduled) {
      // Of what left: a failed or cancelled send did not spend it all.
      if (c.status !== 'sending' && !c.recipients_pending && c.cost != null) {
        rows.push({ label: 'Costo estimado de lo enviado', value: formatUsd(c.cost) });
      }
      if (c.prize_cost) {
        rows.push({
          label: 'Costo estimado de los premios',
          value: prizeCostText(c.prize_cost, (amount) => this.money.format(amount)),
        });
      }
      if (c.channel !== 'loyalty_card') rows.push({ label: 'Costo real', value: 'El proveedor no lo informa' });
    }
    return rows;
  });

  protected readonly canCancel = computed(() => {
    const status = this.campaign()?.status;
    return status === 'draft' || status === 'scheduled' || status === 'sending';
  });

  constructor() {
    effect(() => {
      const id = this.campaignId();
      if (!this.isOpen() || !id) return;
      untracked(() => {
        this.campaign.set(null);
        this.estimate.set(null);
        this.confirmed.set(false);
        this.costChanged.set(false);
        this.moved.set(false);
        this.error.set(null);
        this.panel.set(null);
        this.sample.set(null);
        this.moving.set(false);
        void this.load(id);
      });
    });
    // Statuses and answers keep arriving: an open send shows them by itself.
    effect((onCleanup) => {
      this.tick();
      const wait = this.isOpen() && !this.panel() && !this.moving() && !this.busy() ? this.liveEvery() : null;
      if (!wait) return;
      const timer = setTimeout(() => {
        if (document.hidden) this.tick.update((n) => n + 1);
        else void this.refresh();
      }, wait);
      onCleanup(() => clearTimeout(timer));
    });
  }

  private liveEvery(): number | null {
    const c = this.campaign();
    if (!c || c.is_prepared) return null;
    if (c.status === 'sending' || c.recipients_pending) return SENDING_MS;
    if (c.status === 'scheduled') return LIVE_MS;
    const age = c.started_at ? Date.now() - new Date(c.started_at).getTime() : Infinity;
    return c.recipients_sent > 0 && age < LIVE_FOR_MS ? LIVE_MS : null;
  }

  protected statusMeta(status: keyof typeof CAMPAIGN_STATUS_META) {
    return CAMPAIGN_STATUS_META[status];
  }

  protected launchDate(run: CrmCampaign): string {
    if (run.status === 'scheduled' && run.scheduled_at) return `Programado: ${formatDateTime(run.scheduled_at)}`;
    return formatDateTime(run.started_at || run.scheduled_at || run.created_at);
  }

  protected segmentNames(run: CrmCampaign): string {
    const segments = run.segments?.length ? run.segments : run.segment ? [run.segment] : [];
    return segments.length ? segments.map((s) => s.name).join(', ') : 'segmentos eliminados';
  }

  /** The failed ones are going out again, in this same send. */
  protected onRetried(sent: CrmCampaignDetail): void {
    this.panel.set(null);
    this.campaign.set(sent);
    this.changed.emit();
  }

  async export(): Promise<void> {
    const id = this.campaignId();
    if (!id || this.exporting()) return;
    this.exporting.set(true);
    try {
      downloadBlob(await firstValueFrom(this.api.exportCampaign(id)), `envio-campana-${id}.xlsx`);
    } catch {
      // The error of a file comes as a file: there is no message to read.
      this.toast.error('No pudimos exportar este envío. Inténtalo de nuevo.');
    } finally {
      this.exporting.set(false);
    }
  }

  /** The new send opens: there it is seen, moved or cancelled. */
  protected onLaunched(sent: CrmCampaignDetail): void {
    this.changed.emit();
    this.openCampaign.emit(sent.id);
  }

  protected startMoving(): void {
    this.newDate.set(toLocalInput(this.campaign()?.scheduled_at));
    this.clearEstimate();
    this.moving.set(true);
  }

  protected stopMoving(): void {
    this.moving.set(false);
    this.clearEstimate();
  }

  protected setNewDate(value: string): void {
    this.newDate.set(value ?? '');
    // On the loyalty card the date moves the benefit: its summary is asked again.
    if (this.campaign()?.channel === 'loyalty_card') this.clearEstimate();
    else this.confirmed.set(false);
  }

  /** The loyalty card is estimated for the date being chosen. */
  private savedEstimate(id: number): Promise<CampaignEstimate> {
    const date =
      this.moving() && this.campaign()?.channel === 'loyalty_card' ? this.newSendAt() : null;
    return firstValueFrom(
      date ? this.api.estimateSavedCampaign(id, date) : this.api.estimateSavedCampaign(id),
    );
  }

  private clearEstimate(): void {
    this.estimate.set(null);
    this.confirmed.set(false);
    this.costChanged.set(false);
    this.moved.set(false);
    this.error.set(null);
  }

  async reschedule(): Promise<void> {
    const id = this.campaignId();
    const est = this.estimate();
    const date = fromLocalInput(this.newDate());
    if (!id || !est || !date || !this.canConfirm() || this.newDateProblem() || this.busy()) return;
    const prizes = confirmedPrizes(est);
    this.busy.set(true);
    this.error.set(null);
    try {
      this.campaign.set(
        await firstValueFrom(
          this.api.rescheduleCampaign(id, {
            scheduled_at: date,
            confirm_estimated_cost: est.estimated_cost,
            ...(prizes && { confirm_prizes: prizes }),
          }),
        ),
      );
      this.stopMoving();
      this.toast.success(sentText(this.campaign()!, 'Fecha cambiada'));
      this.changed.emit();
    } catch (error) {
      await this.onSendError(id, error);
    } finally {
      this.busy.set(false);
    }
  }

  /** Recipients or cost moved: shows them again in full, to confirm again. */
  private async onSendError(id: number, error: unknown): Promise<void> {
    const parsed = parseApiError(error);
    if (parsed.errorCode !== 'CRM_CAMPAIGN_003') {
      this.error.set(parsed.userMessage);
      return;
    }
    this.confirmed.set(false);
    try {
      this.estimate.set(await this.savedEstimate(id));
      this.costChanged.set(true);
    } catch (again) {
      this.estimate.set(null);
      this.error.set(parseApiError(again).userMessage);
    }
  }

  reload(): void {
    const id = this.campaignId();
    if (!id) return;
    void this.load(id);
  }

  /** The same, without a spinner; a failed try waits for the next one. */
  protected async refresh(): Promise<void> {
    const id = this.campaignId();
    if (!id) return;
    try {
      const detail = await firstValueFrom(this.api.campaign(id));
      if (this.campaignId() !== id || !this.isOpen()) return;
      const before = this.campaign()?.status;
      this.campaign.set(detail);
      if (!this.sample()) void this.loadSample(detail);
      if (before && before !== detail.status) this.changed.emit();
    } catch {
      this.tick.update((n) => n + 1);
    }
  }

  async loadEstimate(): Promise<void> {
    const id = this.campaignId();
    if (!id || this.busy()) return;
    this.busy.set(true);
    this.error.set(null);
    const asked = this.newDate();
    try {
      const estimate = await this.savedEstimate(id);
      // The person changed the date while it was being calculated.
      if (this.campaign()?.channel === 'loyalty_card' && asked !== this.newDate()) return;
      this.estimate.set(estimate);
      this.confirmed.set(false);
      this.costChanged.set(false);
    } catch (error) {
      this.error.set(parseApiError(error).userMessage);
    } finally {
      this.busy.set(false);
    }
  }

  async send(): Promise<void> {
    const id = this.campaignId();
    const est = this.estimate();
    if (!id || !est || !this.canConfirm() || this.busy()) return;
    const prizes = confirmedPrizes(est);
    this.busy.set(true);
    this.error.set(null);
    try {
      const sent = await firstValueFrom(
        prizes
          ? this.api.sendCampaign(id, est.estimated_cost, prizes)
          : this.api.sendCampaign(id, est.estimated_cost),
      );
      this.toast.success(sentText(sent, 'Campaña programada'));
      this.campaign.set(sent);
      this.estimate.set(null);
      this.changed.emit();
    } catch (error) {
      await this.onSendError(id, error);
    } finally {
      this.busy.set(false);
    }
  }

  async cancel(): Promise<void> {
    const id = this.campaignId();
    if (!id || this.busy()) return;
    this.busy.set(true);
    this.error.set(null);
    try {
      const done = this.campaign()?.is_prepared
        ? 'Campaña archivada'
        : this.retrying()
          ? 'Reintento cancelado'
          : 'Campaña cancelada';
      this.campaign.set(await firstValueFrom(this.api.cancelCampaign(id)));
      this.stopMoving();
      this.toast.success(done);
      this.changed.emit();
    } catch (error) {
      this.error.set(parseApiError(error).userMessage);
    } finally {
      this.busy.set(false);
    }
  }

  private async load(id: number): Promise<void> {
    this.loading.set(true);
    try {
      const detail = await firstValueFrom(this.api.campaign(id));
      if (this.campaignId() !== id) return;
      this.campaign.set(detail);
      void this.loadSample(detail);
    } catch (error) {
      this.error.set(parseApiError(error).userMessage);
    } finally {
      this.loading.set(false);
    }
  }

  private async loadSample(campaign: CrmCampaignDetail): Promise<void> {
    if (campaign.is_prepared || !campaign.recipients_sent) return;
    try {
      const { data } = await firstValueFrom(
        this.api.campaignRecipients(campaign.id, { page: 1, limit: 1, result: 'sent' }),
      );
      if (this.campaignId() === campaign.id) this.sample.set(data[0] ?? null);
    } catch {
      // The message of the campaign is shown instead.
    }
  }
}
