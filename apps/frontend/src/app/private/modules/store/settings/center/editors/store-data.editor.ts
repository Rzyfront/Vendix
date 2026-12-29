import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { FormControl, FormsModule, ReactiveFormsModule } from '@angular/forms';
import { toSignal } from '@angular/core/rxjs-interop';

import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { CurrencyService } from '../../../../../../services/currency.service';
import { DialogService } from '../../../../../../shared/components/dialog/dialog.service';
import { InputComponent } from '../../../../../../shared/components/input/input.component';
import { MultiSelectorComponent } from '../../../../../../shared/components/multi-selector/multi-selector.component';
import {
  INDUSTRY_METADATA,
  STORE_INDUSTRIES,
  type StoreIndustry,
} from '../../../../../../shared/constants/industry-modules.constant';
import {
  createStoreSlugFieldState,
  storeSlugAvailabilityValidator,
  storeSlugStatusOf,
} from '../../../../../../shared/utils/store-slug-availability.validator';
import {
  confirmStoreSlugChange,
  detectStoreSlugChange,
} from '../../../../../../shared/utils/store-slug-change-confirm';
import { STORE_SLUG_EDITOR_ROLES, storeSlugFormatValidator } from '../../../../../../shared/utils/store-slug.util';
import { StoreRntCardComponent } from '../../../../fiscal-operations/components/store-rnt-card.component';
import { StoreSettingsService } from '../../general/services/store-settings.service';
import type { SettingChoiceOption } from '../components/setting-choice.component';
import { SettingFieldsComponent } from '../components/setting-fields.component';
import { SettingRowComponent } from '../components/setting-row.component';
import { SettingsEditorComponent } from '../components/settings-editor.component';
import { SettingsGroupComponent } from '../components/settings-group.component';
import { SettingsEditorStore } from '../settings-editor.store';
import type { SettingField } from '../settings-fields';
import { openGroupIds } from '../settings-open-groups';
import { OrganizationUpgradeSetting } from './organization-upgrade.setting';

const SLUG = 'general.slug';
const INDUSTRIES = 'general.industries';
const ADDRESS = 'services.local_address';

const FALLBACK_CURRENCIES: readonly SettingChoiceOption[] = [
  { value: 'COP', label: 'Peso Colombiano (COP)' },
  { value: 'USD', label: 'Dólar Americano (USD)' },
  { value: 'EUR', label: 'Euro (EUR)' },
];

const TIMEZONES: readonly SettingChoiceOption[] = [
  'America/Bogota', 'America/Mexico_City', 'America/Lima', 'America/Santiago', 'America/Argentina/Buenos_Aires',
  'America/New_York', 'America/Chicago', 'America/Los_Angeles', 'Europe/Madrid', 'Europe/London',
].map((value) => ({ value, label: value }));

/** What each type of store takes out of the menu (`MenuFilterService`). */
const HIDDEN_BY_TYPE: Readonly<Record<string, string>> = {
  online: 'Quita del menú Punto de venta y Cajas',
  physical: 'Quita del menú Tienda en línea',
  popup: 'Quita del menú Tienda en línea',
  kiosko: 'Quita del menú Tienda en línea',
};

/** The options plus the saved value when it is none of them, so it never looks empty. */
function withCurrent(options: readonly SettingChoiceOption[], current: string): readonly SettingChoiceOption[] {
  return !current || options.some(({ value }) => value === current)
    ? options
    : [...options, { value: current, label: current }];
}

/** «Datos de la tienda»: who it is, how it sells and where it is. */
@Component({
  selector: 'app-store-data-editor',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [SettingsEditorStore],
  imports: [
    FormsModule,
    ReactiveFormsModule,
    InputComponent,
    MultiSelectorComponent,
    OrganizationUpgradeSetting,
    SettingFieldsComponent,
    SettingRowComponent,
    SettingsEditorComponent,
    SettingsGroupComponent,
    StoreRntCardComponent,
  ],
  template: `
    <app-settings-editor label="Datos de la tienda">
      <ng-template #rows>
        <app-setting-fields [fields]="nameFields" />
        <app-setting-row
          settingId="direccion-web"
          name="Dirección web"
          [hint]="slugHint()"
          [warning]="slugState.error() ?? ''"
          layout="field"
        >
          <div class="w-full" role="group" aria-labelledby="direccion-web-nombre">
            <app-input [formControl]="slug" placeholder="tienda-central" />
          </div>
        </app-setting-row>
        <app-setting-fields [fields]="typeFields" />
        <app-setting-row
          settingId="tipos-negocio"
          name="Tipos de negocio"
          hint="Deciden qué módulos ves"
          [warning]="industries().length ? '' : 'Elige al menos uno'"
          layout="field"
        >
          <div class="w-full" role="group" aria-labelledby="tipos-negocio-nombre">
            <app-multi-selector
              [options]="industryOptions"
              [ngModel]="industries()"
              (ngModelChange)="onIndustries($event)"
            />
          </div>
        </app-setting-row>
        <app-setting-fields [fields]="placeFields()" />
      </ng-template>
    </app-settings-editor>
    @if (openGroups().has('rnt')) {
      <app-settings-group class="mt-4" label="RNT (Registro Nacional de Turismo)" [titled]="false">
        <app-setting-row
          settingId="rnt"
          name="RNT (Registro Nacional de Turismo)"
          hint="Sale debajo del NIT en tickets y facturas"
          layout="field"
        >
          <app-store-rnt-card class="w-full" />
        </app-setting-row>
      </app-settings-group>
    }
    <app-organization-upgrade-setting />
  `,
})
export class StoreDataEditor {
  private readonly store = inject(SettingsEditorStore);
  private readonly auth = inject(AuthFacade);
  private readonly dialog = inject(DialogService);
  private readonly api = inject(StoreSettingsService);
  private readonly currencyApi = inject(CurrencyService);

  protected readonly openGroups = openGroupIds();
  protected readonly nameFields: readonly SettingField[] = [
    { kind: 'text', setting: 'nombre-tienda', path: 'general.name', fallback: '', placeholder: 'Mi Tienda' },
  ];
  protected readonly typeFields: readonly SettingField[] = [
    {
      kind: 'select', setting: 'tipo-tienda', path: 'general.store_type', fallback: 'physical',
      options: [
        { value: 'physical', label: 'Tienda Física' },
        { value: 'online', label: 'Tienda Online' },
        { value: 'hybrid', label: 'Híbrida (Física + Online)' },
        { value: 'popup', label: 'Tienda Pop-up' },
        { value: 'kiosko', label: 'Kiosco' },
      ],
      warning: ({ value, saved }) => {
        const hidden = HIDDEN_BY_TYPE[value('general.store_type', 'physical')] ?? '';
        return hidden === HIDDEN_BY_TYPE[saved('general.store_type', 'physical')] ? '' : hidden;
      },
    },
  ];
  private readonly currencies = signal(FALLBACK_CURRENCIES);
  protected readonly placeFields = computed<readonly SettingField[]>(() => [
    {
      kind: 'select', setting: 'moneda', path: 'general.currency',
      options: withCurrent(this.currencies(), this.store.value('general.currency', '')),
    },
    {
      kind: 'select', setting: 'zona-horaria', path: 'general.timezone', fallback: 'America/Bogota',
      options: withCurrent(TIMEZONES, this.store.value('general.timezone', '')),
    },
    // Absent means yes, as the booking page reads it.
    { kind: 'toggle', setting: 'servicio-domicilio', path: 'services.offer_home_service', fallback: true },
    { kind: 'text', setting: 'direccion-local', path: `${ADDRESS}.address_line1`, fallback: '', hint: 'Calle y número', placeholder: 'Calle 15 # 10-20' },
    {
      kind: 'text', setting: 'direccion-local', path: `${ADDRESS}.address_line2`, fallback: '',
      name: 'Detalles', hint: 'Barrio, edificio o local', placeholder: 'Edificio Centro, Local 102',
    },
    { kind: 'text', setting: 'direccion-local', path: `${ADDRESS}.city`, fallback: '', name: 'Ciudad', hint: '' },
    { kind: 'text', setting: 'direccion-local', path: `${ADDRESS}.state_province`, fallback: '', name: 'Departamento', hint: '' },
    { kind: 'text', setting: 'direccion-local', path: `${ADDRESS}.postal_code`, fallback: '', name: 'Código postal', hint: '' },
  ]);

  protected readonly industryOptions = STORE_INDUSTRIES.map((id) => ({
    value: id,
    label: INDUSTRY_METADATA[id].label,
  }));
  protected readonly industries = computed(() => {
    const saved = this.store.value<StoreIndustry[]>(INDUSTRIES, []);
    return saved.length || this.touchedIndustries() ? saved : (['retail'] as StoreIndustry[]);
  });
  private readonly touchedIndustries = signal(false);

  // ── Dirección web ──
  private readonly savedSlug = computed(() => this.store.stored()?.store_slug ?? '');
  private readonly canEditSlug = computed(
    () => this.auth.isOwner() || this.auth.isAdmin() || this.auth.hasAnyRole([...STORE_SLUG_EDITOR_ROLES]),
  );
  protected readonly slug = new FormControl('', {
    nonNullable: true,
    validators: [storeSlugFormatValidator(() => this.savedSlug())],
    asyncValidators: [
      storeSlugAvailabilityValidator((slug) => this.api.checkSlugAvailability(slug), {
        originalValue: () => this.savedSlug(),
      }),
    ],
  });
  protected readonly slugState = createStoreSlugFieldState(this.slug, () => this.savedSlug());
  protected readonly slugHint = computed(() => {
    if (!this.canEditSlug()) return 'Solo la cambia un administrador';
    if (this.slugState.pending()) return 'Verificando…';
    return this.slugState.available() ? 'Disponible' : 'El enlace de tu tienda';
  });
  private readonly typedSlug = toSignal(this.slug.valueChanges, { initialValue: '' });

  constructor() {
    void this.loadCurrencies();
    // The saved address on screen, also after discarding.
    effect(() => {
      this.store.revision();
      const saved = this.savedSlug();
      const editable = this.canEditSlug();
      untracked(() => {
        this.slug.reset(saved);
        if (editable) this.slug.enable();
        else this.slug.disable();
        this.touchedIndustries.set(false);
      });
    });
    effect(() => {
      const typed = this.typedSlug();
      this.slugState.pending();
      this.slugState.error();
      const saved = this.savedSlug();
      const loaded = this.store.stored() !== null;
      untracked(() => {
        if (!loaded) return;
        const change = this.slug.enabled ? detectStoreSlugChange(typed, saved) : null;
        this.store.set(SLUG, change?.to ?? saved, saved);
        // A store that never had one is not asked for it here.
        const absent = !saved && !typed;
        this.store.setValid('direccion-web', absent || storeSlugStatusOf(this.slug) === 'valid');
      });
    });
    this.store.confirmSave = async () => {
      const change = this.slug.enabled ? detectStoreSlugChange(this.slug.value, this.savedSlug()) : null;
      return !change || confirmStoreSlugChange(this.dialog, change);
    };
  }

  protected onIndustries(industries: (string | number)[]): void {
    this.touchedIndustries.set(true);
    this.store.set(INDUSTRIES, industries, ['retail']);
    this.store.setValid('tipos-negocio', industries.length > 0);
  }

  private async loadCurrencies(): Promise<void> {
    try {
      const active = await this.currencyApi.getActiveCurrencies();
      if (active.length) {
        this.currencies.set(active.map(({ code, name }) => ({ value: code, label: `${name} (${code})` })));
      }
    } catch (error) {
      console.error('[StoreDataEditor] currencies unavailable', error);
    }
  }
}
