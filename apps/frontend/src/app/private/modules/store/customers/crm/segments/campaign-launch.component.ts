import { Component, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { ButtonComponent, IconComponent, InputComponent, ToastService } from '../../../../../../shared/components';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { CrmSegmentsService } from '../shared/crm-segments.service';
import { CampaignEstimate, CrmCampaign, CrmCampaignDetail, CrmSegment } from '../shared/crm-segments.interface';
import { fromLocalInput } from '../shared/crm.utils';
import { CampaignEstimateComponent } from './campaign-estimate.component';
import { CampaignSegmentsFieldComponent } from './campaign-segments-field.component';
import { confirmedPrizes, estimateBlocker, scheduleProblem, sentText } from './segments.utils';

/**
 * Sends a prepared campaign to the chosen segments, now or on a date
 * (QUI-1482). The saved segments of the campaign come marked and may change on
 * each send. Nothing leaves without confirming recipients and cost; any change
 * asks for them again.
 */
@Component({
  selector: 'app-crm-campaign-launch',
  standalone: true,
  imports: [
    FormsModule,
    ButtonComponent,
    IconComponent,
    InputComponent,
    CampaignEstimateComponent,
    CampaignSegmentsFieldComponent,
  ],
  template: `
    <div class="flex flex-col gap-4" data-testid="campaign-launch">
      <app-crm-campaign-segments-field
        [segments]="segments()"
        [known]="campaign().segments"
        [selected]="selected()"
        (selectedChange)="setSegments($event)"
      ></app-crm-campaign-segments-field>

      <fieldset class="flex flex-col gap-2">
        <legend class="mb-1 text-sm font-medium text-[var(--color-text-primary)]">¿Cuándo sale?</legend>
        <div class="grid grid-cols-2 gap-2">
          @for (option of moments; track option.later) {
            <label
              class="flex min-h-11 cursor-pointer items-center justify-center gap-2 rounded-xl border px-3 text-sm font-medium focus-within:ring-2 focus-within:ring-[var(--color-ring)]"
              [class]="
                later() === option.later
                  ? 'border-primary bg-primary/10 text-primary'
                  : 'border-[var(--color-border)] bg-surface text-[var(--color-text-secondary)]'
              "
            >
              <input
                type="radio"
                class="sr-only"
                [name]="'campaign-moment-' + campaign().id"
                [checked]="later() === option.later"
                (change)="setLater(option.later)"
              />
              <app-icon [name]="option.icon" [size]="16"></app-icon>
              {{ option.label }}
            </label>
          }
        </div>
        @if (later()) {
          <app-input
            label="Fecha y hora"
            type="datetime-local"
            [ngModel]="date()"
            (ngModelChange)="setDate($event)"
          ></app-input>
          @if (date() && dateProblem()) {
            <p class="text-sm text-[var(--color-error)]" role="alert">{{ dateProblem() }}</p>
          }
        }
      </fieldset>

      @if (estimate(); as est) {
        <app-crm-campaign-estimate
          [estimate]="est"
          [benefitKind]="campaign().loyalty_benefit?.kind ?? null"
          [templateName]="campaign().template_name"
          [emailTemplateName]="campaign().email_template_enabled ? (campaign().email_template_name ?? null) : null"
          [scheduled]="later() || moved()"
          [sendAt]="sendAt()"
          (movedChange)="moved.set($event)"
          [costChanged]="changed()"
          [confirmed]="confirmed()"
          (confirmedChange)="confirmed.set($event)"
        ></app-crm-campaign-estimate>
      }
      @if (error()) {
        <p class="rounded-xl bg-[var(--color-error)]/10 p-3 text-sm text-[var(--color-error)]" role="alert">{{ error() }}</p>
      }

      <div class="flex flex-col gap-2 sm:flex-row sm:justify-end">
        @if (!estimate()) {
          <app-button
            variant="primary"
            size="md"
            data-testid="campaign-review"
            [disabled]="!ready()"
            [loading]="busy()"
            (clicked)="review()"
          >
            Ver destinatarios y costo
          </app-button>
        } @else {
          <app-button
            variant="primary"
            size="md"
            data-testid="campaign-launch-confirm"
            [disabled]="!canLaunch()"
            [loading]="busy()"
            (clicked)="launch()"
          >
            <app-icon [name]="later() || moved() ? 'calendar-clock' : 'send'" [size]="16" slot="icon"></app-icon>
            {{ later() || moved() ? 'Programar envío' : 'Enviar ahora' }}
          </app-button>
        }
      </div>
    </div>
  `,
})
export class CampaignLaunchComponent {
  private readonly api = inject(CrmSegmentsService);
  private readonly toast = inject(ToastService);

  readonly campaign = input.required<CrmCampaign>();
  readonly segments = input<CrmSegment[]>([]);
  /** Segments marked at first; without them, the ones saved in the campaign. */
  readonly initialSegmentIds = input<number[] | null>(null);
  /** Opens on «Programar» (QUI-1482: offered right after saving). */
  readonly scheduleFirst = input(false);
  /** The new send, already sending or scheduled. */
  readonly launched = output<CrmCampaignDetail>();

  protected readonly moments = [
    { later: false, label: 'Enviar ahora', icon: 'send' },
    { later: true, label: 'Programar', icon: 'calendar-clock' },
  ];
  protected readonly selected = signal<number[]>([]);
  protected readonly later = signal(false);
  protected readonly date = signal('');
  protected readonly estimate = signal<CampaignEstimate | null>(null);
  protected readonly confirmed = signal(false);
  protected readonly changed = signal(false);
  /** Outside the legal hours: it is scheduled for the next allowed time (QUI-1495). */
  protected readonly moved = signal(false);
  protected readonly sendAt = computed(() => (this.later() ? fromLocalInput(this.date()) : null));
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);

  protected readonly dateProblem = computed(() => (this.later() ? scheduleProblem(this.date()) : null));
  protected readonly ready = computed(() => this.selected().length > 0 && !this.dateProblem());
  protected readonly canLaunch = computed(() => {
    const est = this.estimate();
    return this.ready() && this.confirmed() && !!est && !estimateBlocker(est);
  });

  constructor() {
    // Another campaign, or the same one edited: start again from its segments.
    const version = computed(() => `${this.campaign().id}:${this.campaign().updated_at}`);
    effect(() => {
      version();
      const initial = this.initialSegmentIds();
      const later = this.scheduleFirst();
      untracked(() => {
        this.selected.set(initial ?? this.campaign().segments.map((segment) => segment.id));
        this.later.set(later);
        this.date.set('');
        this.reset();
      });
    });
  }

  protected setSegments(ids: number[]): void {
    this.selected.set(ids);
    this.reset();
  }

  protected setLater(later: boolean): void {
    this.later.set(later);
    this.dateChanged();
  }

  protected setDate(value: string): void {
    this.date.set(value ?? '');
    this.dateChanged();
  }

  /** On the loyalty card the date moves the benefit: its summary is asked again. */
  private dateChanged(): void {
    if (this.campaign().channel === 'loyalty_card') this.reset();
    else this.confirmed.set(false);
  }

  private reset(): void {
    this.estimate.set(null);
    this.confirmed.set(false);
    this.changed.set(false);
    this.moved.set(false);
    this.error.set(null);
  }

  async review(): Promise<void> {
    if (!this.ready() || this.busy()) return;
    this.busy.set(true);
    this.error.set(null);
    try {
      await this.loadEstimate();
      this.changed.set(false);
    } catch (error) {
      this.error.set(parseApiError(error).userMessage);
    } finally {
      this.busy.set(false);
    }
  }

  async launch(): Promise<void> {
    const est = this.estimate();
    if (!est || !this.canLaunch() || this.busy()) return;
    this.busy.set(true);
    this.error.set(null);
    const scheduled = this.sendAt();
    const prizes = confirmedPrizes(est);
    try {
      const sent = await firstValueFrom(
        this.api.launchCampaign(this.campaign().id, {
          segment_ids: this.selected(),
          confirm_estimated_cost: est.estimated_cost,
          ...(prizes && { confirm_prizes: prizes }),
          ...(scheduled ? { scheduled_at: scheduled } : {}),
        }),
      );
      this.toast.success(sentText(sent, 'Envío programado'));
      this.reset();
      this.launched.emit(sent);
    } catch (error) {
      await this.onLaunchError(error);
    } finally {
      this.busy.set(false);
    }
  }

  /** A different cost is shown again in full, never confirmed for the person. */
  private async onLaunchError(error: unknown): Promise<void> {
    const parsed = parseApiError(error);
    if (parsed.errorCode !== 'CRM_CAMPAIGN_003') {
      this.error.set(parsed.userMessage);
      return;
    }
    this.confirmed.set(false);
    try {
      await this.loadEstimate();
      this.changed.set(true);
    } catch (again) {
      this.estimate.set(null);
      this.error.set(parseApiError(again).userMessage);
    }
  }

  private async loadEstimate(): Promise<void> {
    const ids = this.selected();
    const { id, channel } = this.campaign();
    const date = channel === 'loyalty_card' ? this.sendAt() : null;
    const estimate = await firstValueFrom(
      date ? this.api.estimateLaunch(id, ids, date) : this.api.estimateLaunch(id, ids),
    );
    // The person changed the segments, or the date, while it was being calculated.
    if (ids !== this.selected() || (channel === 'loyalty_card' && date !== this.sendAt())) return;
    this.estimate.set(estimate);
    this.confirmed.set(false);
  }
}
