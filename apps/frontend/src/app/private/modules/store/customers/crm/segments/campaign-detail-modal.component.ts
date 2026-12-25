import { Component, computed, effect, inject, input, model, output, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import {
  BadgeComponent,
  ButtonComponent,
  ConfirmationModalComponent,
  IconComponent,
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
import { formatDateTime, fromLocalInput } from '../shared/crm.utils';
import {
  CAMPAIGN_CHANNEL_LABELS,
  CAMPAIGN_STATUS_META,
  customerName,
  formatUsd,
} from './segments.utils';

const PAGE_SIZE = 25;

const RECIPIENT_STATUS: Record<CampaignRecipientStatus, { label: string; variant: 'neutral' | 'info' | 'success' | 'error' }> = {
  queued: { label: 'En cola', variant: 'neutral' },
  sent: { label: 'Enviado', variant: 'info' },
  delivered: { label: 'Entregado', variant: 'info' },
  read: { label: 'Leído', variant: 'success' },
  failed: { label: 'Fallido', variant: 'error' },
  bounced: { label: 'Rebotado', variant: 'error' },
};

/** Most segments one launch may combine (`MAX_CAMPAIGN_SEGMENTS` in the API). */
const MAX_LAUNCH_SEGMENTS = 10;

/**
 * Campaign detail: delivery funnel (sent, delivered, read, failed, opt-outs),
 * recipients, and the actions its status allows (confirm the cost and send a
 * draft; cancel a draft, scheduled or sending campaign).
 *
 * A prepared campaign (QUI-1133) shows its content, a launch panel (one or
 * more segments, now or scheduled, with a summary of unique recipients,
 * exclusions, cost and a preview to confirm) and the history of its launches.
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
    ModalComponent,
    SpinnerComponent,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      [title]="campaign()?.name ?? 'Campaña'"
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
                Lanzamiento de «{{ origin.name }}»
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
            <div class="flex flex-col gap-1 rounded-2xl border border-[var(--color-border)] p-3 text-sm">
              <p class="text-xs font-medium text-[var(--color-text-secondary)]">Contenido</p>
              @if (c.channel === 'whatsapp') {
                <p class="text-[var(--color-text-primary)]">
                  Plantilla <strong>{{ c.template_name }}</strong> ({{ c.template_language }})
                </p>
                @if (c.template_variables?.length) {
                  <p class="text-xs text-[var(--color-text-secondary)]">Variables: {{ c.template_variables!.join(' · ') }}</p>
                }
              } @else {
                @if (c.subject) {
                  <p class="text-[var(--color-text-primary)]"><strong>{{ c.subject }}</strong></p>
                }
                <p class="whitespace-pre-line text-[var(--color-text-primary)]">{{ c.body }}</p>
              }
            </div>

            @if (c.status === 'draft') {
              <div class="flex flex-col gap-3 rounded-2xl border border-[var(--color-border)] p-3">
                <p class="text-sm font-medium text-[var(--color-text-primary)]">Lanzar campaña</p>
                <div class="flex flex-col gap-1">
                  <span class="text-xs text-[var(--color-text-secondary)]">
                    Segmentos (uno o varios). Un cliente que esté en varios recibe un solo mensaje.
                  </span>
                  @if (segmentsLoading()) {
                    <div class="flex justify-center py-2"><app-spinner></app-spinner></div>
                  } @else if (!segmentOptions().length) {
                    <p class="text-sm text-[var(--color-text-secondary)]">Aún no tienes segmentos. Crea uno en la pestaña Segmentos.</p>
                  } @else {
                    <div class="flex max-h-48 flex-col gap-1 overflow-y-auto" role="group" aria-label="Segmentos del lanzamiento">
                      @for (option of segmentOptions(); track option.id) {
                        <label class="flex items-center gap-2 text-sm text-[var(--color-text-primary)]">
                          <input
                            type="checkbox"
                            class="h-4 w-4 accent-[var(--color-primary)]"
                            [checked]="selectedSegments().includes(option.id)"
                            [disabled]="!selectedSegments().includes(option.id) && selectedSegments().length >= maxLaunchSegments"
                            (change)="toggleSegment(option.id)"
                          />
                          <span>{{ option.name }}</span>
                          @if (option.last_count !== null) {
                            <span class="text-xs text-[var(--color-text-muted)]">· {{ option.last_count }} clientes</span>
                          }
                        </label>
                      }
                    </div>
                  }
                </div>
                <div class="flex flex-col gap-1">
                  <label class="text-xs text-[var(--color-text-secondary)]" for="crm-launch-schedule">
                    Programar lanzamiento (opcional; vacío = enviar al confirmar)
                  </label>
                  <input
                    id="crm-launch-schedule"
                    type="datetime-local"
                    class="h-9 rounded-lg border border-[var(--color-border)] bg-surface px-3 text-sm"
                    [ngModel]="launchAt()"
                    (ngModelChange)="setLaunchAt($event)"
                  />
                  @if (launchScheduleError()) {
                    <span class="text-xs text-[var(--color-error)]">{{ launchScheduleError() }}</span>
                  }
                </div>

                @if (!estimate()) {
                  <div>
                    <app-button
                      variant="primary"
                      size="sm"
                      [disabled]="!selectedSegments().length || !!launchScheduleError()"
                      [loading]="busy()"
                      (clicked)="loadLaunchEstimate()"
                    >
                      Ver resumen antes de lanzar
                    </app-button>
                  </div>
                } @else {
                  @let est = estimate()!;
                  <div class="grid gap-2 sm:grid-cols-2">
                    <div class="rounded-xl border border-[var(--color-border)] p-3">
                      <p class="text-xs text-[var(--color-text-secondary)]">Destinatarios únicos</p>
                      <p class="text-xl font-semibold text-[var(--color-text-primary)]">{{ est.recipients }}</p>
                      <p class="text-xs text-[var(--color-text-muted)]">
                        de {{ est.segment_total }} clientes
                        @if (est.segments_overlap) {
                          · {{ est.segments_overlap }} en más de un segmento
                        }
                      </p>
                    </div>
                    <div class="rounded-xl border border-[var(--color-border)] p-3">
                      <p class="text-xs text-[var(--color-text-secondary)]">Costo estimado</p>
                      <p class="text-xl font-semibold text-[var(--color-text-primary)]">{{ usd(est.estimated_cost) }}</p>
                      <p class="text-xs text-[var(--color-text-muted)]">
                        {{ est.channel === 'whatsapp' ? 'Cobro de Meta por mensaje (USD)' : 'Valor en dólares (USD)' }}
                      </p>
                    </div>
                  </div>
                  <ul class="flex flex-col gap-0.5 text-xs text-[var(--color-text-secondary)]" role="list">
                    <li>Se dieron de baja: <strong>{{ est.excluded_opted_out ?? 0 }}</strong></li>
                    @if (est.excluded_unknown) {
                      <li>Sin permiso registrado: <strong>{{ est.excluded_unknown }}</strong></li>
                    }
                    <li>Excluidos por faltarles el {{ est.channel === 'email' ? 'correo' : 'teléfono' }}: <strong>{{ est.excluded_no_address }}</strong></li>
                    @if (est.excluded_duplicate) {
                      <li>Excluidos por contacto repetido: <strong>{{ est.excluded_duplicate }}</strong></li>
                    }
                  </ul>
                  @if (est.sample; as sample) {
                    <div class="flex flex-col gap-1 rounded-xl bg-[var(--color-border)]/30 p-3 text-sm">
                      <p class="text-xs text-[var(--color-text-secondary)]">Vista previa para {{ sample.customer_name || 'un destinatario' }}</p>
                      @if (sample.subject) {
                        <p class="font-semibold text-[var(--color-text-primary)]">{{ sample.subject }}</p>
                      }
                      @if (sample.body) {
                        <p class="whitespace-pre-line text-[var(--color-text-primary)]">{{ sample.body }}</p>
                      }
                      @if (sample.template_variables.length) {
                        <p class="text-[var(--color-text-primary)]">
                          Plantilla {{ c.template_name }} con: {{ sample.template_variables.join(' · ') }}
                        </p>
                      }
                      @if (est.channel === 'email') {
                        <p class="text-xs text-[var(--color-text-muted)]">El correo incluye el enlace para darse de baja.</p>
                      }
                    </div>
                  }
                  @if (costChanged()) {
                    <p class="text-sm text-[var(--color-text-primary)]" role="alert">
                      El costo cambió. Revisa la nueva estimación y vuelve a confirmarla.
                    </p>
                  }
                  @if (est.recipients === 0 || est.exceeds_max_recipients || est.exceeds_spend_limit) {
                    <p class="text-sm text-[var(--color-error)]" role="alert">
                      @if (est.exceeds_spend_limit) {
                        El costo supera lo que queda del tope mensual de SMS.
                      } @else if (est.exceeds_max_recipients) {
                        El lanzamiento supera el máximo de {{ est.max_recipients }} destinatarios.
                      } @else {
                        Ningún cliente de estos segmentos puede recibir esta campaña.
                      }
                    </p>
                  } @else {
                    <label class="flex items-start gap-2 text-sm text-[var(--color-text-primary)]">
                      <input
                        type="checkbox"
                        class="mt-1 h-4 w-4 accent-[var(--color-primary)]"
                        [ngModel]="confirmed()"
                        (ngModelChange)="confirmed.set($event)"
                      />
                      <span>
                        Confirmo el costo estimado de <strong>{{ usd(est.estimated_cost) }}</strong> para
                        {{ est.recipients }} destinatarios.
                      </span>
                    </label>
                  }
                  <div class="flex flex-wrap gap-2">
                    <app-button variant="outline" size="sm" [disabled]="busy()" (clicked)="clearLaunchEstimate()">
                      Cambiar segmentos
                    </app-button>
                    <app-button
                      variant="primary"
                      size="sm"
                      [disabled]="!confirmed() || !canLaunch()"
                      [loading]="busy()"
                      (clicked)="launch()"
                    >
                      <app-icon name="send" [size]="14" slot="icon"></app-icon>
                      {{ launchAt() ? 'Programar lanzamiento' : 'Lanzar ahora' }}
                    </app-button>
                  </div>
                }
              </div>
            }

            <div class="flex flex-col gap-2">
              <span class="text-sm font-medium text-[var(--color-text-primary)]">Historial de lanzamientos</span>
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
                          @if (run.recipients_failed) {
                            <span class="text-[var(--color-error)]">{{ run.recipients_failed }} fallidos</span>
                          }
                          @if (run.estimated_cost !== null) {
                            <span>{{ usd(run.estimated_cost) }}</span>
                          }
                          <app-badge [variant]="statusMeta(run.status).variant">{{ statusMeta(run.status).label }}</app-badge>
                        </span>
                      </button>
                    </li>
                  }
                </ul>
              } @else {
                <p class="text-sm text-[var(--color-text-secondary)]">Aún no se ha lanzado.</p>
              }
            </div>
          } @else {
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
              <p class="mb-1 font-medium text-[var(--color-text-primary)]">Motivos de fallo</p>
              <ul class="flex flex-col gap-0.5" role="list">
                @for (reason of failureReasons(); track reason[0]) {
                  <li>{{ reason[0] }}: <strong>{{ reason[1] }}</strong></li>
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
                @let est = estimate()!;
                <p class="text-sm text-[var(--color-text-primary)]">
                  <strong>{{ est.recipients }}</strong> destinatarios · costo estimado
                  <strong>{{ usd(est.estimated_cost) }}</strong>
                  @if (est.channel === 'sms' && est.spend_remaining !== null) {
                    · saldo del tope de SMS {{ usd(est.spend_remaining) }}
                  }
                </p>
                <p class="text-xs text-[var(--color-text-secondary)]">
                  Excluidos: {{ est.excluded_opted_out ?? 0 }} se dieron de baja,{{ est.excluded_unknown ? ' ' + est.excluded_unknown + ' sin permiso registrado,' : '' }}
                  {{ est.excluded_no_address }} sin dirección, {{ est.excluded_duplicate }} duplicados.
                </p>
                @if (costChanged()) {
                  <p class="text-sm text-[var(--color-text-primary)]" role="alert">
                    El costo cambió. Revisa la nueva estimación y vuelve a confirmarla.
                  </p>
                }
                @if (est.recipients === 0 || est.exceeds_max_recipients || est.exceeds_spend_limit) {
                  <p class="text-sm text-[var(--color-error)]" role="alert">
                    @if (est.exceeds_spend_limit) {
                      El costo supera lo que queda del tope mensual de SMS.
                    } @else if (est.exceeds_max_recipients) {
                      La campaña supera el máximo de {{ est.max_recipients }} destinatarios.
                    } @else {
                      Ningún cliente puede recibir esta campaña.
                    }
                  </p>
                } @else {
                  <label class="flex items-start gap-2 text-sm text-[var(--color-text-primary)]">
                    <input
                      type="checkbox"
                      class="mt-1 h-4 w-4 accent-[var(--color-primary)]"
                      [ngModel]="confirmed()"
                      (ngModelChange)="confirmed.set($event)"
                    />
                    <span>Confirmo el costo estimado de <strong>{{ usd(est.estimated_cost) }}</strong>.</span>
                  </label>
                  <div>
                    <app-button variant="primary" size="sm" [disabled]="!confirmed()" [loading]="busy()" (clicked)="send()">
                      {{ c.scheduled_at ? 'Programar envío' : 'Enviar ahora' }}
                    </app-button>
                  </div>
                }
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
                    @if (row.error_code) {
                      <span class="w-full text-xs text-[var(--color-error)]">{{ row.error_code }}</span>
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
                {{ c.status === 'draft' ? 'Los destinatarios aparecen cuando se envía.' : 'Sin destinatarios con este filtro.' }}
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
        @if (campaign() && canCancel()) {
          <app-button variant="danger" size="md" [disabled]="busy()" (clicked)="confirmCancel.set(true)">
            {{ campaign()!.is_prepared ? 'Archivar campaña' : 'Cancelar campaña' }}
          </app-button>
        }
        <app-button variant="outline" size="md" (clicked)="isOpen.set(false)">Cerrar</app-button>
      </div>
    </app-modal>

    <app-confirmation-modal
      [(isOpen)]="confirmCancel"
      [title]="campaign()?.is_prepared ? 'Archivar campaña' : 'Cancelar campaña'"
      [message]="
        campaign()?.is_prepared
          ? 'No se podrá lanzar de nuevo. Sus lanzamientos conservan su historial.'
          : 'Los mensajes que sigan en cola no se enviarán. Los ya enviados no se pueden recuperar.'
      "
      [confirmText]="campaign()?.is_prepared ? 'Archivar' : 'Cancelar campaña'"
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
  /** The campaign was sent, scheduled or cancelled from here. */
  readonly changed = output<void>();
  /** Open another campaign: a launch from the history or its prepared origin. */
  readonly openCampaign = output<number>();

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

  /** Launch of a prepared campaign (QUI-1133). */
  protected readonly segmentOptions = signal<CrmSegment[]>([]);
  protected readonly segmentsLoading = signal(false);
  protected readonly selectedSegments = signal<number[]>([]);
  protected readonly launchAt = signal('');
  protected readonly maxLaunchSegments = MAX_LAUNCH_SEGMENTS;
  protected readonly launchScheduleError = computed(() => {
    const value = this.launchAt();
    if (!value) return null;
    const iso = fromLocalInput(value);
    return !iso || new Date(iso).getTime() <= Date.now()
      ? 'La fecha de programación debe ser futura.'
      : null;
  });
  protected readonly canLaunch = computed(() => {
    const est = this.estimate();
    return (
      !!est &&
      est.recipients > 0 &&
      !est.exceeds_max_recipients &&
      !est.exceeds_spend_limit &&
      !this.launchScheduleError()
    );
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

  protected readonly failureReasons = computed(() =>
    Object.entries(this.campaign()?.metrics.failed_by_reason ?? {}),
  );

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
        this.selectedSegments.set([]);
        this.launchAt.set('');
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
    return segments.length ? segments.map((s) => s.name).join(', ') : 'Segmentos eliminados';
  }

  protected toggleSegment(id: number): void {
    this.selectedSegments.update((ids) =>
      ids.includes(id)
        ? ids.filter((item) => item !== id)
        : ids.length < MAX_LAUNCH_SEGMENTS
          ? [...ids, id]
          : ids,
    );
    this.clearLaunchEstimate();
  }

  protected setLaunchAt(value: string): void {
    this.launchAt.set(value ?? '');
    this.confirmed.set(false);
  }

  protected clearLaunchEstimate(): void {
    this.estimate.set(null);
    this.confirmed.set(false);
    this.costChanged.set(false);
  }

  async loadLaunchEstimate(): Promise<void> {
    const id = this.campaignId();
    const segmentIds = this.selectedSegments();
    if (!id || !segmentIds.length || this.busy()) return;
    this.busy.set(true);
    this.error.set(null);
    try {
      this.estimate.set(await firstValueFrom(this.api.estimateLaunch(id, segmentIds)));
      this.confirmed.set(false);
      this.costChanged.set(false);
    } catch (error) {
      this.error.set(parseApiError(error).userMessage);
    } finally {
      this.busy.set(false);
    }
  }

  async launch(): Promise<void> {
    const id = this.campaignId();
    const cost = this.estimate()?.estimated_cost;
    const segmentIds = this.selectedSegments();
    if (!id || cost === undefined || !segmentIds.length || !this.confirmed() || this.busy()) return;
    const scheduled = fromLocalInput(this.launchAt());
    this.busy.set(true);
    this.error.set(null);
    try {
      const sent = await firstValueFrom(
        this.api.launchCampaign(id, {
          segment_ids: segmentIds,
          confirm_estimated_cost: cost,
          ...(scheduled ? { scheduled_at: scheduled } : {}),
        }),
      );
      this.toast.success(sent.status === 'scheduled' ? 'Lanzamiento programado' : 'Lanzamiento iniciado');
      this.selectedSegments.set([]);
      this.launchAt.set('');
      this.clearLaunchEstimate();
      this.changed.emit();
      void this.load(id);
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
    } catch (error) {
      this.error.set(parseApiError(error).userMessage);
    } finally {
      this.busy.set(false);
    }
  }

  async send(): Promise<void> {
    const id = this.campaignId();
    const cost = this.estimate()?.estimated_cost;
    if (!id || cost === undefined || !this.confirmed() || this.busy()) return;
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

  async cancel(): Promise<void> {
    const id = this.campaignId();
    if (!id || this.busy()) return;
    this.busy.set(true);
    this.error.set(null);
    try {
      this.campaign.set(await firstValueFrom(this.api.cancelCampaign(id)));
      this.estimate.set(null);
      this.toast.success('Campaña cancelada');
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
      if (detail.is_prepared && detail.status === 'draft' && !this.segmentOptions().length) {
        void this.loadSegmentOptions();
      }
    } catch (error) {
      this.error.set(parseApiError(error).userMessage);
    } finally {
      this.loading.set(false);
    }
  }

  private async loadSegmentOptions(): Promise<void> {
    this.segmentsLoading.set(true);
    try {
      this.segmentOptions.set(await firstValueFrom(this.api.segments()));
    } catch (error) {
      this.error.set(parseApiError(error).userMessage);
    } finally {
      this.segmentsLoading.set(false);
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
