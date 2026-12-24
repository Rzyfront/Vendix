import { ChangeDetectionStrategy, Component, computed, inject, linkedSignal } from '@angular/core';
import { FormsModule } from '@angular/forms';

import type { CarrierTariffMode } from '../../../../../../../core/models/store-settings.interface';
import { InputComponent } from '../../../../../../../shared/components/input/input.component';
import { DispatchSettingsForm } from '../../../general/components/dispatch-settings-form/dispatch-settings-form.component';
import { SettingChoiceComponent, type SettingChoiceOption } from '../../components/setting-choice.component';
import { SettingRowComponent } from '../../components/setting-row.component';
import { SettingsGroupComponent } from '../../components/settings-group.component';
import { SettingsPageStateComponent } from '../../components/settings-page-state.component';
import { openGroupIds } from '../../settings-open-groups';
import { StoreSettingsDraft } from '../../store-settings-draft';

/** The server takes up to 10 digits. */
const MAX_AMOUNT = 9_999_999_999;

/** Industria › Despachos: cómo se entrega un pedido y la tarifa del repartidor. */
@Component({
  selector: 'app-dispatch-industry-page',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    FormsModule,
    DispatchSettingsForm,
    InputComponent,
    SettingChoiceComponent,
    SettingRowComponent,
    SettingsGroupComponent,
    SettingsPageStateComponent,
  ],
  providers: [StoreSettingsDraft],
  host: { class: 'flex flex-col gap-4' },
  template: `
    @if (draft.loading() || draft.error()) {
      <app-settings-page-state [error]="draft.error()" (retry)="draft.load()" />
    } @else {
      @for (revision of [draft.revision()]; track revision) {
        @if (open().has('despachos')) {
          <app-settings-group label="Entrega de pedidos">
            <app-dispatch-settings-form
              [settings]="draft.dispatch()"
              (settingsChange)="draft.update('dispatch', $event)"
            />
          </app-settings-group>
        }
        @if (open().has('reparto')) {
          <app-settings-group label="Reparto">
            <app-setting-row
              settingId="tarifa-repartidor"
              name="Tarifa del repartidor"
              hint="Para quien no tiene una propia"
              layout="field"
            >
              <app-setting-choice
                ariaLabel="Tarifa del repartidor"
                [options]="modes"
                [value]="tariff().mode"
                (changed)="setMode($event)"
              />
            </app-setting-row>
            <app-setting-row
              settingId="tarifa-repartidor-monto"
              entry="tarifa-repartidor"
              name="Monto"
              [hint]="tariff().mode === 'per_route' ? 'Por ruta cerrada' : 'Por parada entregada'"
              [warning]="amountError()"
            >
              <div class="w-32" role="group" aria-labelledby="tarifa-repartidor-monto-nombre">
                <app-input [currency]="true" [ngModel]="typed()" (ngModelChange)="setAmount($event)" />
              </div>
            </app-setting-row>
          </app-settings-group>
        }
      }
    }
  `,
})
export class DispatchIndustryPage {
  protected readonly draft = inject(StoreSettingsDraft);
  protected readonly open = openGroupIds();

  protected readonly modes: readonly SettingChoiceOption<CarrierTariffMode>[] = [
    { value: 'per_stop', label: 'Por parada' },
    { value: 'per_route', label: 'Por ruta' },
  ];
  protected readonly tariff = computed(() => this.draft.carrier().default_tariff);
  /** What is on the field; the saved amount again after discarding. */
  protected readonly typed = linkedSignal<number, number>({
    source: () => this.draft.revision(),
    computation: () => Number(this.tariff().amount) || 0,
  });
  protected readonly amountError = computed(() =>
    this.typed() >= 0 && this.typed() <= MAX_AMOUNT ? '' : 'Escribe un monto válido',
  );

  protected setMode(mode: CarrierTariffMode): void {
    this.draft.update('carrier', { default_tariff: { ...this.tariff(), mode } });
  }

  /** Money travels as text with two decimals, never as a float. */
  protected setAmount(value: unknown): void {
    this.typed.set(Number(value) || 0);
    this.draft.setValid('tarifa-repartidor', !this.amountError());
    if (this.amountError()) return;
    this.draft.update('carrier', {
      default_tariff: { ...this.tariff(), amount: this.typed().toFixed(2) },
    });
  }
}
