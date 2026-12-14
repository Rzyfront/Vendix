import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  model,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { CdkConnectedOverlay, ConnectedPosition } from '@angular/cdk/overlay';
import {
  ButtonComponent,
  IconComponent,
  ModalComponent,
  StoreUserSelectComponent,
} from '../../../../../../shared/components';
import type { IconName } from '../../../../../../shared/components/icon/icons.registry';
import { CrmBoardStage, CrmOpportunity, personName } from '../shared/crm.interface';
import { stageDisplayColor } from '../shared/crm.utils';

export type OpportunityQuickAction = 'task' | 'segment' | 'tags' | 'edit' | 'delete';

type QuickView = 'menu' | 'stage' | 'owner';

interface QuickMenuItem {
  id: OpportunityQuickAction | 'stage' | 'owner';
  label: string;
  icon: IconName;
  /** Items of one group sit together; a separator splits the groups. */
  group: 'follow-up' | 'pipeline' | 'record';
  danger?: boolean;
  /** Opens a second level inside the same dropdown. */
  submenu?: boolean;
}

/** Under «…», right edges aligned; above it when the card sits low on the screen. */
const MENU_POSITIONS: ConnectedPosition[] = [
  { originX: 'end', originY: 'bottom', overlayX: 'end', overlayY: 'top', offsetY: 4 },
  { originX: 'end', originY: 'top', overlayX: 'end', overlayY: 'bottom', offsetY: -4 },
  { originX: 'start', originY: 'bottom', overlayX: 'start', overlayY: 'top', offsetY: 4 },
  { originX: 'start', originY: 'top', overlayX: 'start', overlayY: 'bottom', offsetY: -4 },
];

/** Never shown: the dropdown only opens with a real «…» button to anchor to. */
const NO_ORIGIN = { x: 0, y: 0 };

const ITEM =
  'flex min-h-11 w-full items-center gap-2.5 rounded-xl px-3 text-left text-sm transition-colors focus:outline-none md:min-h-10';
const NEUTRAL_ITEM = `${ITEM} text-text-primary hover:bg-primary/5 focus-visible:bg-primary/10`;
const DANGER_ITEM = `${ITEM} text-error hover:bg-error/10 focus-visible:bg-error/10`;

/**
 * Card actions of the board (QUI-1220, QUI-1253). The «…» button of a card
 * opens a dropdown anchored to it, the same on desktop and on phones (CDK
 * connected overlay, as the item menu of the order detail: it escapes the
 * scrolling columns). «Cambiar etapa» opens its stage list inside the same
 * dropdown; «Asignar responsable» needs a search, so it opens the small modal.
 * Plain actions are emitted and the board decides what to open.
 */
@Component({
  selector: 'app-crm-opportunity-quick-actions',
  standalone: true,
  imports: [CdkConnectedOverlay, ButtonComponent, IconComponent, ModalComponent, StoreUserSelectComponent],
  template: `
    <ng-template
      cdkConnectedOverlay
      [cdkConnectedOverlayOrigin]="origin()"
      [cdkConnectedOverlayOpen]="menuOpen()"
      [cdkConnectedOverlayPositions]="positions"
      [cdkConnectedOverlayHasBackdrop]="true"
      cdkConnectedOverlayBackdropClass="cdk-overlay-transparent-backdrop"
      [cdkConnectedOverlayPush]="true"
      [cdkConnectedOverlayViewportMargin]="8"
      (attach)="focusItem(0)"
      (backdropClick)="close(true)"
      (detach)="onDetached()"
    >
      <div
        #menu
        role="menu"
        class="w-56 rounded-2xl border border-border bg-surface p-1.5 shadow-md"
        [attr.aria-label]="'Acciones de ' + (opportunity()?.title ?? 'la oportunidad')"
        data-test="opportunity-menu"
        (keydown)="onMenuKeydown($event)"
      >
        @if (view() === 'stage') {
          <button
            type="button"
            role="menuitem"
            tabindex="-1"
            [class]="neutralItem + ' font-semibold'"
            data-action="back"
            (click)="showView('menu')"
          >
            <app-icon name="chevron-left" [size]="16" class="shrink-0 text-text-secondary"></app-icon>
            <span class="min-w-0 flex-1 truncate">Cambiar etapa</span>
          </button>
          <div role="separator" class="mx-1 my-1 border-t border-border"></div>
          <div class="max-h-72 overflow-y-auto">
            @for (stage of targetStages(); track stage.id) {
              <button
                type="button"
                role="menuitem"
                tabindex="-1"
                [class]="neutralItem"
                [attr.data-stage]="stage.id"
                (click)="stageSelected.emit(stage.id)"
              >
                <span class="h-2.5 w-2.5 shrink-0 rounded-full" [style.background]="stageColor(stage)"></span>
                <span class="min-w-0 flex-1 truncate">{{ stage.name }}</span>
              </button>
            } @empty {
              <p class="px-3 py-2 text-sm text-text-secondary">No hay otras etapas activas.</p>
            }
          </div>
        } @else {
          @for (item of items(); track item.id) {
            @if ($index > 0 && items()[$index - 1].group !== item.group) {
              <div role="separator" class="mx-1 my-1 border-t border-border"></div>
            }
            <button
              type="button"
              role="menuitem"
              tabindex="-1"
              [class]="item.danger ? dangerItem : neutralItem"
              [attr.data-action]="item.id"
              [attr.aria-haspopup]="item.submenu ? 'menu' : null"
              (click)="choose(item)"
            >
              <app-icon [name]="item.icon" [size]="16" class="shrink-0" [class.text-text-secondary]="!item.danger"></app-icon>
              <span class="min-w-0 flex-1 truncate">{{ item.label }}</span>
              @if (item.submenu) {
                <app-icon name="chevron-right" [size]="14" class="shrink-0 text-text-secondary"></app-icon>
              }
            </button>
          }
        }
      </div>
    </ng-template>

    <app-modal
      [isOpen]="ownerOpen()"
      (isOpenChange)="!$event && close(false)"
      title="Asignar responsable"
      [subtitle]="opportunity()?.title ?? ''"
      size="sm"
      [fullScreenOnMobile]="true"
    >
      <app-store-user-select
        placeholder="Buscar persona del equipo..."
        lookupMode="staff"
        [value]="ownerId()"
        [valueLabel]="currentOwnerName()"
        (valueChange)="ownerId.set($event)"
      ></app-store-user-select>
      <div slot="footer" class="flex justify-end gap-3">
        <app-button variant="outline" size="md" (clicked)="close(false)">Cancelar</app-button>
        <app-button variant="primary" size="md" (clicked)="ownerSelected.emit(ownerId())">Guardar</app-button>
      </div>
    </app-modal>
  `,
})
export class OpportunityQuickActionsComponent {
  private readonly injector = inject(Injector);
  protected readonly stageColor = stageDisplayColor;
  protected readonly positions = MENU_POSITIONS;
  protected readonly neutralItem = NEUTRAL_ITEM;
  protected readonly dangerItem = DANGER_ITEM;

  readonly isOpen = model(false);
  readonly opportunity = input<CrmOpportunity | null>(null);
  /** The «…» button that opened the actions: the dropdown hangs from it and gets the focus back. */
  readonly anchor = input<HTMLElement | null>(null);
  readonly stages = input<CrmBoardStage[]>([]);
  readonly canTask = input(false);
  readonly canSegment = input(false);
  readonly canTags = input(false);
  /** Edit, delete and change stage (pipeline manage). */
  readonly canManage = input(false);
  /** Assign owner (manage + see-all). */
  readonly canAssign = input(false);

  readonly action = output<OpportunityQuickAction>();
  readonly stageSelected = output<number>();
  /** `null` clears the owner. */
  readonly ownerSelected = output<number | null>();

  private readonly menuRef = viewChild<ElementRef<HTMLElement>>('menu');

  protected readonly view = signal<QuickView>('menu');
  protected readonly ownerId = signal<number | null>(null);
  protected readonly origin = computed(() => this.anchor() ?? NO_ORIGIN);
  protected readonly menuOpen = computed(() => this.isOpen() && this.view() !== 'owner' && !!this.anchor());
  protected readonly ownerOpen = computed(() => this.isOpen() && this.view() === 'owner');
  protected readonly currentOwnerName = computed(() => personName(this.opportunity()?.owner) || null);
  protected readonly targetStages = computed(() =>
    this.stages().filter(
      (stage) => stage.id !== this.opportunity()?.stage_id && stage.is_active !== false,
    ),
  );
  /** Same options and permissions as before; only the container changed (QUI-1253). */
  protected readonly items = computed<QuickMenuItem[]>(() => {
    const items: QuickMenuItem[] = [];
    if (this.canTask()) items.push({ id: 'task', label: 'Crear tarea', icon: 'calendar-plus', group: 'follow-up' });
    if (this.canSegment()) {
      items.push({ id: 'segment', label: 'Agregar a segmento', icon: 'user-plus', group: 'follow-up' });
    }
    if (this.canTags()) items.push({ id: 'tags', label: 'Etiquetas', icon: 'tags', group: 'follow-up' });
    if (this.canManage()) {
      items.push({ id: 'stage', label: 'Cambiar etapa', icon: 'columns', group: 'pipeline', submenu: true });
    }
    if (this.canAssign()) {
      items.push({ id: 'owner', label: 'Asignar responsable', icon: 'user-check', group: 'pipeline' });
    }
    if (this.canManage()) {
      items.push(
        { id: 'edit', label: 'Editar', icon: 'pencil', group: 'record' },
        { id: 'delete', label: 'Eliminar', icon: 'trash-2', group: 'record', danger: true },
      );
    }
    return items;
  });

  constructor() {
    effect(() => {
      if (!this.isOpen()) return;
      const opportunity = this.opportunity();
      untracked(() => {
        this.view.set('menu');
        this.ownerId.set(opportunity?.owner?.id ?? null);
      });
    });
  }

  protected choose(item: QuickMenuItem): void {
    if (item.id === 'stage') this.showView('stage');
    else if (item.id === 'owner') this.view.set('owner');
    else this.action.emit(item.id);
  }

  protected showView(view: 'menu' | 'stage'): void {
    this.view.set(view);
    this.focusItem(0);
  }

  /** Closes everything; `restoreFocus` gives the focus back to «…» (Escape, click outside). */
  protected close(restoreFocus: boolean): void {
    const anchor = this.anchor();
    this.isOpen.set(false);
    if (restoreFocus && anchor?.isConnected) anchor.focus();
  }

  /** The overlay closed on its own (Escape): close the actions too, unless the owner modal took over. */
  protected onDetached(): void {
    if (this.view() === 'owner' || !this.isOpen()) return;
    this.close(true);
  }

  protected focusItem(index: number): void {
    afterNextRender(() => this.menuItems()[index]?.focus(), { injector: this.injector });
  }

  /** Menu keyboard: arrows, Home and End walk the items; ArrowLeft leaves the stage list; Tab closes. */
  protected onMenuKeydown(event: KeyboardEvent): void {
    const items = this.menuItems();
    if (!items.length) return;
    const current = items.indexOf(document.activeElement as HTMLElement);
    const focus = (index: number) => {
      event.preventDefault();
      items[index]?.focus();
    };
    switch (event.key) {
      case 'ArrowDown':
        return focus(current < 0 ? 0 : (current + 1) % items.length);
      case 'ArrowUp':
        return focus(current <= 0 ? items.length - 1 : current - 1);
      case 'Home':
        return focus(0);
      case 'End':
        return focus(items.length - 1);
      case 'ArrowLeft':
        if (this.view() === 'stage') {
          event.preventDefault();
          this.showView('menu');
        }
        return;
      case 'Tab':
        event.preventDefault();
        this.close(true);
        return;
    }
  }

  private menuItems(): HTMLElement[] {
    const menu = this.menuRef()?.nativeElement;
    return menu ? Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitem"]')) : [];
  }
}
