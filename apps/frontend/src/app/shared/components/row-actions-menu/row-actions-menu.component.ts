import {
  Component,
  DestroyRef,
  ElementRef,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { ConnectedPosition, OverlayContainer, OverlayModule } from '@angular/cdk/overlay';
import { IconComponent } from '../icon/icon.component';
// Solo el tipo: `table` importa este componente y el ciclo no debe existir al ejecutar.
import type { TableAction } from '../table/table.component';

/** Debajo del botón y alineado a su derecha; si no cabe, arriba o al otro lado. */
const POSITIONS: ConnectedPosition[] = [
  { originX: 'end', originY: 'bottom', overlayX: 'end', overlayY: 'top', offsetY: 4 },
  { originX: 'end', originY: 'top', overlayX: 'end', overlayY: 'bottom', offsetY: -4 },
  { originX: 'start', originY: 'bottom', overlayX: 'start', overlayY: 'top', offsetY: 4 },
  { originX: 'start', originY: 'top', overlayX: 'start', overlayY: 'bottom', offsetY: -4 },
];

const FALLBACK_REASON = 'No disponible en este momento';

let nextId = 0;

/**
 * QUI-1552 — acciones de una fila en un solo botón «⋯», con el mismo patrón del
 * menú de ítems del detalle de orden: ícono, etiqueta, línea de ayuda o motivo,
 * y las destructivas al final, separadas y en rojo.
 *
 * Solo presenta: qué se ve, qué se puede usar y qué hace cada opción lo siguen
 * decidiendo `show`, `disabled` y `action` de cada `TableAction`. Sin opciones
 * visibles no se pinta nada.
 *
 * Sin OnPush a propósito: `show`/`disabled` pueden leer datos de la fila que
 * cambian sin cambiar de referencia, y se reevalúan con la tabla que lo contiene.
 */
@Component({
  selector: 'app-row-actions-menu',
  standalone: true,
  imports: [OverlayModule, IconComponent],
  host: { class: 'inline-flex' },
  template: `
    @let options = menuActions();
    @if (options.length > 0 || busy() || open()) {
      <button
        #trigger
        type="button"
        cdkOverlayOrigin
        #origin="cdkOverlayOrigin"
        class="row-actions-trigger"
        [class.row-actions-trigger--open]="open()"
        title="Acciones"
        aria-haspopup="menu"
        [attr.aria-expanded]="open()"
        [attr.aria-label]="menuLabel()"
        (click)="toggle($event)"
        (keydown.escape)="onTriggerEscape($event)"
        data-testid="row-actions-trigger"
      >
        @if (busy()) {
          <app-icon name="loader-2" [size]="16" [spin]="true" />
        } @else {
          <app-icon name="more-horizontal" [size]="16" />
        }
      </button>

      @if (open()) {
        <ng-template
          cdkConnectedOverlay
          [cdkConnectedOverlayOrigin]="origin"
          [cdkConnectedOverlayOpen]="true"
          [cdkConnectedOverlayPositions]="positions"
          [cdkConnectedOverlayHasBackdrop]="true"
          cdkConnectedOverlayBackdropClass="cdk-overlay-transparent-backdrop"
          [cdkConnectedOverlayPush]="true"
          [cdkConnectedOverlayViewportMargin]="8"
          (attach)="onAttached()"
          (backdropClick)="close()"
          (detach)="close(false)"
          (overlayKeydown)="$event.key === 'Escape' && close()"
        >
          <!-- «card-menu-dropdown»: los temas (glass, aura) ya la pintan como menú flotante. -->
          <div
            #menu
            role="menu"
            class="row-actions-menu card-menu-dropdown"
            [attr.aria-label]="menuLabel()"
            (keydown)="onMenuKeydown($event)"
            data-testid="row-actions-menu"
          >
            @for (action of options; track $index) {
              @let disabled = isDisabled(action);
              @let detail = detailOf(action);
              @if (isDestructive(action) && $index > 0 && !isDestructive(options[$index - 1])) {
                <div role="separator" class="row-actions-separator"></div>
              }
              <button
                type="button"
                role="menuitem"
                tabindex="-1"
                class="row-actions-item"
                [class.row-actions-item--success]="variantOf(action) === 'success'"
                [class.row-actions-item--warning]="variantOf(action) === 'warning'"
                [class.row-actions-item--danger]="isDestructive(action)"
                [class.row-actions-item--disabled]="disabled"
                [attr.aria-disabled]="disabled ? 'true' : null"
                [attr.aria-label]="accessibleName(action)"
                [attr.aria-describedby]="detail ? id + '-' + $index : null"
                (click)="run(action, $event)"
              >
                @if (iconOf(action); as icon) {
                  <app-icon [name]="icon" [size]="16" class="row-actions-icon" />
                }
                <span class="row-actions-text">
                  <span class="row-actions-label">{{ labelOf(action) }}</span>
                  @if (detail) {
                    <span
                      class="row-actions-detail"
                      [id]="id + '-' + $index"
                      [attr.data-testid]="disabled ? 'row-actions-reason' : 'row-actions-description'"
                      >{{ detail }}</span
                    >
                  }
                </span>
              </button>
            }
          </div>
        </ng-template>
      }
    }
  `,
  styleUrl: './row-actions-menu.component.scss',
})
export class RowActionsMenuComponent {
  private readonly overlayContainer = inject(OverlayContainer);

  readonly actions = input.required<TableAction[] | undefined>();
  /** Fila a la que se aplican; llega tal cual a cada función de la acción. */
  readonly item = input<any>(undefined);
  /** Nombre de la fila para el lector de pantalla: «Eliminar: Camiseta». */
  readonly label = input<string>('');
  /** Hay una acción de esta fila en curso: el botón gira y no abre. */
  readonly busy = input(false);

  /** La acción ya se ejecutó (nunca se emite para una deshabilitada). */
  readonly executed = output<TableAction>();

  protected readonly open = signal(false);
  protected readonly positions = POSITIONS;
  protected readonly id = `row-actions-${nextId++}`;

  private readonly trigger = viewChild<ElementRef<HTMLButtonElement>>('trigger');
  private readonly menu = viewChild<ElementRef<HTMLElement>>('menu');
  /** Fila con la que se abrió el menú. */
  private openedFor: unknown;

  constructor() {
    // Las tablas reutilizan la fila por posición: si los datos se refrescan y
    // aquí queda otra fila, el menú abierto actuaría sobre ella. Se cierra.
    effect(() => {
      const key = this.rowKey(this.item());
      untracked(() => {
        if (this.open() && key !== this.openedFor) this.close(false);
      });
    });
    inject(DestroyRef).onDestroy(() => {
      if (this.open()) this.raiseOverlay(false);
    });
  }

  /** Opciones visibles en su orden, con las destructivas al final. */
  protected menuActions(): TableAction[] {
    const visible = (this.actions() ?? []).filter((a) => a.show?.(this.item()) ?? true);
    return [
      ...visible.filter((a) => !this.isDestructive(a)),
      ...visible.filter((a) => this.isDestructive(a)),
    ];
  }

  protected toggle(event: Event): void {
    event.stopPropagation();
    if (this.open()) {
      this.close();
      return;
    }
    if (this.busy()) return;
    this.openedFor = this.rowKey(this.item());
    this.raiseOverlay(true);
    this.open.set(true);
  }

  /** Cierra y, salvo `restoreFocus = false`, devuelve el foco al botón «⋯». */
  protected close(restoreFocus = true): void {
    if (!this.open()) return;
    this.open.set(false);
    this.raiseOverlay(false);
    if (restoreFocus) this.trigger()?.nativeElement.focus({ preventScroll: true });
  }

  protected run(action: TableAction, event: Event): void {
    event.stopPropagation();
    if (this.isDisabled(action)) return;
    // Primero se cierra: si la acción abre una ventana, el foco vuelve a «⋯» al cerrarla.
    this.close();
    action.action(this.item());
    this.executed.emit(action);
  }

  protected onAttached(): void {
    setTimeout(() => {
      const items = this.menuItems();
      (items.find((el) => el.getAttribute('aria-disabled') !== 'true') ?? items[0])?.focus();
    });
  }

  /** Flechas, Inicio y Fin recorren; Escape y Tab cierran (Tab sigue desde «⋯»). */
  protected onMenuKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      // Sin propagar: una ventana abierta debajo también se cierra con Escape.
      event.preventDefault();
      event.stopPropagation();
      this.close();
      return;
    }
    if (event.key === 'Tab') {
      this.close();
      return;
    }
    const items = this.menuItems();
    if (items.length === 0) return;
    const current = items.indexOf(document.activeElement as HTMLElement);
    let next: number;
    switch (event.key) {
      case 'ArrowDown':
        next = (current + 1) % items.length;
        break;
      case 'ArrowUp':
        next = current <= 0 ? items.length - 1 : current - 1;
        break;
      case 'Home':
        next = 0;
        break;
      case 'End':
        next = items.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    items[next].focus();
  }

  protected onTriggerEscape(event: Event): void {
    if (!this.open()) return;
    event.preventDefault();
    event.stopPropagation();
    this.close();
  }

  protected menuLabel(): string {
    const name = this.label().trim();
    return name ? `Acciones de ${name}` : 'Acciones';
  }

  protected labelOf(action: TableAction): string {
    return this.resolve(action.label);
  }

  protected accessibleName(action: TableAction): string {
    const name = this.label().trim();
    return name ? `${this.labelOf(action)}: ${name}` : this.labelOf(action);
  }

  protected iconOf(action: TableAction): string {
    return this.resolve(action.icon);
  }

  protected variantOf(action: TableAction): string {
    return this.resolve(action.variant) || 'ghost';
  }

  protected isDestructive(action: TableAction): boolean {
    return this.variantOf(action) === 'danger';
  }

  protected isDisabled(action: TableAction): boolean {
    return action.disabled?.(this.item()) ?? false;
  }

  /** Motivo si está deshabilitada; si no, la ayuda breve cuando dice algo más que la etiqueta. */
  protected detailOf(action: TableAction): string {
    const tooltip = this.resolve(action.tooltip).trim();
    const repeats = this.labelOf(action).toLowerCase().includes(tooltip.toLowerCase());
    const help = repeats ? '' : tooltip;
    if (!this.isDisabled(action)) return help;
    return this.resolve(action.disabledReason) || help || FALLBACK_REASON;
  }

  private resolve(value: string | ((item: any) => string) | undefined): string {
    return (typeof value === 'function' ? value(this.item()) : value) ?? '';
  }

  private rowKey(item: any): unknown {
    return item?.id ?? item;
  }

  private menuItems(): HTMLElement[] {
    const menu = this.menu()?.nativeElement;
    return menu ? Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitem"]')) : [];
  }

  /** Las ventanas (`app-modal`) van por encima de la capa de menús: se sube solo mientras está abierto. */
  private raiseOverlay(raised: boolean): void {
    this.overlayContainer.getContainerElement().style.zIndex = raised
      ? 'var(--z-modal-overlay, 10000)'
      : '';
  }
}
