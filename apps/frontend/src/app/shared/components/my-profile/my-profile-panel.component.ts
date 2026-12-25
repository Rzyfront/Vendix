import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  signal,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { firstValueFrom } from 'rxjs';

import { MenuFilterService } from '../../../core/services/menu-filter.service';
import { PanelOrderService } from '../../../core/services/panel-order.service';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import {
  appliedPanelHidden,
  changePanelOrder,
  movePanelKey,
  orderMenuItems,
  panelEntryKey,
  panelOfMenu,
  resolvePanelOrder,
  savedPanelHidden,
  savedPanelOrder,
} from '../../../core/utils/panel-order.util';
import { parseApiError } from '../../../core/utils/parse-api-error';
import { APP_MODULES } from '../../constants/app-modules.constant';
import { PANEL_MODULE_DESCRIPTIONS } from '../../constants/panel-catalog.constant';
import {
  OWNER_KEPT_ENTRIES,
  PANEL_ENTRY_SWITCHES,
  type PanelOrder,
} from '../../constants/panel-order';
import { ButtonComponent } from '../button/button.component';
import { IconComponent } from '../icon/icon.component';
import type { PanelCard, PanelCardMove, PanelCardToggle } from '../panel-ui-modules-editor/panel-cards.model';
import { PanelCardsComponent } from '../panel-ui-modules-editor/panel-cards.component';
import { SpinnerComponent } from '../spinner/spinner.component';
import type { MenuItem } from '../sidebar/sidebar.component';
import { ToastService } from '../toast/toast.service';

const NOTHING_HIDDEN: PanelOrder = { modules: [], submodules: {} };

const ORGANIZATION_DESCRIPTIONS: Readonly<Record<string, string | undefined>> = Object.fromEntries(
  APP_MODULES.ORG_ADMIN.map((module) => [module.key, module.description]),
);

const sameOrder = (a: PanelOrder, b: PanelOrder): boolean => {
  const flat = ({ modules, submodules }: PanelOrder) =>
    JSON.stringify([
      [...modules].sort(),
      Object.entries(submodules)
        .filter(([, keys]) => keys.length)
        .map(([key, keys]) => [key, [...keys].sort()])
        .sort(([left], [right]) => (left < right ? -1 : 1)),
    ]);
  return flat(a) === flat(b);
};

/**
 * «Mi panel» (QUI-1392): each person sorts their own menu and hides what they
 * do not use. The cards are their real menu (`availableTree$`), so nothing the
 * business, a permission or the plan closed ever shows here. Hiding is kept
 * apart from `panel_ui` and only subtracts.
 */
@Component({
  selector: 'app-my-profile-panel',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ButtonComponent, IconComponent, PanelCardsComponent, SpinnerComponent],
  host: { class: 'block' },
  template: `
    @if (cards().length) {
      <div [inert]="saving()">
        <app-panel-cards
          preview
          [cards]="cards()"
          [sortable]="hasOrder"
          (toggled)="onToggle($event)"
          (moved)="onMove($event)"
        >
          <div slot="actions" class="flex flex-wrap items-center gap-1">
            @if (hasOrder) {
              <app-button
                variant="ghost"
                size="sm"
                data-testid="business-order"
                [disabled]="followsBusiness()"
                (clicked)="nextOrder.set(null)"
              >
                <app-icon slot="icon" name="rotate-ccw" [size]="16" />
                Volver al orden del negocio
              </app-button>
            }
            <app-button
              variant="ghost"
              size="sm"
              data-testid="show-all"
              [disabled]="!hidesSomething()"
              (clicked)="nextHidden.set(nothingHidden)"
            >
              <app-icon slot="icon" name="eye" [size]="16" />
              Mostrar todo
            </app-button>
          </div>
        </app-panel-cards>
      </div>

      <div
        class="sticky bottom-0 z-10 mt-4 flex flex-wrap items-center justify-end gap-2 rounded-2xl border border-border bg-surface p-3 shadow-sm"
      >
        @if (hasUnsavedChanges()) {
          <app-button variant="outline" [disabled]="saving()" (clicked)="discard()">Descartar</app-button>
        }
        <app-button
          variant="primary"
          data-testid="save-panel"
          [loading]="saving()"
          [disabled]="saving() || !hasUnsavedChanges()"
          (clicked)="save()"
        >
          Guardar cambios
        </app-button>
      </div>
    } @else if (available()) {
      <p class="p-10 text-center text-sm text-text-secondary" role="status">
        Todavía no tienes módulos. Pídele a un administrador que te active los que necesitas.
      </p>
    } @else {
      <div class="flex justify-center p-10"><app-spinner size="md" /></div>
    }
  `,
})
export class MyProfilePanelComponent {
  private readonly auth = inject(AuthFacade);
  private readonly menuFilter = inject(MenuFilterService);
  private readonly panelOrder = inject(PanelOrderService);
  private readonly toast = inject(ToastService);

  /** Menu of the panel the person is in, as the sidebar registered it. */
  private readonly tree = this.menuFilter.currentMenuTree();
  private readonly panel = panelOfMenu(this.tree);
  /** Only the store panel has an order. */
  protected readonly hasOrder = this.panel === 'STORE_ADMIN';
  protected readonly nothingHidden = NOTHING_HIDDEN;

  /** `undefined` until the menu is known. */
  protected readonly available = toSignal<MenuItem[]>(this.menuFilter.availableTree$(this.tree));

  private readonly config = computed(() => this.auth.userSettings()?.config);
  private readonly savedOrder = computed(() => changePanelOrder(savedPanelOrder(this.config())));
  private readonly savedHidden = computed(() => savedPanelHidden(this.config(), this.panel));

  /** `undefined` = nobody touched it; `null` = follow the business. */
  protected readonly nextOrder = signal<PanelOrder | null | undefined>(undefined);
  protected readonly nextHidden = signal<PanelOrder | undefined>(undefined);
  protected readonly saving = signal(false);

  private readonly ownOrder = computed(() => {
    const next = this.nextOrder();
    return next === undefined ? this.savedOrder() : (next ?? NOTHING_HIDDEN);
  });
  private readonly hidden = computed(() => this.nextHidden() ?? this.savedHidden());
  /** The same as the menu, that shows whole when everything in it was hidden. */
  private readonly applied = computed(() =>
    appliedPanelHidden(this.available() ?? [], this.hidden(), !!this.auth.isOwner()),
  );
  private readonly order = computed(() =>
    resolvePanelOrder(this.ownOrder(), savedPanelOrder(this.auth.storeSettings())),
  );

  protected readonly followsBusiness = computed(() => isEmpty(this.ownOrder()));
  protected readonly hidesSomething = computed(() => !isEmpty(this.hidden()));

  private readonly orderDirty = computed(
    () => this.nextOrder() !== undefined && JSON.stringify(this.ownOrder()) !== JSON.stringify(this.savedOrder()),
  );
  private readonly hiddenDirty = computed(() => !sameOrder(this.hidden(), this.savedHidden()));

  /** New modules are marked while this visit lasts; seeing them is enough. */
  private readonly newKeys: ReadonlySet<string>;

  /** Entries with a key, in the order being edited. */
  private readonly items = computed(() => {
    const items = (this.available() ?? []).filter((item) => panelEntryKey(item));
    return this.hasOrder ? orderMenuItems(items, this.order()) : items;
  });

  protected readonly cards = computed<PanelCard[]>(() => {
    const kept: readonly string[] = this.auth.isOwner() ? OWNER_KEPT_ENTRIES[this.panel] : [];
    const { modules, submodules } = this.applied();
    const cards = this.items().map((item): PanelCard => {
      const key = panelEntryKey(item)!;
      const on = !modules.includes(key) || kept.includes(key);
      const children = (item.children ?? []).flatMap((child): PanelCard[] => {
        const childKey = panelEntryKey(child);
        if (!childKey) return [];
        const locked = kept.includes(childKey);
        return [
          {
            ...this.describe(child, childKey),
            on: on && (locked || !submodules[key]?.includes(childKey)),
            locked,
            note: locked ? 'Siempre visible' : undefined,
          },
        ];
      });
      const locked = kept.includes(key);
      return {
        ...this.describe(item, key),
        description:
          (this.hasOrder ? PANEL_MODULE_DESCRIPTIONS[key] : ORGANIZATION_DESCRIPTIONS[key]) ?? '',
        on: on && (!children.length || children.some((child) => child.on)),
        locked,
        note: locked ? 'Siempre visible' : undefined,
        children,
      };
    });

    // Nobody is left without a menu: the last thing in sight cannot be hidden.
    const visible = cards.filter((card) => card.on);
    if (visible.length !== 1) return cards;
    const last = (card: PanelCard): PanelCard => ({ ...card, locked: true, note: card.note ?? 'Debe quedar uno' });
    return cards.map((card) => {
      if (card !== visible[0]) return card;
      const only = card.children.filter((child) => child.on).length === 1;
      return last({ ...card, children: card.children.map((child) => (only && child.on ? last(child) : child)) });
    });
  });

  constructor() {
    const fresh = this.config()?.new_keys?.[this.panel];
    this.newKeys = new Set<string>(Array.isArray(fresh) ? fresh : []);
    if (this.newKeys.size) this.auth.markPanelUiSeen([...this.newKeys], this.panel);
  }

  hasUnsavedChanges(): boolean {
    return this.orderDirty() || this.hiddenDirty();
  }

  private describe(item: MenuItem, key: string) {
    const switches = PANEL_ENTRY_SWITCHES[this.panel][key] ?? [key];
    return {
      key,
      label: item.label,
      icon: item.icon,
      hasSwitch: true,
      isNew: switches.some((panelKey) => this.newKeys.has(panelKey)),
      children: [],
    };
  }

  protected onToggle({ path: [moduleKey, childKey], on }: PanelCardToggle): void {
    const module = this.cards().find((card) => card.key === moduleKey);
    if (!module) return;
    const { modules, submodules } = this.applied();
    const inView = module.children.map((child) => child.key);
    // What this menu does not show today keeps the choice it had.
    const outOfView = (submodules[moduleKey] ?? []).filter((key) => !inView.includes(key));

    let hiddenChildren: string[] = [];
    let moduleOn = on;
    if (childKey) {
      hiddenChildren = module.children
        .filter((child) => (child.key === childKey ? !on : !child.on))
        .map((child) => child.key);
      // Without its last submodule the module goes too, and comes back whole.
      moduleOn = hiddenChildren.length < inView.length;
      if (!moduleOn) hiddenChildren = [];
    }
    this.nextHidden.set({
      modules: [...modules.filter((key) => key !== moduleKey), ...(moduleOn ? [] : [moduleKey])],
      submodules: { ...submodules, [moduleKey]: [...outOfView, ...hiddenChildren] },
    });
  }

  protected onMove({ module, key, index }: PanelCardMove): void {
    const siblings = module ? this.cards().find((card) => card.key === module)?.children : this.cards();
    const full = module ? this.order().submodules[module] : this.order().modules;
    if (!siblings || !full) return;
    const keys = movePanelKey(full, siblings.map((card) => card.key), key, index);
    this.nextOrder.set(changePanelOrder(this.ownOrder(), { module, keys }));
  }

  protected discard(): void {
    this.nextOrder.set(undefined);
    this.nextHidden.set(undefined);
  }

  /** Each part leaves the pending changes only once the server has it. */
  async save(): Promise<void> {
    if (this.saving()) return;
    this.saving.set(true);
    try {
      if (this.orderDirty()) {
        await firstValueFrom(this.panelOrder.saveOwnOrder(this.nextOrder() ?? null));
      }
      this.nextOrder.set(undefined);
      if (this.hiddenDirty()) {
        const { modules, submodules } = this.hidden();
        await firstValueFrom(
          this.panelOrder.saveOwnHidden(this.panel, {
            modules,
            submodules: Object.fromEntries(Object.entries(submodules).filter(([, keys]) => keys.length)),
          }),
        );
      }
      this.nextHidden.set(undefined);
      this.toast.success('Tu panel quedó guardado');
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.saving.set(false);
    }
  }
}

function isEmpty({ modules, submodules }: PanelOrder): boolean {
  return !modules.length && !Object.values(submodules).some((keys) => keys.length);
}
