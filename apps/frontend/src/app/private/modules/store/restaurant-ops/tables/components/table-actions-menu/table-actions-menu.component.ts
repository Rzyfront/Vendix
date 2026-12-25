import {
  afterNextRender,
  afterRenderEffect,
  Component,
  DestroyRef,
  ElementRef,
  inject,
  Injector,
  input,
  output,
  signal,
  TemplateRef,
  viewChild,
  ViewContainerRef,
} from '@angular/core';
import { ConnectedPosition, Overlay, OverlayRef } from '@angular/cdk/overlay';
import { TemplatePortal } from '@angular/cdk/portal';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { IconComponent, SpinnerComponent } from '../../../../../../../shared/components/index';
import type { TableAction } from '../../utils/table-actions.util';

/** Pegado al «⋯»: debajo y a la derecha; si no cabe, arriba o al otro lado. */
const POSITIONS: ConnectedPosition[] = [
  { originX: 'end', originY: 'bottom', overlayX: 'end', overlayY: 'top', offsetY: 4 },
  { originX: 'end', originY: 'top', overlayX: 'end', overlayY: 'bottom', offsetY: -4 },
  { originX: 'start', originY: 'bottom', overlayX: 'start', overlayY: 'top', offsetY: 4 },
  { originX: 'start', originY: 'top', overlayX: 'start', overlayY: 'bottom', offsetY: -4 },
];

const PHONE_QUERY = '(max-width: 767px)';

/**
 * QUI-1389 — menú de acciones de una mesa. Vive en una capa aparte, fuera del
 * plano que se escala: no lo recorta ni lo agranda el acercamiento. En celular
 * es una hoja desde abajo. Solo muestra y avisa; quien lo abre decide.
 */
@Component({
  selector: 'app-table-actions-menu',
  standalone: true,
  imports: [IconComponent, SpinnerComponent],
  template: `
    <ng-template #panel>
      <div
        data-testid="table-actions-menu"
        class="overflow-y-auto border border-border bg-surface p-1.5 shadow-lg"
        [class]="
          sheet
            ? 'max-h-[85dvh] w-screen rounded-t-2xl pb-[max(0.75rem,env(safe-area-inset-bottom))]'
            : 'max-h-[calc(100dvh-1rem)] w-64 rounded-2xl'
        "
      >
        <p class="truncate px-3 pb-1 pt-1.5 text-xs font-semibold text-text-secondary" aria-hidden="true">
          {{ label() }}
        </p>
        <div
          #menu
          role="menu"
          [attr.aria-label]="'Opciones de ' + label()"
          [attr.aria-busy]="busyId() !== null"
          (keydown)="onKeydown($event)"
        >
          @for (action of actions(); track action.id) {
            @if (action.danger && !$first) {
              <div role="separator" class="mx-1 my-1 border-t border-border"></div>
            }
            <button
              type="button"
              role="menuitem"
              tabindex="-1"
              class="flex w-full items-center gap-2.5 rounded-xl px-3 py-1.5 text-left text-sm transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary"
              [class]="itemClass(action)"
              [attr.data-action]="action.id"
              [attr.aria-disabled]="action.disabled ? 'true' : null"
              (click)="choose(action)"
            >
              @if (busyId() === action.id) {
                <app-spinner size="sm" class="shrink-0" />
              } @else {
                <app-icon [name]="action.icon" [size]="16" class="shrink-0" />
              }
              <span class="min-w-0 flex-1">
                <span class="block truncate">{{ action.label }}</span>
                @if (action.disabled && action.disabledReason) {
                  <span class="block text-xs leading-tight">{{ action.disabledReason }}</span>
                }
              </span>
            </button>
          }
        </div>
      </div>
    </ng-template>
  `,
})
export class TableActionsMenuComponent {
  private readonly injector = inject(Injector);
  private readonly overlay = inject(Overlay);
  private readonly viewContainerRef = inject(ViewContainerRef);
  private readonly destroyRef = inject(DestroyRef);

  /** Botón «⋯» que lo abrió: de ahí cuelga y ahí vuelve el foco. */
  readonly anchor = input.required<HTMLElement>();
  readonly label = input.required<string>();
  readonly actions = input.required<TableAction[]>();
  /** Acción que se está comprobando: mientras tanto no se elige otra. */
  readonly busyId = input<string | null>(null);

  readonly chosen = output<string>();
  readonly dismissed = output<void>();

  protected readonly sheet = window.matchMedia(PHONE_QUERY).matches;

  private readonly panel = viewChild.required<TemplateRef<unknown>>('panel');
  private readonly menu = viewChild<ElementRef<HTMLElement>>('menu');
  private readonly closing = signal(false);
  private overlayRef: OverlayRef | null = null;

  constructor() {
    afterNextRender(() => this.open());
    // La cuenta llega con el menú abierto y puede agregar motivos: al crecer se
    // vuelve a ubicar, o el final de la lista quedaría fuera de la pantalla.
    afterRenderEffect(() => {
      this.actions();
      this.overlayRef?.updatePosition();
    });
    this.destroyRef.onDestroy(() => {
      this.closing.set(true);
      this.overlayRef?.dispose();
    });
  }

  private open(): void {
    const position = this.overlay.position();
    const ref = this.overlay.create({
      hasBackdrop: true,
      backdropClass: this.sheet ? 'cdk-overlay-dark-backdrop' : 'cdk-overlay-transparent-backdrop',
      disposeOnNavigation: true,
      scrollStrategy: this.sheet
        ? this.overlay.scrollStrategies.block()
        : this.overlay.scrollStrategies.reposition(),
      positionStrategy: this.sheet
        ? position.global().bottom('0').left('0')
        : position
            .flexibleConnectedTo(this.anchor())
            .withPositions(POSITIONS)
            .withPush(true)
            .withViewportMargin(8)
            .withFlexibleDimensions(false),
    });
    this.overlayRef = ref;
    ref.backdropClick().pipe(takeUntilDestroyed(this.destroyRef)).subscribe(() => this.dismiss());
    ref.detachments().pipe(takeUntilDestroyed(this.destroyRef)).subscribe(() => this.dismiss());
    ref
      .keydownEvents()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        this.dismiss();
      });
    ref.attach(new TemplatePortal(this.panel(), this.viewContainerRef));
    afterNextRender(() => this.items()[0]?.focus({ preventScroll: true }), { injector: this.injector });
  }

  /** Se cierra sin elegir nada: una sola vez, y el foco vuelve al «⋯». */
  private dismiss(): void {
    if (this.closing()) return;
    this.closing.set(true);
    this.anchor().focus({ preventScroll: true });
    this.dismissed.emit();
  }

  protected choose(action: TableAction): void {
    if (action.disabled || this.busyId() !== null || this.closing()) return;
    this.chosen.emit(action.id);
  }

  protected itemClass(action: TableAction): string {
    const size = this.sheet ? 'min-h-12' : 'min-h-10';
    if (action.disabled) return `${size} cursor-not-allowed text-text-muted`;
    if (action.danger) return `${size} text-error hover:bg-error/10`;
    if (action.id === 'pay') return `${size} bg-primary/10 font-semibold text-primary-on-tint hover:bg-primary/15`;
    return `${size} text-text-primary hover:bg-primary/5`;
  }

  protected onKeydown(event: KeyboardEvent): void {
    const items = this.items();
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
      case 'Tab':
        event.preventDefault();
        this.dismiss();
        return;
      default:
        return;
    }
    event.preventDefault();
    items[next].focus();
  }

  private items(): HTMLElement[] {
    const menu = this.menu()?.nativeElement;
    return menu ? Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitem"]')) : [];
  }
}
