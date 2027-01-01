import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  linkedSignal,
  signal,
} from '@angular/core';
import { firstValueFrom } from 'rxjs';

import { AccessGateService } from '../../../../../../core/services/access-gate.service';
import { PanelOrderService } from '../../../../../../core/services/panel-order.service';
import {
  type PanelListOrder,
  changePanelOrder,
  resolvePanelOrder,
  savedPanelOrder,
} from '../../../../../../core/utils/panel-order.util';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import { PanelUiModulesEditorComponent } from '../../../../../../shared/components/panel-ui-modules-editor/panel-ui-modules-editor.component';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import {
  type StoreIndustry,
  getModulesClosedByIndustries,
} from '../../../../../../shared/constants/industry-modules.constant';
import { OWNER_KEPT_ENTRIES, type PanelOrder } from '../../../../../../shared/constants/panel-order';
import {
  STORE_TYPE_HIDDEN_MODULES,
  modulesHiddenByKitchen,
} from '../../../../../../shared/constants/store-type-modules.constant';
import { sameValue } from '../same-value';
import { SettingsEditorComponent } from '../components/settings-editor.component';
import { SettingsDraftService } from '../settings-draft.service';
import { SettingsEditorStore } from '../settings-editor.store';

const MODULES = 'panel_ui.STORE_ADMIN';

type Modules = Record<string, boolean>;

/** Only what is off is saved: an absent module is visible. */
const switchedOff = (modules: Modules): Modules =>
  Object.fromEntries(Object.entries(modules).filter(([, on]) => on === false));

/**
 * «Módulos de la tienda»: what the menu shows to everyone in the store and in
 * which order, for whoever did not choose their own (QUI-1392). The order has
 * its own endpoint, so it is a second draft of the same «Guardar cambios».
 */
@Component({
  selector: 'app-modules-editor',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [SettingsEditorStore],
  imports: [ButtonComponent, IconComponent, PanelUiModulesEditorComponent, SettingsEditorComponent],
  template: `
    <app-settings-editor label="Módulos de la tienda">
      <ng-template #rows>
        <div class="p-4" [inert]="savingOrder()">
          <p class="mb-3 text-sm text-text-secondary">Arrastra para ordenar. Es la base para todo el equipo.</p>
          <app-panel-ui-modules-editor
            appType="STORE_ADMIN"
            preview
            [appsEnabled]="appsEnabled()"
            [loyaltyAvailable]="loyaltyAvailable()"
            [value]="value()"
            [hiddenByIndustry]="hiddenByIndustry()"
            [hiddenByStoreType]="hiddenByStoreType()"
            [hiddenByKitchen]="hiddenByKitchen()"
            [keptByOwner]="keptByOwner"
            [order]="order()"
            (valueChange)="onChange($event)"
            (orderChange)="onOrderChange($event)"
          >
            <app-button
              slot="actions"
              variant="ghost"
              size="sm"
              data-testid="recommended-order"
              [disabled]="isRecommended()"
              (clicked)="useRecommended()"
            >
              <app-icon slot="icon" name="rotate-ccw" [size]="16" />
              Orden recomendado
            </app-button>
          </app-panel-ui-modules-editor>
        </div>
      </ng-template>
    </app-settings-editor>
  `,
})
export class ModulesEditor {
  private readonly store = inject(SettingsEditorStore);
  private readonly panelOrder = inject(PanelOrderService);
  private readonly toast = inject(ToastService);
  private readonly auth = inject(AuthFacade);
  private readonly accessGate = inject(AccessGateService);

  protected readonly value = computed(() => this.store.value<Modules>(MODULES, {}));
  protected readonly appsEnabled = computed(() => this.store.value<boolean>('apps.enabled', false));
  protected readonly loyaltyAvailable = this.accessGate.loyaltyAvailable;
  /** Same rule as the menu, so the preview offers what the store will really have. */
  protected readonly hiddenByIndustry = computed(() => {
    const industries = this.store.value<StoreIndustry[]>('general.industries', []);
    return getModulesClosedByIndustries(
      industries.length ? industries : ['retail'],
      this.accessGate.mode() === 'enforce',
    );
  });

  /** As the menu does: the saved type or, without it, the one of the session. */
  protected readonly hiddenByStoreType = computed(
    () =>
      STORE_TYPE_HIDDEN_MODULES[this.store.value<string>('general.store_type', '') || this.auth.userStoreType() || ''] ?? [],
  );
  protected readonly hiddenByKitchen = computed(() =>
    modulesHiddenByKitchen(this.store.value<string>('restaurant.kitchen_mode', '')),
  );
  protected readonly keptByOwner = OWNER_KEPT_ENTRIES.STORE_ADMIN;

  /** What the server has; `null` = the recommended order. */
  private readonly savedOrder = linkedSignal<Partial<PanelOrder> | null>(() =>
    savedPanelOrder(this.store.stored()),
  );
  /** `undefined` = nobody touched it. */
  private readonly nextOrder = signal<PanelOrder | null | undefined>(undefined);
  private readonly currentOrder = computed(() => {
    const next = this.nextOrder();
    return next === undefined ? this.savedOrder() : next;
  });
  protected readonly order = computed(() => resolvePanelOrder(null, this.currentOrder()));
  protected readonly isRecommended = computed(() =>
    sameValue(this.order(), resolvePanelOrder(null, null)),
  );
  protected readonly savingOrder = signal(false);

  constructor() {
    inject(SettingsDraftService).register({
      dirty: computed(() => this.nextOrder() !== undefined),
      saving: this.savingOrder,
      save: () => this.saveOrder(),
      discard: () => this.nextOrder.set(undefined),
    });
  }

  protected onChange(next: Modules): void {
    const saved = (this.store.savedValue(MODULES) ?? {}) as Modules;
    const wereOff = switchedOff(saved);
    // The list leaves out the modules of other industries: they keep what they had.
    const others = Object.fromEntries(Object.entries(wereOff).filter(([key]) => !(key in next)));
    const off = { ...others, ...switchedOff(next) };
    this.store.set(MODULES, sameValue(off, wereOff) ? saved : off, {});
  }

  protected onOrderChange(change: PanelListOrder): void {
    this.setOrder(changePanelOrder(this.currentOrder(), change));
  }

  protected useRecommended(): void {
    this.setOrder(null);
  }

  /** Back where it was: nothing to save. */
  private setOrder(next: PanelOrder | null): void {
    const saved = resolvePanelOrder(null, this.savedOrder());
    this.nextOrder.set(sameValue(resolvePanelOrder(null, next), saved) ? undefined : next);
  }

  private async saveOrder(): Promise<boolean> {
    const next = this.nextOrder();
    if (next === undefined) return true;
    this.savingOrder.set(true);
    try {
      await firstValueFrom(this.panelOrder.saveStoreOrder(next));
      this.savedOrder.set(next);
      this.nextOrder.set(undefined);
      this.toast.success('Orden guardado');
      return true;
    } catch (error) {
      // What was sorted stays on screen, still unsaved.
      this.toast.error(parseApiError(error).userMessage);
      return false;
    } finally {
      this.savingOrder.set(false);
    }
  }
}
