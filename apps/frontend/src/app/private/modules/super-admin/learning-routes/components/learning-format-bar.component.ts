import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { IconComponent } from '../../../../../shared/components/icon/icon.component';
import type { LearningTextStyle } from '../../../../../shared/learning-routes/learning-routes.contract';
import { BLOCK_LABELS, DEFAULT_TEXT_SIZE, TEXT_COLOR_OPTIONS, isStyled } from '../state/learning-route-doc';
import { LearningRouteEditorStore } from '../state/learning-route-editor.store';
import { ICON_BUTTON_CLASS } from './learning-field';

const SIZE_STEP = 2;
const MIN_SIZE = 12;
const MAX_SIZE = 96;

/** Formato del bloque elegido y sus acciones. Sin bloque, dice cómo empezar. */
@Component({
  selector: 'app-learning-format-bar',
  standalone: true,
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div
      class="flex min-h-11 flex-wrap items-center gap-1 rounded-xl border border-border bg-surface px-2 py-1"
      role="toolbar"
      aria-label="Formato del bloque"
      data-testid="format-bar"
    >
      @if (store.block(); as block) {
        <span class="px-1 text-xs font-semibold text-text-primary">{{ labels[block.type] }}</span>
        @if (styled(); as text) {
          <span class="mx-1 h-5 w-px bg-border" aria-hidden="true"></span>
          @if (text.type !== 'title' && text.type !== 'eyebrow') {
            <button type="button" [class]="button" [class.on]="!!text.style?.bold" [attr.aria-pressed]="!!text.style?.bold" aria-label="Negrita" title="Negrita" data-testid="format-bold" (click)="set({ bold: !text.style?.bold })">
              <app-icon name="bold" [size]="14" />
            </button>
          }
          <button type="button" [class]="button" [class.on]="!!text.style?.italic" [attr.aria-pressed]="!!text.style?.italic" aria-label="Cursiva" title="Cursiva" (click)="set({ italic: !text.style?.italic })">
            <app-icon name="italic" [size]="14" />
          </button>
          <button type="button" [class]="button" aria-label="Letra más pequeña" title="Más pequeña" [disabled]="size() <= min" (click)="resize(-1)">
            <app-icon name="minus" [size]="14" />
          </button>
          <span class="min-w-6 text-center text-xs font-bold text-text-primary" [attr.aria-label]="'Tamaño ' + size()">{{ size() }}</span>
          <button type="button" [class]="button" aria-label="Letra más grande" title="Más grande" data-testid="format-bigger" [disabled]="size() >= max" (click)="resize(1)">
            <app-icon name="plus" [size]="14" />
          </button>
          @for (align of aligns; track align.key) {
            <button type="button" [class]="button" [class.on]="(text.style?.align ?? 'left') === align.key" [attr.aria-pressed]="(text.style?.align ?? 'left') === align.key" [attr.aria-label]="align.label" [title]="align.label" (click)="set({ align: align.key })">
              <app-icon [name]="align.icon" [size]="14" />
            </button>
          }
          @for (color of colors; track color.key) {
            <button type="button" [class]="button" [class.on]="(text.style?.color ?? 'default') === color.key" [attr.aria-pressed]="(text.style?.color ?? 'default') === color.key" [attr.aria-label]="'Color: ' + color.label" [title]="color.label" (click)="set({ color: color.key })">
              <span class="swatch h-4 w-4 rounded-full border border-border" [attr.data-color]="color.key"></span>
            </button>
          }
        }
        <span class="ml-auto flex items-center gap-1">
          <button type="button" [class]="button" aria-label="Subir bloque" title="Subir" [disabled]="index() === 0" (click)="store.moveBlock(index(), index() - 1)">
            <app-icon name="arrow-up" [size]="14" />
          </button>
          <button type="button" [class]="button" aria-label="Bajar bloque" title="Bajar" [disabled]="index() === count() - 1" (click)="store.moveBlock(index(), index() + 1)">
            <app-icon name="arrow-down" [size]="14" />
          </button>
          <button type="button" [class]="button" aria-label="Duplicar bloque" title="Duplicar" (click)="store.duplicateBlock()">
            <app-icon name="copy" [size]="14" />
          </button>
          <button type="button" [class]="button" aria-label="Quitar bloque" title="Quitar" data-testid="block-remove" (click)="store.removeBlock()">
            <app-icon name="trash-2" [size]="14" class="text-error" />
          </button>
        </span>
      } @else {
        <span class="flex items-center gap-1.5 px-1 text-xs text-text-primary">
          <app-icon name="mouse-pointer-click" [size]="14" />
          Toca un texto de la diapositiva para escribir y darle formato.
        </span>
      }
    </div>
  `,
  styles: `
    .on { border-color: rgba(var(--color-primary-rgb), 0.25); background: rgba(var(--color-primary-rgb), 0.1); color: var(--color-primary-on-tint); }
    .swatch { background: var(--color-text-primary); }
    .swatch[data-color='muted'] { background: var(--color-text-secondary); }
    .swatch[data-color='brand'] { background: var(--color-primary); }
  `,
})
export class LearningFormatBarComponent {
  protected readonly store = inject(LearningRouteEditorStore);
  protected readonly button = ICON_BUTTON_CLASS;
  protected readonly labels = BLOCK_LABELS;
  protected readonly colors = TEXT_COLOR_OPTIONS;
  protected readonly aligns = [
    { key: 'left', label: 'A la izquierda', icon: 'align-left' },
    { key: 'center', label: 'Centrado', icon: 'align-center' },
    { key: 'right', label: 'A la derecha', icon: 'align-right' },
  ] as const;
  protected readonly min = MIN_SIZE;
  protected readonly max = MAX_SIZE;

  protected readonly styled = computed(() => {
    const block = this.store.block();
    return isStyled(block) ? block : null;
  });
  protected readonly size = computed(() => {
    const block = this.styled();
    return block ? (block.style?.size ?? DEFAULT_TEXT_SIZE[block.type]) : 0;
  });
  protected readonly count = computed(() => this.store.slide()?.content.blocks.length ?? 0);
  protected readonly index = computed(
    () => this.store.slide()?.content.blocks.findIndex((block) => block.id === this.store.selectedBlockId()) ?? -1,
  );

  protected set(patch: LearningTextStyle, field?: string): void {
    const block = this.styled();
    if (block) this.store.updateBlock({ ...block, style: { ...block.style, ...patch } }, field);
  }

  protected resize(step: 1 | -1): void {
    this.set({ size: Math.min(MAX_SIZE, Math.max(MIN_SIZE, this.size() + step * SIZE_STEP)) }, 'size');
  }
}
