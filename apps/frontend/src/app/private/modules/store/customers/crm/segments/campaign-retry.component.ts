import { Component, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { ButtonComponent, IconComponent, SpinnerComponent, ToastService } from '../../../../../../shared/components';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { CrmSegmentsService } from '../shared/crm-segments.service';
import { CampaignEstimate, CrmCampaignDetail } from '../shared/crm-segments.interface';
import { formatColombiaDateTime } from '../shared/crm.utils';
import { CampaignEstimateComponent } from './campaign-estimate.component';
import { estimateBlocker } from './segments.utils';

/** «Reintentar fallidos» (QUI-1482): only what failed, confirming whom and how much. */
@Component({
  selector: 'app-crm-campaign-retry',
  standalone: true,
  imports: [ButtonComponent, IconComponent, SpinnerComponent, CampaignEstimateComponent],
  template: `
    <div class="flex flex-col gap-3" data-testid="campaign-retry">
      <p class="text-sm text-[var(--color-text-secondary)]">
        Sale el mismo mensaje, solo a quienes les falló. A los demás no les llega de nuevo.
      </p>
      @if (estimate(); as est) {
        <app-crm-campaign-estimate
          [estimate]="est"
          [benefitKind]="campaign().loyalty_benefit?.kind ?? null"
          [templateName]="campaign().template_name"
          [costChanged]="changed()"
          [confirmed]="confirmed()"
          (confirmedChange)="confirmed.set($event)"
        ></app-crm-campaign-estimate>
      } @else if (busy()) {
        <div class="flex justify-center py-4"><app-spinner></app-spinner></div>
      }
      @if (error()) {
        <p class="rounded-xl bg-[var(--color-error)]/10 p-3 text-sm text-[var(--color-error)]" role="alert">{{ error() }}</p>
      }
      <div class="flex flex-wrap justify-end gap-2">
        <app-button variant="outline" size="md" [disabled]="busy()" (clicked)="closed.emit()">Volver</app-button>
        <app-button variant="primary" size="md" [disabled]="!ready()" [loading]="busy() && !!estimate()" (clicked)="retry()">
          <app-icon name="rotate-ccw" [size]="16" slot="icon"></app-icon>
          Reintentar fallidos
        </app-button>
      </div>
    </div>
  `,
})
export class CampaignRetryComponent {
  private readonly api = inject(CrmSegmentsService);
  private readonly toast = inject(ToastService);

  readonly campaign = input.required<CrmCampaignDetail>();
  readonly retried = output<CrmCampaignDetail>();
  readonly closed = output<void>();

  protected readonly estimate = signal<CampaignEstimate | null>(null);
  protected readonly confirmed = signal(false);
  protected readonly changed = signal(false);
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly ready = computed(() => {
    const est = this.estimate();
    return !!est && this.confirmed() && !estimateBlocker(est);
  });

  constructor() {
    const id = computed(() => this.campaign().id);
    effect(() => {
      id();
      untracked(() => void this.load(false));
    });
  }

  private async load(changed: boolean): Promise<void> {
    this.busy.set(true);
    this.error.set(null);
    this.confirmed.set(false);
    try {
      this.estimate.set(await firstValueFrom(this.api.estimateCampaignRetry(this.campaign().id)));
      this.changed.set(changed);
    } catch (error) {
      this.estimate.set(null);
      this.error.set(parseApiError(error).userMessage);
    } finally {
      this.busy.set(false);
    }
  }

  async retry(): Promise<void> {
    const cost = this.estimate()?.estimated_cost;
    if (cost === undefined || !this.ready() || this.busy()) return;
    this.busy.set(true);
    this.error.set(null);
    try {
      const sent = await firstValueFrom(this.api.retryCampaign(this.campaign().id, cost));
      this.toast.success(
        sent.waiting_until
          ? `El reintento sale el ${formatColombiaDateTime(sent.waiting_until)}`
          : 'Reintento iniciado',
      );
      this.retried.emit(sent);
    } catch (error) {
      const parsed = parseApiError(error);
      if (parsed.errorCode === 'CRM_CAMPAIGN_003') await this.load(true);
      else this.error.set(parsed.userMessage);
    } finally {
      this.busy.set(false);
    }
  }
}
