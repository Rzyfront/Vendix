import { Component, computed, input, output } from '@angular/core';
import { IconComponent } from '../../components/icon/icon.component';

/** Estrellas de una ruta: para leer, o para calificar con `editable`. */
@Component({
  selector: 'app-learning-stars',
  standalone: true,
  imports: [IconComponent],
  template: `
    @if (editable()) {
      <div class="flex items-center" role="group" aria-label="Tu calificación">
        @for (star of stars; track star) {
          <button
            type="button"
            class="flex h-11 w-11 items-center justify-center rounded-full transition-colors hover:bg-warning/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:opacity-60"
            [disabled]="disabled()"
            [attr.aria-pressed]="value() === star"
            [attr.aria-label]="star === 1 ? '1 estrella' : star + ' estrellas'"
            (click)="rate.emit(star)"
          >
            <app-icon name="star" [size]="24" [class]="starClass(star)"></app-icon>
          </button>
        }
      </div>
    } @else {
      <span class="flex items-center gap-0.5" role="img" [attr.aria-label]="readLabel()">
        @for (star of stars; track star) {
          <app-icon name="star" [size]="size()" [class]="starClass(star)"></app-icon>
        }
      </span>
    }
  `,
})
export class LearningStarsComponent {
  readonly value = input<number | null>(null);
  readonly size = input(16);
  readonly editable = input(false);
  readonly disabled = input(false);
  readonly rate = output<number>();

  protected readonly stars = [1, 2, 3, 4, 5];
  private readonly filled = computed(() => Math.round(this.value() ?? 0));
  protected readonly readLabel = computed(
    () => `${(this.value() ?? 0).toLocaleString('es-CO')} de 5 estrellas`,
  );

  protected starClass(star: number): string {
    return star <= this.filled() ? 'text-warning [&_svg]:fill-current' : 'text-muted';
  }
}
