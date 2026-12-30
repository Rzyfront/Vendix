import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';

import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import type { KdsDeliveryMode } from '../../../../../../../core/models/store-settings.interface';
import { ToggleComponent } from '../../../../../../../shared/components/toggle/toggle.component';
import { KitchenSettingsForm } from '../../../general/components/kitchen-settings-form/kitchen-settings-form.component';
import { OperationsSettingsForm } from '../../../general/components/operations-settings-form/operations-settings-form.component';
import { RestaurantSettingsForm } from '../../../general/components/restaurant-settings-form/restaurant-settings-form.component';
import { SettingChoiceComponent } from '../../components/setting-choice.component';
import { SettingLinkComponent } from '../../components/setting-link.component';
import { SettingRowComponent } from '../../components/setting-row.component';
import { SettingsGroupComponent } from '../../components/settings-group.component';
import { SettingsPageStateComponent } from '../../components/settings-page-state.component';
import { openGroupIds } from '../../settings-open-groups';
import { StoreSettingsDraft } from '../../store-settings-draft';

/** Industria › Restaurante: mesas, cocina, tickets y pantallas. */
@Component({
  selector: 'app-restaurant-industry-page',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    KitchenSettingsForm,
    NgTemplateOutlet,
    OperationsSettingsForm,
    RestaurantSettingsForm,
    SettingChoiceComponent,
    SettingLinkComponent,
    SettingRowComponent,
    ToggleComponent,
    SettingsGroupComponent,
    SettingsPageStateComponent,
  ],
  providers: [StoreSettingsDraft],
  host: { class: 'flex flex-col gap-4' },
  template: `
    <ng-template #delivery>
      <app-setting-row
        settingId="entrega-kds"
        [entry]="deliveryText().entry"
        [name]="deliveryText().name"
        [hint]="deliveryText().hint"
        layout="stacked"
      >
        <app-setting-choice
          [options]="deliveryModes"
          [value]="draft.restaurant().kds_delivery_mode ?? 'off'"
          [ariaLabel]="deliveryText().name"
          (changed)="draft.update('restaurant', { kds_delivery_mode: $event })"
        />
      </app-setting-row>
    </ng-template>
    @if (draft.loading() || draft.error()) {
      <app-settings-page-state [error]="draft.error()" (retry)="draft.load()" />
    } @else {
      @for (revision of [draft.revision()]; track revision) {
        @if (open().has('restaurante')) {
          <app-settings-group label="Mesas">
            <app-restaurant-settings-form
              [settings]="draft.restaurant()"
              (settingsChange)="draft.update('restaurant', $event)"
            />
          </app-settings-group>
        }
        @if (open().has('cocina')) {
          <app-settings-group label="Cocina">
            <app-kitchen-settings-form
              [settings]="draft.restaurant()"
              (settingsChange)="draft.update('restaurant', $event)"
            />
            @if (isPhysical() && canChangeSettings()) {
              <ng-container [ngTemplateOutlet]="delivery" />
            }
          </app-settings-group>
        }
        @if (open().has('tiempos-cocina')) {
          <app-settings-group label="Tickets" [titled]="false">
            <app-operations-settings-form
              [settings]="draft.operations()"
              (settingsChange)="draft.update('operations', $event)"
              only="closing"
            />
          </app-settings-group>
        }
        @if (open().has('pantallas-cocina')) {
          <app-settings-group label="Pantallas de cocina">
            @if (canChangeScreens()) {
              <app-setting-row
                settingId="voz-tienda"
                entry="voz-cocina"
                name="Usar voz en el KDS de esta tienda"
                hint="El tablero dice los cambios de los tickets"
              >
                <app-toggle
                  [checked]="draft.restaurant().kds_voice_enabled ?? false"
                  ariaLabel="Usar voz en el KDS de esta tienda"
                  (changed)="draft.update('restaurant', { kds_voice_enabled: $event })"
                />
              </app-setting-row>
            }
            @if (!isPhysical() && canChangeSettings()) {
              <ng-container [ngTemplateOutlet]="delivery" />
            }
            <app-setting-row
              settingId="esta-pantalla"
              entry="voz-cocina"
              name="Esta pantalla"
              hint="Vista, tamaño y voz de cada equipo"
            >
              <app-setting-link route="/admin/restaurant-ops/kds/configuracion" name="Esta pantalla" />
            </app-setting-row>
          </app-settings-group>
        }
      }
    }
  `,
})
export class RestaurantIndustryPage {
  protected readonly draft = inject(StoreSettingsDraft);
  protected readonly open = openGroupIds();
  private readonly auth = inject(AuthFacade);

  protected readonly deliveryModes: readonly { value: KdsDeliveryMode; label: string }[] = [
    { value: 'off', label: 'No' },
    { value: 'selected', label: 'Los que yo elija' },
    { value: 'all', label: 'Todos los físicos' },
  ];
  protected readonly canChangeSettings = computed(() =>
    this.auth.hasPermission('store:settings:update'),
  );
  protected readonly isPhysical = computed(
    () => this.draft.restaurant().kitchen_mode === 'physical',
  );
  /** Same rule as Comandas: only with screens, and who may change the store settings. */
  protected readonly canChangeScreens = computed(
    () => !this.isPhysical() && this.canChangeSettings(),
  );
  /**
   * QUI-1507 — una sola elección: con pantalla van al KDS; en papel, a la comanda.
   * QUI-1514 — en papel va en «Cocina»: «Pantallas de cocina» no abre sin pantalla.
   */
  protected readonly deliveryText = computed(() =>
    this.isPhysical()
      ? {
          entry: 'comanda-sin-preparar',
          name: 'Incluir en la comanda productos que no se preparan',
          hint: 'Como agua o gaseosa: salen al final, en «Para entregar»',
        }
      : {
          entry: 'voz-cocina',
          name: 'Enviar al KDS productos que no se preparan',
          hint: 'Como agua o gaseosa, para marcarlos «Entregar»',
        },
  );
}
