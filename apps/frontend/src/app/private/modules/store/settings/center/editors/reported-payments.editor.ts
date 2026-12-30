import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';

import {
  type MultiSelectorOption,
  MultiSelectorComponent,
} from '../../../../../../shared/components/multi-selector/multi-selector.component';
import { ToggleComponent } from '../../../../../../shared/components/toggle/toggle.component';
import { roleLabel } from '../../../../../../shared/utils/role-label.util';
import { StoreRolesService } from '../../roles/services/store-roles.service';
import { SettingRowComponent } from '../components/setting-row.component';
import { SettingsEditorComponent } from '../components/settings-editor.component';
import { SettingsEditorStore } from '../settings-editor.store';

/** Lo mismo que entiende el servidor mientras no se guarde nada. */
const DEFAULT_ROLES = ['waiter'];
/** No atienden mesas ni órdenes. */
const NOT_STAFF: ReadonlySet<string> = new Set(['customer', 'super_admin']);

/** QUI-1519 · «Los meseros pueden avisar pagos» y qué roles. No da permiso de cobro. */
@Component({
  selector: 'app-reported-payments-editor',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  providers: [SettingsEditorStore],
  imports: [FormsModule, MultiSelectorComponent, SettingRowComponent, SettingsEditorComponent, ToggleComponent],
  template: `
    <app-settings-editor label="Avisos de pago">
      <ng-template #rows>
        <app-setting-row
          settingId="avisar-pagos"
          name="Los meseros pueden avisar pagos"
          hint="Envían el comprobante a caja. No cobran: caja registra el pago."
        >
          <app-toggle
            [checked]="enabled()"
            ariaLabel="Los meseros pueden avisar pagos"
            (toggled)="store.set('reported_payments.enabled', $event, false)"
          />
        </app-setting-row>
        @if (enabled()) {
          <app-setting-row
            settingId="roles-avisar-pagos"
            name="Quién puede avisar"
            hint="Los roles de tu equipo que verán «Avisar pago»."
            [warning]="roles().length ? '' : 'Elige al menos un rol'"
            layout="field"
          >
            <app-multi-selector
              class="block w-full"
              ariaLabel="Quién puede avisar pagos"
              placeholder="Elige los roles"
              [options]="options()"
              [ngModel]="roles()"
              (ngModelChange)="store.set('reported_payments.roles', $event, defaultRoles)"
            />
          </app-setting-row>
        }
      </ng-template>
    </app-settings-editor>
  `,
})
export class ReportedPaymentsEditor {
  protected readonly store = inject(SettingsEditorStore);

  protected readonly defaultRoles = DEFAULT_ROLES;
  protected readonly enabled = computed(() => this.store.value('reported_payments.enabled', false));
  protected readonly roles = computed(() => this.store.value<string[]>('reported_payments.roles', DEFAULT_ROLES));
  private readonly storeRoles = signal<readonly string[]>([]);
  /** Los de la tienda y los ya elegidos, aunque la lista no haya cargado. */
  protected readonly options = computed<MultiSelectorOption[]>(() =>
    [...new Set([...this.storeRoles(), ...DEFAULT_ROLES, ...this.roles()])]
      .map((name) => ({ value: name, label: roleLabel(name) }))
      .sort((a, b) => a.label.localeCompare(b.label, 'es')),
  );

  constructor() {
    effect(() => this.store.setValid('reported-payments-roles', !this.enabled() || this.roles().length > 0));
    inject(StoreRolesService)
      .listRoles()
      .pipe(takeUntilDestroyed(inject(DestroyRef)))
      .subscribe({
        next: (roles) => this.storeRoles.set(roles.map((role) => role.name).filter((name) => !NOT_STAFF.has(name))),
        // Quedan el de siempre y los ya elegidos.
        error: () => undefined,
      });
  }
}
