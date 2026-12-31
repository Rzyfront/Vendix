import {
  ChangeDetectionStrategy,
  Component,
  booleanAttribute,
  computed,
  input,
  output,
} from '@angular/core';

import {
  type PanelListOrder,
  movePanelKey,
  resolvePanelOrder,
  sortByPanelOrder,
} from '../../../core/utils/panel-order.util';
import type { PanelOrder } from '../../constants/panel-order';
import type { PanelCard, PanelCardMove, PanelCardToggle } from './panel-cards.model';
import { PanelCardsComponent } from './panel-cards.component';
import {
  type PanelModuleNode,
  type PanelModules,
  basePanelKeys,
  isNodeOn,
  keysInside,
  panelModulesTree,
  switchPanelNode,
  withIndustryFallback,
} from './panel-modules-tree';

const RECOMMENDED = resolvePanelOrder(null, null);

/**
 * What is on in the panel of a store or an organization, as cards. Storage
 * agnostic: the consumer owns `panel_ui` and how it is saved.
 *
 * - `value` is the `panel_ui` map of the active `appType`; an absent key is on.
 * - `hiddenByIndustry`, `hiddenByStore`, `hiddenByStoreType` and `hiddenByKitchen`
 *   are shown off and locked. They are left out of `valueChange`, so the consumer keeps what they had stored.
 * - `valueChange` emits the whole map, ready to merge.
 * - With `order` the cards can be sorted and `orderChange` emits the list that
 *   changed. Without it there is no grip: that screen saves no order.
 */
@Component({
  selector: 'app-panel-ui-modules-editor',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [PanelCardsComponent],
  host: { class: 'block' },
  template: `
    <app-panel-cards
      [cards]="cards()"
      [sortable]="sortable()"
      [searchable]="searchable()"
      [preview]="preview()"
      (toggled)="onToggle($event)"
      (moved)="onMove($event)"
    >
      <ng-content select="[slot=actions]" ngProjectAs="[slot=actions]" />
    </app-panel-cards>
  `,
})
export class PanelUiModulesEditorComponent {
  readonly appType = input.required<string>();
  readonly value = input.required<PanelModules>();
  readonly hiddenByIndustry = input<string[]>([]);
  readonly hiddenByStore = input<string[]>([]);
  readonly hiddenByStoreType = input<readonly string[]>([]);
  readonly hiddenByKitchen = input<readonly string[]>([]);
  /** Entries the owner keeps in their menu although they are off for the team. */
  readonly keptByOwner = input<readonly string[]>([]);
  readonly searchable = input(true, { transform: booleanAttribute });
  readonly readOnly = input(false, { transform: booleanAttribute });
  /** «Así se verá el menú» at the side, when there is room. */
  readonly preview = input(false, { transform: booleanAttribute });
  /** `store_settings.apps.enabled`; leave it when the store is not known. */
  readonly appsEnabled = input(true);
  /** Vendix offers the loyalty card to the store; otherwise its switch does not show. */
  readonly loyaltyAvailable = input(false);
  readonly order = input<PanelOrder | null>(null);

  readonly valueChange = output<PanelModules>();
  readonly orderChange = output<PanelListOrder>();

  protected readonly sortable = computed(() => !!this.order() && !this.readOnly());

  private readonly gated = computed(
    () =>
      new Set([
        ...this.hiddenByIndustry(),
        ...this.hiddenByStore(),
        ...this.hiddenByStoreType(),
        ...this.hiddenByKitchen(),
      ]),
  );

  /** Tree of the panel, in the order it shows. The organization has no order. */
  private readonly tree = computed<readonly PanelModuleNode[]>(() => {
    const closed = this.hiddenByIndustry();
    const tree = withIndustryFallback(
      panelModulesTree(this.appType(), this.appsEnabled(), this.loyaltyAvailable()),
      (key) => closed.includes(key),
    );
    if (this.appType() !== 'STORE_ADMIN') return tree;
    const { modules, submodules } = this.order() ?? RECOMMENDED;
    const keyOf = (node: PanelModuleNode) => node.key;
    return sortByPanelOrder(tree, modules, keyOf).map((node) => ({
      ...node,
      children: sortByPanelOrder(node.children, submodules[node.key] ?? [], keyOf),
    }));
  });

  protected readonly cards = computed<PanelCard[]>(() => {
    const value = this.value() ?? {};
    const isOn = (key: string) => value[key] !== false && !this.gated().has(key);
    return this.tree().map((node) => this.toCard(node, isOn, true));
  });

  private toCard(node: PanelModuleNode, isOn: (key: string) => boolean, parentOn: boolean): PanelCard {
    const on = parentOn && isNodeOn(node, isOn);
    const keys = keysInside(node);
    const own = node.owns.length ? node.owns : keys;
    const reason = own.length && own.every((key) => this.gated().has(key)) ? this.reasonFor(own[0]) : undefined;
    // Its own switch would change nothing until the other entry is on.
    const missing = !reason && node.needs && !isOn(node.needs.key) ? node.needs.label : undefined;
    const goesWith = node.goesWith ?? missing;
    const kept = !on && this.keptByOwner().includes(node.key) ? 'Visible para el dueño' : undefined;
    return {
      key: node.key,
      label: node.label,
      icon: node.icon,
      description: node.description,
      on,
      hasSwitch: keys.length > 0 && !missing,
      locked: this.readOnly() || !!reason,
      note: reason ?? (goesWith ? `Va con «${goesWith}»` : kept),
      children: node.children.map((child) => this.toCard(child, isOn, on)),
    };
  }

  private reasonFor(key: string): string {
    if (this.hiddenByIndustry().includes(key)) return 'Industria';
    if (this.hiddenByStore().includes(key)) return 'Tienda';
    return this.hiddenByStoreType().includes(key) ? 'Tipo de tienda' : 'Cocina física';
  }

  protected onToggle({ path, on }: PanelCardToggle): void {
    if (this.readOnly()) return;
    const chain: PanelModuleNode[] = [];
    let siblings = this.tree();
    for (const key of path) {
      const node = siblings.find((entry) => entry.key === key);
      if (!node) return;
      chain.push(node);
      siblings = node.children;
    }

    const isGated = (key: string) => this.gated().has(key);
    const next = switchPanelNode(this.value() ?? {}, chain, on, {
      isGated,
      closeEmptyModule: this.appType() === 'STORE_ADMIN',
    });
    this.valueChange.emit(
      Object.fromEntries(
        [...new Set([...basePanelKeys(this.appType()), ...Object.keys(next)])]
          .filter((key) => !isGated(key))
          .map((key) => [key, next[key] !== false]),
      ),
    );
  }

  protected onMove({ module, key, index }: PanelCardMove): void {
    const order = this.order();
    if (!order || this.readOnly()) return;
    const shown = module ? this.tree().find((node) => node.key === module)?.children : this.tree();
    const full = module ? order.submodules[module] : order.modules;
    if (!shown || !full) return;
    this.orderChange.emit({ module, keys: movePanelKey(full, shown.map((node) => node.key), key, index) });
  }
}
