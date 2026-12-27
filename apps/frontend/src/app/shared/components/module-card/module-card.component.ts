import { NgTemplateOutlet } from '@angular/common';
import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  booleanAttribute,
  computed,
  inject,
  input,
  model,
  output,
  viewChild,
} from '@angular/core';
import { CdkDragHandle } from '@angular/cdk/drag-drop';

import { IconComponent } from '../icon/icon.component';

export type ModuleCardVariant = 'modules' | 'permissions';
export type ModuleCardMove = 'up' | 'down' | 'first' | 'last';

const MOVE_BY_KEY: Readonly<Record<string, ModuleCardMove>> = {
  ArrowUp: 'up',
  ArrowDown: 'down',
  Home: 'first',
  End: 'last',
};

let nextId = 0;

/**
 * Collapsible card of a module or of a group of permissions (QUI-1392): grip,
 * icon, name, description, pill, control and chevron. With `compact` it is the
 * row of a submodule. It holds no order or switch: the screen owns both.
 */
@Component({
  selector: 'app-module-card',
  standalone: true,
  imports: [NgTemplateOutlet, CdkDragHandle, IconComponent],
  templateUrl: './module-card.component.html',
  styleUrl: './module-card.component.scss',
  host: {
    '[class.is-permissions]': "variant() === 'permissions'",
    '[class.is-compact]': 'compact()',
    '[class.is-off]': 'off()',
  },
})
export class ModuleCardComponent {
  readonly label = input.required<string>();
  readonly icon = input<string>();
  readonly description = input('');
  /** Short count at the right: «8 de 9», «3 permisos». */
  readonly pill = input('');
  /** On a phone the pill goes under the name and says what it counts: «8 de 9 submódulos». */
  readonly pillUnit = input('');
  readonly variant = input<ModuleCardVariant>('modules');
  /** Muted look for what is switched off. */
  readonly off = input(false, { transform: booleanAttribute });
  /** Row of a submodule: no icon tile, no body. */
  readonly compact = input(false, { transform: booleanAttribute });
  /** Shows the grip. The `cdkDrag` goes on `<app-module-card>` itself. */
  readonly draggable = input(false, { transform: booleanAttribute });
  readonly expandable = input(false, { transform: booleanAttribute });
  readonly expanded = model(false);

  /** The grip also moves with the arrows, Home and End. */
  readonly moved = output<ModuleCardMove>();

  protected readonly bodyId = `module-card-${nextId++}`;
  protected readonly canExpand = computed(() => this.expandable() && !this.compact());
  protected readonly isOpen = computed(() => this.canExpand() && this.expanded());

  private readonly grip = viewChild<ElementRef<HTMLButtonElement>>('grip');
  private readonly injector = inject(Injector);

  protected toggle(): void {
    this.expanded.update((open) => !open);
  }

  protected onGripKey(event: KeyboardEvent): void {
    const move = MOVE_BY_KEY[event.key];
    if (!move) return;
    event.preventDefault();
    this.moved.emit(move);
    // Moving the element in the list drops the focus: without it a second
    // arrow would do nothing.
    afterNextRender(() => this.grip()?.nativeElement.focus(), { injector: this.injector });
  }
}
