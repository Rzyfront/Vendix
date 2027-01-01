import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { FormControl, ReactiveFormsModule } from '@angular/forms';

import {
  AlertBannerComponent,
  ButtonComponent,
  IconComponent,
  InputComponent,
  ModalComponent,
} from '../../../../../../shared/components';
import {
  formatDateOnlyUTC,
  formatStoreDate,
  storeToday,
} from '../../../../../../shared/utils/date.util';
import { LoyaltyEditorStore } from '../services/loyalty-editor.store';
import { rewardsLeft } from '../utils/loyalty-card.util';
import { LoyaltyCardPreviewComponent } from './loyalty-card-preview.component';
import { LoyaltyDesignComponent } from './loyalty-design.component';
import { LoyaltyNoticesComponent } from './loyalty-notices.component';
import { LoyaltyOfferComponent } from './loyalty-offer.component';
import { LoyaltyRulesComponent } from './loyalty-rules.component';
import { LoyaltyStoresComponent } from './loyalty-stores.component';

/** Tab «Configurar»: the card on one side and how it looks on the other. */
@Component({
  selector: 'app-loyalty-configure',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    AlertBannerComponent,
    ButtonComponent,
    IconComponent,
    InputComponent,
    LoyaltyCardPreviewComponent,
    LoyaltyDesignComponent,
    LoyaltyNoticesComponent,
    LoyaltyOfferComponent,
    LoyaltyRulesComponent,
    LoyaltyStoresComponent,
    ModalComponent,
    ReactiveFormsModule,
  ],
  host: { class: 'block' },
  template: `
    @let program = editor.program();
    <div class="space-y-4 lg:grid lg:grid-cols-[minmax(0,1fr)_20rem] lg:items-start lg:gap-6 lg:space-y-0">
      <aside
        class="rounded-2xl border border-border bg-surface lg:sticky lg:top-28 lg:order-2"
        aria-label="Vista previa"
      >
        <button
          type="button"
          class="flex min-h-11 w-full items-center justify-between gap-2 rounded-2xl px-4 text-sm font-semibold text-text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary lg:hidden"
          aria-controls="loyalty-preview"
          [attr.aria-expanded]="previewOpen()"
          (click)="previewOpen.set(!previewOpen())"
        >
          Vista previa
          <app-icon
            name="chevron-down"
            [size]="16"
            class="transition-transform motion-reduce:transition-none"
            [class.rotate-180]="previewOpen()"
          />
        </button>
        <p class="hidden px-4 pt-4 text-center text-xs text-text-secondary lg:block">Vista previa</p>
        <div id="loyalty-preview" class="p-4 lg:block" [class.hidden]="!previewOpen()">
          <app-loyalty-card-preview
            [design]="editor.design()"
            [storeName]="editor.store()?.name ?? ''"
            [logoUrl]="editor.store()?.logo_url ?? null"
            [required]="editor.rules().stamps_required"
            [reward]="editor.rewardLabel()"
          />
        </div>
      </aside>

      <div class="min-w-0 space-y-4 md:space-y-6">
        @if (previous(); as text) {
          <app-alert-banner variant="info" tone="token">{{ text }}</app-alert-banner>
        }
        @if (program && program.status !== 'draft') {
          @if (editor.settings()?.enabled === false) {
            <app-alert-banner
              variant="warning"
              tone="token"
              icon="alert-triangle"
              heading="Apagada en esta tienda"
            >
              Las compras no suman sellos y los premios no se pueden entregar aquí.
              <app-button
                bannerActions
                variant="outline"
                size="sm"
                [disabled]="editor.busy()"
                (clicked)="editor.setOption('enabled', true)"
              >
                Encender
              </app-button>
            </app-alert-banner>
          } @else if (program.status === 'paused') {
            <app-alert-banner variant="warning" tone="token" icon="pause" heading="En pausa">
              Las compras no suman sellos. Los premios ganados se siguen entregando.
              @if (editor.editable()) {
                <app-button
                  bannerActions
                  variant="outline"
                  size="sm"
                  [disabled]="editor.busy()"
                  (clicked)="editor.resume()"
                >
                  Reanudar
                </app-button>
              }
            </app-alert-banner>
          }
          @if (endDay(); as day) {
            <app-alert-banner
              variant="info"
              tone="token"
              icon="calendar-x"
              [heading]="'Termina el ' + day"
            >
              Ese es el último día para sumar sellos. Tus clientes ven la fecha en su tarjeta.
            </app-alert-banner>
          }
        }

        @if (editor.editable()) {
          <app-loyalty-rules />
          <app-loyalty-design />
        } @else if (program) {
          <section
            class="rounded-2xl border border-border bg-surface p-4 md:p-6"
            aria-labelledby="loyalty-summary"
          >
            <h2 id="loyalty-summary" class="text-base font-bold text-text-primary">
              {{ program.design.name }}
            </h2>
            <p class="mt-1 text-sm text-text-secondary">
              La tarjeta es de {{ program.owner_store_name }}. Las reglas se cambian desde allá.
            </p>
            <ul class="mt-3 list-disc space-y-1 pl-5 text-sm text-text-primary">
              @for (line of program.conditions; track $index) {
                <li>{{ line }}</li>
              }
            </ul>
          </section>
        }

        <app-loyalty-offer />
        <app-loyalty-notices />
        <app-loyalty-stores />

        @if (program && program.status !== 'draft') {
          <section
            class="rounded-2xl border border-border bg-surface p-4 md:p-6"
            aria-labelledby="loyalty-status"
          >
            <h2 id="loyalty-status" class="text-base font-bold text-text-primary">
              Pausar o terminar
            </h2>
            <p class="mt-1 text-sm text-text-secondary">
              Los premios ganados siguen valiendo hasta su fecha.
            </p>
            <div class="mt-3 flex flex-wrap gap-2">
              @if (editor.editable()) {
                @if (program.status === 'active') {
                  <app-button
                    variant="outline"
                    [disabled]="editor.busy()"
                    (clicked)="editor.pause()"
                  >
                    Pausar
                  </app-button>
                }
                <app-button
                  variant="outline-danger"
                  [disabled]="editor.busy()"
                  (clicked)="openEnd()"
                >
                  {{ program.ends_on ? 'Cambiar fecha de fin' : 'Terminar' }}
                </app-button>
                @if (program.ends_on) {
                  <app-button
                    variant="ghost"
                    [disabled]="editor.busy()"
                    (clicked)="editor.clearEnd()"
                  >
                    Quitar fecha de fin
                  </app-button>
                }
              }
              @if (editor.settings()?.enabled) {
                <app-button
                  variant="ghost"
                  [disabled]="editor.busy()"
                  (clicked)="editor.setOption('enabled', false)"
                >
                  Apagar en esta tienda
                </app-button>
              }
            </div>
          </section>
        }
      </div>
    </div>

    <app-modal [(isOpen)]="endOpen" title="Terminar la tarjeta" size="sm">
      <div class="space-y-4">
        <p class="text-sm text-text-primary" data-testid="loyalty-end-counts">{{ endSummary() }}</p>
        <app-input
          type="date"
          label="Último día para sumar sellos"
          [required]="true"
          [min]="today()"
          [formControl]="endControl"
          [error]="endError()"
        />
        <p class="text-sm text-text-secondary">
          Tus clientes ven la fecha en su tarjeta. Desde el día siguiente no se suman sellos
          y los premios ganados valen hasta su fecha.
        </p>
      </div>
      <div slot="footer" class="flex justify-end gap-2">
        <app-button variant="outline" (clicked)="endOpen.set(false)">Cancelar</app-button>
        <app-button
          variant="danger"
          [disabled]="!endValue() || !!endError()"
          [loading]="editor.busy()"
          (clicked)="confirmEnd()"
        >
          Terminar
        </app-button>
      </div>
    </app-modal>
  `,
})
export class LoyaltyConfigureComponent {
  protected readonly editor = inject(LoyaltyEditorStore);

  /** On a phone it starts closed: the form comes first. */
  protected readonly previewOpen = signal(false);
  readonly endOpen = signal(false);
  readonly endControl = new FormControl('', { nonNullable: true });
  protected readonly endValue = toSignal(this.endControl.valueChanges, { initialValue: '' });

  protected readonly today = computed(() => {
    const store = this.editor.store();
    return store ? storeToday(store.timezone) : '';
  });
  readonly endError = computed(() =>
    this.endValue() && this.endValue() < this.today() ? 'Escoge hoy o una fecha después.' : '',
  );
  readonly endSummary = computed(() => {
    const { half_way, live_rewards } = this.editor.program()?.counts ?? {
      half_way: 0,
      live_rewards: 0,
    };
    const cards =
      half_way === 0
        ? 'No hay tarjetas a medias'
        : half_way === 1
          ? 'Hay 1 tarjeta a medias'
          : `Hay ${half_way} tarjetas a medias`;
    return live_rewards ? `${cards}. ${rewardsLeft(live_rewards)}.` : `${cards}.`;
  });
  protected readonly endDay = computed(() => {
    const day = this.editor.program()?.ends_on;
    return day ? formatDateOnlyUTC(day) : null;
  });
  /** The one before, while its rewards can still be claimed. */
  protected readonly previous = computed(() => {
    const [previous, store] = [this.editor.overview()?.previous, this.editor.store()];
    if (!previous?.live_rewards || !store) return null;
    const when = previous.ends_at
      ? ` terminó el ${formatStoreDate(previous.ends_at, store.timezone)}`
      : ' ya terminó';
    const where = this.editor.hasPastCards() ? ' Búscalos en Clientes › Tarjeta anterior.' : '';
    return `«${previous.name}»${when}. ${rewardsLeft(previous.live_rewards)}, que valen hasta su fecha.${where}`;
  });

  openEnd(): void {
    this.endControl.setValue(this.editor.program()?.ends_on ?? '');
    this.endOpen.set(true);
  }

  async confirmEnd(): Promise<void> {
    if (!this.endValue() || this.endError()) return;
    if (await this.editor.end(this.endValue())) this.endOpen.set(false);
  }
}
