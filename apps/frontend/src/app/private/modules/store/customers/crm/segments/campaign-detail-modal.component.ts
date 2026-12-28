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
import { initialPageSize } from '../../../../../../shared/utils/panel-reading.util';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { CrmSegmentsService } from '../shared/crm-segments.service';
import {
  CampaignEstimate,
  CampaignRecipient,
  CampaignRecipientStatus,
  CrmCampaign,
  CrmCampaignDetail,
  CrmSegment,
} from '../shared/crm-segments.interface';
import { formatDateTime, fromLocalInput, toLocalInput } from '../shared/crm.utils';
import { CampaignContentComponent } from './campaign-content.component';
import { CampaignEstimateComponent } from './campaign-estimate.component';
import { CampaignLaunchComponent } from './campaign-launch.component';
import {
  CAMPAIGN_CHANNEL_LABELS,
  CAMPAIGN_STATUS_META,
  customerName,
  estimateBlocker,
  formatUsd,
  scheduleProblem,
} from './segments.utils';

const PAGE_SIZE = 25;

const RECIPIENT_STATUS: Record<CampaignRecipientStatus, { label: string; variant: 'neutral' | 'info' | 'success' | 'error' }> = {
  queued: { label: 'En cola', variant: 'neutral' },
  sending: { label: 'Saliendo', variant: 'neutral' },
  sent: { label: 'Enviado', variant: 'info' },
  delivered: { label: 'Entregado', variant: 'info' },
  read: { label: 'Leído', variant: 'success' },
  failed: { label: 'Fallido', variant: 'error' },
  bounced: { label: 'Rebotado', variant: 'error' },
};

/**
 * Campaign detail: delivery funnel (sent, delivered, read, failed, opt-outs),
 * recipients, and the actions its status allows (confirm the cost and send a
 * draft; cancel a draft, scheduled or sending campaign).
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
    CampaignLaunchComponent,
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
                          <span>{{ run.recipients_sent }} enviados</span>
                          <span>{{ run.recipients_delivered ?? 0 }} entregados</span>
                          @if (run.recipients_pending) {
                            <span>{{ run.recipients_pending }} en proceso</span>
                          }
                          @if (run.recipients_failed) {
                            <span class="text-[var(--color-error)]">{{ run.recipients_failed }} fallidos</span>
                          }
                          @if (run.estimated_cost !== null) {
                            <span>{{ usd(run.estimated_cost) }}</span>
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
          @if (c.status === 'draft' || c.status === 'scheduled') {
            <app-crm-campaign-content [campaign]="c"></app-crm-campaign-content>
          }
          <div class="grid grid-cols-2 gap-2 sm:grid-cols-3">
            @for (metric of metrics(); track metric.label) {
              <div class="rounded-2xl border border-[var(--color-border)] p-3">
                <p class="text-xs text-[var(--color-text-secondary)]">{{ metric.label }}</p>
                <p class="text-xl font-semibold text-[var(--color-text-primary)]">{{ metric.value }}</p>
              </div>
            }
          </div>

          @if (c.channel === 'email') {
            <p class="text-xs text-[var(--color-text-muted)]">
              Las aperturas son aproximadas: algunos programas de correo bloquean las imágenes y no se cuentan.
            </p>
          }

          @if (failureReasons().length) {
            <div class="text-sm text-[var(--color-text-secondary)]">
              <p class="mb-1 font-medium text-[var(--color-text-primary)]">Por qué fallaron</p>
              <ul class="flex flex-col gap-0.5" role="list">
                @for (reason of failureReasons(); track reason.reason) {
                  <li>{{ reason.reason }}: <strong>{{ reason.count }}</strong></li>
                }
              </ul>
            </div>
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
                  [templateName]="c.template_name"
                  [emailTemplateName]="c.email_template_enabled ? (c.email_template_name ?? null) : null"
                  [costChanged]="costChanged()"
                  [confirmed]="confirmed()"
                  (confirmedChange)="confirmed.set($event)"
                ></app-crm-campaign-estimate>
                <div>
                  <app-button variant="primary" size="md" [disabled]="!canConfirm()" [loading]="busy()" (clicked)="send()">
                    {{ c.scheduled_at ? 'Programar envío' : 'Enviar ahora' }}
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
                    [templateName]="c.template_name"
                    [emailTemplateName]="c.email_template_enabled ? (c.email_template_name ?? null) : null"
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

          <div class="flex flex-col gap-2">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="text-sm font-medium text-[var(--color-text-primary)]">Destinatarios</span>
              <select
                class="h-9 rounded-lg border border-[var(--color-border)] bg-surface px-3 text-sm"
                aria-label="Filtrar por estado"
                [ngModel]="statusFilter()"
                (ngModelChange)="statusFilter.set($event)"
              >
                <option value="">Todos</option>
                <option value="queued">En cola</option>
                <option value="sent">Enviados</option>
                <option value="delivered">Entregados</option>
                <option value="read">Leídos</option>
                <option value="failed">Fallidos</option>
                <option value="bounced">Rebotados</option>
              </select>
            </div>
            @if (recipients().length) {
              <ul class="flex flex-col divide-y divide-[var(--color-border)]" role="list">
                @for (row of recipients(); track row.id) {
                  <li class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2 text-sm">
                    <span class="font-medium text-[var(--color-text-primary)]">
                      {{ row.customer ? name(row.customer) : 'Sin nombre' }}
                    </span>
                    <span class="text-xs text-[var(--color-text-secondary)]">{{ row.address }}</span>
                    <app-badge [variant]="recipientStatus(row.status).variant">{{ recipientStatus(row.status).label }}</app-badge>
                    @if (row.failure_reason || row.error_code) {
                      <span class="w-full text-xs text-[var(--color-error)]">{{ row.failure_reason || row.error_code }}</span>
                    }
                  </li>
                }
              </ul>
              @if (page() < totalPages()) {
                <div class="flex justify-center">
                  <app-button variant="outline" size="sm" [loading]="recipientsLoading()" (clicked)="loadMore()">Cargar más</app-button>
                </div>
              }
            } @else if (!recipientsLoading()) {
              <p class="text-sm text-[var(--color-text-secondary)]">
                {{
                  c.status === 'draft' || c.status === 'scheduled'
                    ? 'Los destinatarios aparecen cuando sale.'
                    : statusFilter()
                      ? 'Sin destinatarios con este filtro.'
                      : 'Sin destinatarios.'
                }}
              </p>
            }
          </div>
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
  /** Fija mientras está abierta: «Cargar más» sigue con la misma cantidad. */
  private readonly pageSize = initialPageSize(PAGE_SIZE);
  private readonly api = inject(CrmSegmentsService);
  private readonly toast = inject(ToastService);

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

  protected readonly campaign = signal<CrmCampaignDetail | null>(null);
  protected readonly loading = signal(false);
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly estimate = signal<CampaignEstimate | null>(null);
  protected readonly confirmed = signal(false);
  protected readonly costChanged = signal(false);
  protected readonly confirmCancel = signal(false);

  protected readonly recipients = signal<CampaignRecipient[]>([]);
  protected readonly recipientsLoading = signal(false);
  protected readonly page = signal(1);
  protected readonly totalPages = signal(1);
  protected readonly statusFilter = signal<'' | CampaignRecipientStatus>('');

  /** New date of a scheduled send (QUI-1482). */
  protected readonly moving = signal(false);
  protected readonly newDate = signal('');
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
  protected readonly cancelLabel = computed(() => {
    const c = this.campaign();
    if (c?.is_prepared) return 'Archivar campaña';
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
    return 'Los mensajes que sigan en cola no se enviarán. Los ya enviados no se pueden recuperar.';
  });

  protected readonly usd = formatUsd;
  protected readonly dateTime = formatDateTime;
  protected readonly name = customerName;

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

  protected readonly metrics = computed(() => {
    const c = this.campaign();
    if (!c) return [];
    const m = c.metrics;
    return [
      { label: 'Destinatarios', value: c.recipients_total },
      { label: 'Enviados', value: m.sent },
      { label: 'Entregados', value: m.delivered },
      ...(c.recipients_pending ? [{ label: 'En proceso', value: c.recipients_pending }] : []),
      c.channel === 'email'
        ? { label: 'Aperturas', value: `${m.read}${this.openRate(m.read, m.sent)}` }
        : { label: 'Leídos', value: m.read },
      { label: 'Respondidos', value: m.replied ?? 0 },
      { label: 'Fallidos', value: m.failed },
      { label: 'Bajas', value: m.opted_out },
    ];
  });

  /** ` (12 %)` of the sent emails that were opened; empty when nothing was sent. */
  private openRate(opened: number, sent: number): string {
    return sent > 0 ? ` (${Math.round((opened / sent) * 100)} %)` : '';
  }

  protected readonly failureReasons = computed(() => {
    const metrics = this.campaign()?.metrics;
    return (
      metrics?.failures ??
      Object.entries(metrics?.failed_by_reason ?? {}).map(([reason, count]) => ({ reason, count }))
    );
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
        this.error.set(null);
        this.statusFilter.set('');
        this.recipients.set([]);
        this.moving.set(false);
        void this.load(id);
      });
    });
    effect(() => {
      this.statusFilter();
      untracked(() => {
        if (this.isOpen() && this.campaignId()) void this.loadRecipients(true);
      });
    });
  }

  protected statusMeta(status: keyof typeof CAMPAIGN_STATUS_META) {
    return CAMPAIGN_STATUS_META[status];
  }

  protected recipientStatus(status: CampaignRecipientStatus) {
    // An unknown state never breaks the list: it reads as its raw value.
    return RECIPIENT_STATUS[status] ?? { label: status, variant: 'neutral' as const };
  }

  protected launchDate(run: CrmCampaign): string {
    if (run.status === 'scheduled' && run.scheduled_at) return `Programado: ${formatDateTime(run.scheduled_at)}`;
    return formatDateTime(run.started_at || run.scheduled_at || run.created_at);
  }

  protected segmentNames(run: CrmCampaign): string {
    const segments = run.segments?.length ? run.segments : run.segment ? [run.segment] : [];
    return segments.length ? segments.map((s) => s.name).join(', ') : 'segmentos eliminados';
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
    this.confirmed.set(false);
  }

  private clearEstimate(): void {
    this.estimate.set(null);
    this.confirmed.set(false);
    this.costChanged.set(false);
    this.error.set(null);
  }

  async reschedule(): Promise<void> {
    const id = this.campaignId();
    const cost = this.estimate()?.estimated_cost;
    const date = fromLocalInput(this.newDate());
    if (!id || cost === undefined || !date || !this.canConfirm() || this.newDateProblem() || this.busy()) return;
    this.busy.set(true);
    this.error.set(null);
    try {
      this.campaign.set(
        await firstValueFrom(
          this.api.rescheduleCampaign(id, { scheduled_at: date, confirm_estimated_cost: cost }),
        ),
      );
      this.stopMoving();
      this.toast.success('Fecha cambiada');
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
      this.estimate.set(await firstValueFrom(this.api.estimateSavedCampaign(id)));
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
    void this.loadRecipients(true);
  }

  loadMore(): void {
    void this.loadRecipients(false);
  }

  async loadEstimate(): Promise<void> {
    const id = this.campaignId();
    if (!id || this.busy()) return;
    this.busy.set(true);
    this.error.set(null);
    try {
      this.estimate.set(await firstValueFrom(this.api.estimateSavedCampaign(id)));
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
    const cost = this.estimate()?.estimated_cost;
    if (!id || cost === undefined || !this.canConfirm() || this.busy()) return;
    this.busy.set(true);
    this.error.set(null);
    try {
      const sent = await firstValueFrom(this.api.sendCampaign(id, cost));
      this.toast.success(sent.status === 'scheduled' ? 'Campaña programada' : 'Envío iniciado');
      this.campaign.set(sent);
      this.estimate.set(null);
      this.changed.emit();
      void this.loadRecipients(true);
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
      const prepared = this.campaign()?.is_prepared;
      this.campaign.set(await firstValueFrom(this.api.cancelCampaign(id)));
      this.stopMoving();
      this.toast.success(prepared ? 'Campaña archivada' : 'Campaña cancelada');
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
    } catch (error) {
      this.error.set(parseApiError(error).userMessage);
    } finally {
      this.loading.set(false);
    }
  }

  private async loadRecipients(reset: boolean): Promise<void> {
    const id = this.campaignId();
    if (!id) return;
    this.recipientsLoading.set(true);
    try {
      const page = reset ? 1 : this.page() + 1;
      const status = this.statusFilter();
      const result = await firstValueFrom(
        this.api.campaignRecipients(id, { page, limit: this.pageSize, ...(status ? { status } : {}) }),
      );
      this.recipients.update((rows) => (reset ? result.data : [...rows, ...result.data]));
      this.page.set(result.page);
      this.totalPages.set(result.totalPages);
    } catch {
      // The funnel above still shows the campaign; the list stays as it was.
    } finally {
      this.recipientsLoading.set(false);
    }
  }
}
