import { Component, computed, effect, inject, input, model, output, signal, untracked } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import {
  ButtonComponent,
  IconComponent,
  ModalComponent,
  SelectorComponent,
  SelectorOption,
  SpinnerComponent,
} from '../../../../../../shared/components';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { CrmSegmentsService } from '../shared/crm-segments.service';
import { CrmCampaign, CrmCampaignDetail, CrmSegment } from '../shared/crm-segments.interface';
import { CampaignContentComponent } from './campaign-content.component';
import { CampaignLaunchComponent } from './campaign-launch.component';
import { CAMPAIGN_CHANNEL_LABELS } from './segments.utils';

const PAGE = 100;

/**
 * «Enviar campaña» of a segment (QUI-1482): use a saved campaign, found by
 * name and seen before choosing it, or create a new one. The segment comes
 * marked and others can be added.
 */
@Component({
  selector: 'app-crm-campaign-picker-modal',
  standalone: true,
  imports: [
    ButtonComponent,
    IconComponent,
    ModalComponent,
    SelectorComponent,
    SpinnerComponent,
    CampaignContentComponent,
    CampaignLaunchComponent,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      title="Enviar campaña"
      [subtitle]="'Segmento: ' + (segment()?.name ?? '')"
      size="lg"
      [fullScreenOnMobile]="true"
    >
      @if (isOpen()) {
        @if (!saved()) {
          <div class="grid gap-3 sm:grid-cols-2">
            <button type="button" [class]="choiceClass" data-testid="campaign-use-saved" (click)="useSaved()">
              <app-icon name="layers" [size]="20" class="text-primary"></app-icon>
              <span class="flex flex-col gap-0.5">
                <span class="text-sm font-semibold text-[var(--color-text-primary)]">Usar una guardada</span>
                <span class="text-xs text-[var(--color-text-secondary)]">Escoge una campaña prediseñada y envíala o prográmala.</span>
              </span>
            </button>
            <button type="button" [class]="choiceClass" data-testid="campaign-create-new" (click)="createNew.emit()">
              <app-icon name="plus" [size]="20" class="text-primary"></app-icon>
              <span class="flex flex-col gap-0.5">
                <span class="text-sm font-semibold text-[var(--color-text-primary)]">Crear una nueva</span>
                <span class="text-xs text-[var(--color-text-secondary)]">Escribe el mensaje ahora; si quieres, la dejas guardada.</span>
              </span>
            </button>
          </div>
        } @else {
          <div class="flex flex-col gap-4">
            @if (loading()) {
              <div class="flex justify-center py-8"><app-spinner></app-spinner></div>
            } @else if (error()) {
              <p class="text-sm text-[var(--color-error)]" role="alert">{{ error() }}</p>
              <div><app-button variant="outline" size="sm" (clicked)="load()">Reintentar</app-button></div>
            } @else if (!campaigns().length) {
              <p class="rounded-2xl bg-[var(--color-surface-muted)] p-3 text-sm text-[var(--color-text-secondary)]">
                Aún no tienes campañas guardadas. Crea una nueva y guárdala como prediseñada para usarla otra vez.
              </p>
            } @else {
              <app-selector
                label="Campaña guardada"
                placeholder="Elige una campaña"
                searchPlaceholder="Buscar por nombre, canal o mensaje"
                [searchable]="true"
                [options]="options()"
                [value]="chosenId()"
                (valueChange)="choose($event)"
              ></app-selector>
              @if (chosen(); as campaign) {
                <app-crm-campaign-content [campaign]="campaign"></app-crm-campaign-content>
                <app-crm-campaign-launch
                  [campaign]="campaign"
                  [segments]="segments()"
                  [initialSegmentIds]="segmentIds()"
                  (launched)="onLaunched($event)"
                ></app-crm-campaign-launch>
              }
            }
          </div>
        }
      }
      <div slot="footer" class="flex flex-wrap justify-end gap-3">
        @if (saved()) {
          <app-button variant="outline" size="md" (clicked)="saved.set(false)">Volver</app-button>
        }
        <app-button variant="outline" size="md" (clicked)="isOpen.set(false)">Cerrar</app-button>
      </div>
    </app-modal>
  `,
})
export class CampaignPickerModalComponent {
  private readonly api = inject(CrmSegmentsService);

  readonly isOpen = model(false);
  readonly segment = input<CrmSegment | null>(null);
  readonly segments = input<CrmSegment[]>([]);
  readonly createNew = output<void>();
  readonly launched = output<CrmCampaignDetail>();

  protected readonly choiceClass =
    'flex min-h-11 items-start gap-3 rounded-2xl border border-[var(--color-border)] bg-surface p-4 text-left hover:border-primary hover:bg-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--color-ring)]';

  protected readonly saved = signal(false);
  protected readonly loading = signal(false);
  protected readonly error = signal<string | null>(null);
  protected readonly campaigns = signal<CrmCampaign[]>([]);
  protected readonly chosenId = signal<number | null>(null);
  protected readonly chosen = computed(() => this.campaigns().find((row) => row.id === this.chosenId()) ?? null);
  protected readonly segmentIds = computed(() => {
    const segment = this.segment();
    return segment ? [segment.id] : null;
  });
  protected readonly options = computed<SelectorOption[]>(() =>
    this.campaigns().map((campaign) => ({
      value: campaign.id,
      label: campaign.name,
      description: CAMPAIGN_CHANNEL_LABELS[campaign.channel],
      detail: (campaign.subject || campaign.body || campaign.template_name || '').slice(0, 140),
    })),
  );

  constructor() {
    effect(() => {
      if (!this.isOpen()) return;
      this.segment();
      untracked(() => {
        this.saved.set(false);
        this.chosenId.set(null);
        this.campaigns.set([]);
      });
    });
  }

  protected useSaved(): void {
    this.saved.set(true);
    void this.load();
  }

  protected choose(value: string | number | null): void {
    this.chosenId.set(value === null || value === '' ? null : Number(value));
  }

  protected onLaunched(sent: CrmCampaignDetail): void {
    this.isOpen.set(false);
    this.launched.emit(sent);
  }

  /** Every prepared campaign that is not archived: the search is over all of them. */
  async load(): Promise<void> {
    this.loading.set(true);
    this.error.set(null);
    try {
      const rows: CrmCampaign[] = [];
      for (let page = 1, last = 1; page <= last; page += 1) {
        const result = await firstValueFrom(this.api.campaigns({ kind: 'prepared', page, limit: PAGE }));
        rows.push(...result.data);
        last = result.totalPages;
      }
      this.campaigns.set(rows.filter((row) => row.status === 'draft'));
    } catch (error) {
      this.error.set(parseApiError(error).userMessage);
    } finally {
      this.loading.set(false);
    }
  }
}
