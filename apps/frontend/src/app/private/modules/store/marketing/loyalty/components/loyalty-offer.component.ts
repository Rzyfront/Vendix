import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';

import {
  AlertBannerComponent,
  ButtonComponent,
  ToastService,
  ToggleComponent,
} from '../../../../../../shared/components';
import { formatStoreDate } from '../../../../../../shared/utils/date.util';
import { LoyaltyEditorStore } from '../services/loyalty-editor.store';
import { LoyaltyPosterService, type LoyaltyPosterSize } from '../services/loyalty-poster.service';
import type { LoyaltyOption } from '../services/loyalty.service';

const OPTIONS: ReadonlyArray<{ key: LoyaltyOption; label: string; hint: string }> = [
  {
    key: 'offer_on_store_qr',
    label: 'QR de la tienda y de las mesas',
    hint: 'Aparece al abrir la carta',
  },
  {
    key: 'offer_after_checkout',
    label: 'Al terminar una compra en línea',
    hint: 'Junto al seguimiento del pedido',
  },
  {
    key: 'offer_own_qr',
    label: 'QR solo de fidelidad',
    hint: 'Para imprimir y poner en el mostrador',
  },
  {
    key: 'redeem_requires_card',
    label: 'Pedir la tarjeta para entregar el premio',
    hint: 'El cliente la muestra en su celular',
  },
];

/** «Dónde se ofrece»: each switch is saved on its own, and the QR to print. */
@Component({
  selector: 'app-loyalty-offer',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AlertBannerComponent, ButtonComponent, ToggleComponent],
  host: { class: 'block' },
  template: `
    @if (editor.settings(); as settings) {
      <section
        class="rounded-2xl border border-border bg-surface p-4 md:p-6"
        aria-labelledby="loyalty-offer"
      >
        <h2 id="loyalty-offer" class="text-base font-bold text-text-primary">Dónde se ofrece</h2>
        <div class="mt-2 divide-y divide-border">
          @for (option of options; track option.key) {
            <div class="flex min-h-11 items-center gap-4 py-3">
              <div class="min-w-0 flex-1">
                <p class="text-sm font-semibold text-text-primary">{{ option.label }}</p>
                <p class="text-xs text-text-secondary">{{ option.hint }}</p>
              </div>
              <app-toggle
                [ariaLabel]="option.label"
                [checked]="settings[option.key]"
                [disabled]="editor.busy()"
                (toggled)="editor.setOption(option.key, $event)"
              />
            </div>
          }
        </div>

        @if (settings.offer_own_qr) {
          <div class="mt-4 space-y-3 rounded-xl border border-border p-4" data-testid="loyalty-qr">
            @if (!settings.own_qr.current_url) {
              <p class="text-sm text-text-primary">
                Para tener el QR, tu tienda en línea necesita una dirección.
              </p>
            } @else {
              @if (settings.own_qr.outdated) {
                <app-alert-banner
                  variant="warning"
                  tone="token"
                  icon="alert-triangle"
                  heading="Vuelve a imprimir el QR"
                >
                  La dirección de tu tienda cambió y el QR impreso puede dejar de abrir.
                </app-alert-banner>
              }
              <p class="break-all text-sm text-text-primary">{{ settings.own_qr.current_url }}</p>
              @if (printed(); as day) {
                <p class="text-xs text-text-secondary">Último QR: {{ day }}</p>
              }
              @if (editor.isDraft()) {
                <p class="text-sm text-text-secondary">Activa la tarjeta para imprimir el QR.</p>
              } @else {
                <div class="flex flex-wrap gap-2">
                  <app-button
                    variant="outline"
                    [disabled]="editor.busy() || printing()"
                    (clicked)="print('a4')"
                  >
                    Imprimir A4
                  </app-button>
                  <app-button
                    variant="outline"
                    [disabled]="editor.busy() || printing()"
                    (clicked)="print('half_letter')"
                  >
                    Imprimir media carta
                  </app-button>
                </div>
              }
            }
          </div>
        }
      </section>
    }
  `,
})
export class LoyaltyOfferComponent {
  protected readonly editor = inject(LoyaltyEditorStore);
  private readonly poster = inject(LoyaltyPosterService);
  private readonly toast = inject(ToastService);

  protected readonly options = OPTIONS;
  protected readonly printing = signal(false);
  protected readonly printed = computed(() => {
    const at = this.editor.settings()?.own_qr.generated_at;
    const store = this.editor.store();
    return at && store ? formatStoreDate(at, store.timezone) : null;
  });

  /** It prints what is saved, not what is being written. */
  async print(size: LoyaltyPosterSize): Promise<void> {
    const [program, store] = [this.editor.program(), this.editor.store()];
    if (!program || !store || this.printing()) return;
    this.printing.set(true);
    try {
      const qr = await this.editor.ownQr();
      if (!qr) return;
      await this.poster.print(
        {
          store_name: store.name,
          logo_url: store.logo_url,
          design: program.design,
          stamps_required: program.rules.stamps_required,
          reward: program.reward_label,
          qr,
        },
        size,
      );
    } catch {
      this.toast.error('No se pudo abrir la impresión. Inténtalo de nuevo.');
    } finally {
      this.printing.set(false);
    }
  }
}
