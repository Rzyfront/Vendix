import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';

import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { InputComponent, type InputType } from '../../../../../../shared/components/input/input.component';
import { MultiSelectorComponent } from '../../../../../../shared/components/multi-selector/multi-selector.component';
import { ScrollableTabsComponent } from '../../../../../../shared/components/scrollable-tabs/scrollable-tabs.component';
import {
  SelectorComponent,
  type SelectorOption,
} from '../../../../../../shared/components/selector/selector.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { ToggleComponent } from '../../../../../../shared/components/toggle/toggle.component';
import { EcommerceService } from '../../../ecommerce/services/ecommerce.service';
import { crossSellProductOptions$ } from '../../../ecommerce/utils/cross-sell-product-options.util';
import { CategoriesService } from '../../../products/services/categories.service';
import { ProductService } from '../../../products/services/product.service';
import { StoreSettingsService } from '../../general/services/store-settings.service';
import { SettingRowComponent } from '../components/setting-row.component';
import { SettingsGroupComponent } from '../components/settings-group.component';
import {
  type RuleErrors,
  type RuleKey,
  type RuleKeyOf,
  type Rules,
  readRules,
  ruleErrors,
  rulesDiffer,
  rulesPayload,
  settle,
} from '../ecommerce-rules';
import { ECOMMERCE, type SettingsGroupDef } from '../settings-catalog';
import { SettingsDraftService } from '../settings-draft.service';
import { settingsTabRoute } from '../settings-link';
import { SettingsSectionPage } from './settings-section.page';

type Control =
  | { readonly type: 'toggle'; readonly key: RuleKeyOf<boolean> }
  | { readonly type: 'number'; readonly key: RuleKeyOf<number | null> }
  | { readonly type: 'text'; readonly key: RuleKeyOf<string>; readonly input?: InputType; readonly max: number }
  | { readonly type: 'select'; readonly key: 'general.currency' | 'general.locale' | 'general.timezone' }
  | { readonly type: 'list'; readonly key: RuleKeyOf<readonly number[]> }
  | { readonly type: 'confirm' };

/** Row that only makes sense while its setting is on (or off). */
interface Detail {
  readonly id: string;
  readonly name: string;
  readonly hint?: string;
  readonly control: Control;
  readonly showIf: (stored: Rules, draft: Rules) => boolean;
}

/** Control of each setting of the catalog, by its id. */
const CONTROLS: Readonly<Record<string, Control>> = {
  'tienda-publicada': { type: 'toggle', key: 'general.store_available' },
  'moneda-linea': { type: 'select', key: 'general.currency' },
  'idioma-linea': { type: 'select', key: 'general.locale' },
  'zona-linea': { type: 'select', key: 'general.timezone' },
  'compra-registro': { type: 'toggle', key: 'checkout.require_registration' },
  'reservas-invitado': { type: 'toggle', key: 'checkout.allow_guest_booking' },
  'pedido-whatsapp': { type: 'toggle', key: 'checkout.whatsapp_checkout' },
  'soporte-pago': { type: 'toggle', key: 'checkout.require_payment_receipt' },
  'maximo-producto': { type: 'number', key: 'cart.max_quantity_per_item' },
  'vencimiento-carrito': { type: 'number', key: 'cart.cart_expiration_hours' },
  'impuestos-carrito': { type: 'toggle', key: 'checkout.show_tax_breakdown' },
  sugerencias: { type: 'toggle', key: 'checkout.cross_sell.enabled' },
  'productos-agotados': { type: 'toggle', key: 'catalog.show_out_of_stock' },
  'variantes-linea': { type: 'toggle', key: 'catalog.show_variants' },
  resenas: { type: 'toggle', key: 'catalog.allow_reviews' },
  'productos-relacionados': { type: 'toggle', key: 'catalog.show_related_products' },
  'presentacion-linea': { type: 'toggle', key: 'catalog.enable_sale_unit_selector' },
  'preparacion-linea': { type: 'toggle', key: 'catalog.show_preparation_time' },
  'productos-pagina': { type: 'number', key: 'catalog.products_per_page' },
  'filtros-linea': { type: 'toggle', key: 'catalog.enable_filters' },
  'filtros-rapidos': { type: 'toggle', key: 'catalog.enable_quick_filters' },
  'ocultar-tiempo': { type: 'toggle', key: 'orders.hide_prep_eta' },
  'ocultar-avance': { type: 'toggle', key: 'orders.hide_tracking_progress' },
};

const whatsappOn = (_: Rules, draft: Rules): boolean => draft['checkout.whatsapp_checkout'];
const suggestionsOn = (_: Rules, draft: Rules): boolean => draft['checkout.cross_sell.enabled'];

const DETAILS: Readonly<Record<string, readonly Detail[]>> = {
  'tienda-publicada': [
    {
      id: 'mensaje-cierre', name: 'Mensaje de cierre', hint: 'Vacío muestra tu horario',
      control: { type: 'text', key: 'general.unavailable_message', max: 280 },
      showIf: (_, draft) => !draft['general.store_available'],
    },
  ],
  'pedido-whatsapp': [
    {
      id: 'numero-whatsapp', name: 'Número de WhatsApp',
      control: { type: 'text', key: 'checkout.whatsapp_number', input: 'tel', max: 30 }, showIf: whatsappOn,
    },
    {
      id: 'confirmar-whatsapp', name: 'Confirma el número', control: { type: 'confirm' },
      showIf: (stored, draft) =>
        whatsappOn(stored, draft) && stored['checkout.whatsapp_number'] !== draft['checkout.whatsapp_number'],
    },
  ],
  sugerencias: [
    {
      id: 'sugerencias-titulo', name: 'Título del paso',
      control: { type: 'text', key: 'checkout.cross_sell.title', max: 80 }, showIf: suggestionsOn,
    },
    {
      id: 'sugerencias-maximo', name: 'Máximo de productos', hint: 'De 1 a 12',
      control: { type: 'number', key: 'checkout.cross_sell.max_items' }, showIf: suggestionsOn,
    },
    {
      id: 'sugerencias-categorias', name: 'Categorías a sugerir', hint: 'De ahí salen los productos',
      control: { type: 'list', key: 'checkout.cross_sell.category_ids' }, showIf: suggestionsOn,
    },
    {
      id: 'sugerencias-productos', name: 'Productos puntuales', hint: 'Salen primero',
      control: { type: 'list', key: 'checkout.cross_sell.product_ids' }, showIf: suggestionsOn,
    },
  ],
};

const COLOMBIA: Readonly<Record<'general.currency' | 'general.locale' | 'general.timezone', SelectorOption>> = {
  'general.currency': { value: 'COP', label: 'Peso Colombiano (COP)' },
  'general.locale': { value: 'es-CO', label: 'Español (Colombia)' },
  'general.timezone': { value: 'America/Bogota', label: 'Bogotá (UTC-5)' },
};

/**
 * QUI-1228 (P3) · «Comercio electrónico»: the operating rules every sales app of
 * the store shares, over the same data as Tienda en línea. Booking, Service
 * page, Product page and the landing sell through the same cart and checkout,
 * so they already follow them. Nothing visual is edited here.
 */
@Component({
  selector: 'app-ecommerce-rules-page',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    NgTemplateOutlet,
    FormsModule,
    RouterLink,
    ButtonComponent,
    IconComponent,
    InputComponent,
    MultiSelectorComponent,
    ScrollableTabsComponent,
    SelectorComponent,
    SettingRowComponent,
    SettingsGroupComponent,
    ToggleComponent,
  ],
  template: `
    <div class="flex flex-col gap-4">
      @if (groups().length > 1) {
        <app-scrollable-tabs
          [tabs]="groups()"
          [activeTab]="group()?.id ?? ''"
          panelId="settings-group-panel"
          ariaLabel="Ajustes de la sección"
          (tabChange)="openTab($event)"
        />
      }
      @if (group(); as group) {
        <app-settings-group
          id="settings-group-panel"
          [attr.role]="groups().length > 1 ? 'tabpanel' : null"
          [attr.aria-labelledby]="groups().length > 1 ? 'settings-group-panel-tab-' + group.id : null"
          [label]="group.label"
          [titled]="groups().length === 1 && group.settings.length > 1"
        >
          @switch (stateOf(group)) {
            @case ('loading') {
              <p class="px-4 py-6 text-sm text-text-secondary" role="status">Cargando…</p>
            }
            @case ('error') {
              <div class="flex items-center justify-between gap-4 px-4 py-3" role="alert">
                <p class="text-sm text-text-primary">No se pudieron cargar los ajustes</p>
                <app-button variant="outline" (clicked)="load(group)">Reintentar</app-button>
              </div>
            }
            @default {
              @for (setting of group.settings; track setting.id) {
                @if (controls[setting.id]; as control) {
                  <app-setting-row
                    [settingId]="setting.id"
                    [name]="setting.name"
                    [hint]="setting.hint"
                    [layout]="isWide(control) ? 'field' : 'inline'"
                  >
                    <ng-container
                      [ngTemplateOutlet]="field"
                      [ngTemplateOutletContext]="{ $implicit: control, id: setting.id, name: setting.name }"
                    />
                  </app-setting-row>
                  @for (detail of detailsOf(setting.id); track detail.id) {
                    <app-setting-row
                      [settingId]="detail.id"
                      [name]="detail.name"
                      [hint]="detail.hint ?? ''"
                      [warning]="detail.control.type === 'list' ? (errorOf(detail.control.key) ?? '') : ''"
                      [layout]="isWide(detail.control) ? 'field' : 'inline'"
                    >
                      <ng-container
                        [ngTemplateOutlet]="field"
                        [ngTemplateOutletContext]="{ $implicit: detail.control, id: detail.id, name: detail.name }"
                      />
                    </app-setting-row>
                  }
                } @else {
                  <app-setting-row [settingId]="setting.id" [name]="setting.name" [hint]="setting.hint">
                    @if (group.id === 'adiciones' && additions()?.enabled) {
                      <app-toggle
                        [ariaLabel]="setting.name"
                        [checked]="additions()!.online"
                        (changed)="setAdditionsOnline($event)"
                      />
                    } @else {
                      <a
                        class="inline-flex h-10 items-center gap-1 rounded-xl px-3 text-sm font-semibold text-primary-on-tint transition-colors hover:bg-primary/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary"
                        [routerLink]="group.id === 'adiciones' ? additionsRoute : group.route"
                        [fragment]="group.id === 'adiciones' ? undefined : group.fragment"
                        [attr.aria-label]="'Abrir ' + setting.name"
                      >
                        Abrir
                        <app-icon name="chevron-right" [size]="16" />
                      </a>
                    }
                  </app-setting-row>
                }
              }
            }
          }
        </app-settings-group>
      }
    </div>

    <ng-template #field let-control let-id="id" let-name="name">
      @switch (control.type) {
        @case ('toggle') {
          <app-toggle
            [ariaLabel]="name"
            [checked]="value(control.key) === true"
            (changed)="set(control.key, $event)"
          />
        }
        @case ('number') {
          <div class="w-28" role="group" [attr.aria-labelledby]="id + '-nombre'">
            <app-input
              type="number"
              inputMode="numeric"
              [ngModel]="numberText(control.key)"
              (ngModelChange)="setNumber(control.key, $event)"
              [error]="errorOf(control.key)"
            />
          </div>
        }
        @case ('select') {
          <div class="w-full" role="group" [attr.aria-labelledby]="id + '-nombre'">
            <app-selector
              [options]="zoneOptions(control.key)"
              [ngModel]="value(control.key)"
              (ngModelChange)="set(control.key, $event)"
            />
          </div>
        }
        @case ('list') {
          <div class="w-full" role="group" [attr.aria-labelledby]="id + '-nombre'">
            <app-multi-selector
              placeholder="Elegir"
              [options]="
                control.key === 'checkout.cross_sell.category_ids' ? categoryOptions() : productOptions()
              "
              [ngModel]="value(control.key)"
              (ngModelChange)="set(control.key, $event)"
            />
          </div>
        }
        @case ('confirm') {
          <div class="w-full" role="group" [attr.aria-labelledby]="id + '-nombre'">
            <app-input
              type="tel"
              [ngModel]="whatsappConfirm()"
              (ngModelChange)="whatsappConfirm.set($event)"
              [error]="errors().whatsapp_confirm"
            />
          </div>
        }
        @default {
          <div class="w-full" role="group" [attr.aria-labelledby]="id + '-nombre'">
            <app-input
              [type]="control.input ?? 'text'"
              [maxlength]="control.max"
              [ngModel]="value(control.key)"
              (ngModelChange)="set(control.key, $event)"
              [error]="errorOf(control.key)"
            />
          </div>
        }
      }
    </ng-template>
  `,
})
export class EcommerceRulesPage extends SettingsSectionPage {
  private readonly ecommerce = inject(EcommerceService);
  private readonly storeSettings = inject(StoreSettingsService);
  private readonly products = inject(ProductService);
  private readonly categories = inject(CategoriesService);
  private readonly toast = inject(ToastService);

  protected readonly controls = CONTROLS;
  /** Here every group is a tab of its own. */
  protected readonly group = computed(() => this.tab()?.groups[0]);

  private readonly stored = signal<Rules | null>(null);
  private readonly draft = signal<Rules | null>(null);
  private readonly rulesFailed = signal(false);
  protected readonly whatsappConfirm = signal('');

  /** «Adiciones» is switched on in Ventas y POS: the online switch depends on it. */
  protected readonly additionsRoute = settingsTabRoute('ventas', 'pedidos-programados');
  private readonly storedAdditions = signal<{ enabled: boolean; online: boolean } | null>(null);
  protected readonly additions = signal<{ enabled: boolean; online: boolean } | null>(null);
  private readonly additionsFailed = signal(false);

  protected readonly categoryOptions = signal<SelectorOption[]>([]);
  protected readonly productOptions = signal<SelectorOption[]>([]);

  private readonly saving = signal(false);
  private readonly rulesDirty = computed(() => {
    const stored = this.stored();
    const draft = this.draft();
    return !!stored && !!draft && rulesDiffer(stored, draft);
  });
  private readonly additionsDirty = computed(
    () => this.additions()?.online !== this.storedAdditions()?.online,
  );
  protected readonly errors = computed<RuleErrors>(() => {
    const stored = this.stored();
    const draft = this.draft();
    return stored && draft ? ruleErrors(stored, draft, this.whatsappConfirm()) : {};
  });

  // As booleans, so a refreshed menu does not load again over unsaved changes.
  private readonly needsRules = computed(() => this.groups().some((group) => group.menu === ECOMMERCE));
  private readonly needsAdditions = computed(() => this.groups().some((group) => group.id === 'adiciones'));
  private readonly needsSuggestions = computed(() => this.draft()?.['checkout.cross_sell.enabled'] === true);
  private suggestionsLoaded = false;

  constructor() {
    super();
    inject(SettingsDraftService).register({
      dirty: computed(() => this.rulesDirty() || this.additionsDirty()),
      saving: this.saving,
      valid: computed(() => Object.keys(this.errors()).length === 0),
      save: () => this.save(),
      discard: () => this.discard(),
    });
    effect(() => {
      if (this.needsRules()) untracked(() => void this.loadRules());
    });
    effect(() => {
      if (this.needsAdditions()) untracked(() => void this.loadAdditions());
    });
    effect(() => {
      if (this.needsSuggestions()) untracked(() => this.loadSuggestions());
    });
  }

  protected stateOf(group: SettingsGroupDef): 'loading' | 'error' | 'ready' {
    if (group.menu === ECOMMERCE) {
      return this.draft() ? 'ready' : this.rulesFailed() ? 'error' : 'loading';
    }
    if (group.id === 'adiciones') {
      return this.additions() ? 'ready' : this.additionsFailed() ? 'error' : 'loading';
    }
    return 'ready';
  }

  protected load(group: SettingsGroupDef): void {
    void (group.id === 'adiciones' ? this.loadAdditions() : this.loadRules());
  }

  protected detailsOf(settingId: string): readonly Detail[] {
    const stored = this.stored();
    const draft = this.draft();
    if (!stored || !draft) return [];
    return (DETAILS[settingId] ?? []).filter((detail) => detail.showIf(stored, draft));
  }

  protected isWide(control: Control): boolean {
    return control.type !== 'toggle' && control.type !== 'number';
  }

  protected value(key: RuleKey): Rules[RuleKey] | undefined {
    return this.draft()?.[key];
  }

  /** As text: the shared input shows the number 0 as empty. */
  protected numberText(key: RuleKeyOf<number | null>): string {
    return String(this.value(key) ?? '');
  }

  protected errorOf(key: RuleKey): string | undefined {
    return this.errors()[key];
  }

  protected set<K extends RuleKey>(key: K, value: Rules[K]): void {
    this.draft.update((draft) => draft && { ...draft, [key]: value });
  }

  /** The input gives text; empty is «no number», which cannot be saved. */
  protected setNumber(key: RuleKeyOf<number | null>, value: string | number | null): void {
    this.set(key, value === null || value === '' ? null : Number(value));
  }

  protected setAdditionsOnline(online: boolean): void {
    this.additions.update((additions) => additions && { ...additions, online });
  }

  /** Colombia, plus the saved value when it is another one. */
  protected zoneOptions(key: keyof typeof COLOMBIA): SelectorOption[] {
    const saved = this.stored()?.[key];
    const colombia = COLOMBIA[key];
    return saved && saved !== colombia.value ? [colombia, { value: saved, label: saved }] : [colombia];
  }

  private async loadRules(): Promise<void> {
    this.rulesFailed.set(false);
    try {
      const { config } = await firstValueFrom(this.ecommerce.getSettings());
      const rules = readRules(config);
      this.stored.set(rules);
      this.draft.set(rules);
    } catch {
      this.rulesFailed.set(true);
    }
  }

  private async loadAdditions(): Promise<void> {
    this.additionsFailed.set(false);
    try {
      const { data } = await firstValueFrom(this.storeSettings.getSettings({ forceRefresh: true }));
      const additions = {
        enabled: data?.product_options?.enabled === true,
        online: data?.product_options?.allow_online !== false,
      };
      this.storedAdditions.set(additions);
      this.additions.set(additions);
    } catch {
      this.additionsFailed.set(true);
    }
  }

  private loadSuggestions(): void {
    if (this.suggestionsLoaded) return;
    this.suggestionsLoaded = true;
    this.categories.getAllCategories().subscribe({
      next: (categories) =>
        this.categoryOptions.set(categories.map(({ id, name }) => ({ value: id, label: name }))),
      error: () => this.categoryOptions.set([]),
    });
    crossSellProductOptions$(
      this.products,
      this.stored()?.['checkout.cross_sell.product_ids'] ?? [],
    ).subscribe((options) => this.productOptions.set(options));
  }

  private async save(): Promise<boolean> {
    const stored = this.stored();
    const draft = this.draft();
    const additions = this.additions();
    const withAdditions = this.additionsDirty();
    this.saving.set(true);
    try {
      if (stored && draft && this.rulesDirty()) {
        await firstValueFrom(this.ecommerce.updateRules(rulesPayload(stored, draft)));
        const saved = settle(stored, draft);
        this.stored.set(saved);
        // Unless something else was changed meanwhile.
        this.draft.update((current) => (current === draft ? saved : current));
        this.whatsappConfirm.set('');
      }
      if (additions && withAdditions) {
        // Merged by key on the server; this save shows its own notice.
        await firstValueFrom(
          this.storeSettings.saveSettingsNow({
            product_options: { enabled: additions.enabled, allow_online: additions.online },
          }),
        );
        this.storedAdditions.set(additions);
      } else {
        this.toast.success('Ajustes guardados');
      }
      return true;
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
      return false;
    } finally {
      this.saving.set(false);
    }
  }

  private discard(): void {
    this.draft.set(this.stored());
    this.whatsappConfirm.set('');
    this.additions.set(this.storedAdditions());
  }
}
