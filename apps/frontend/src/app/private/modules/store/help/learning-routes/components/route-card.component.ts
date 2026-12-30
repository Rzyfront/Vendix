import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { RouterLink } from '@angular/router';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import type { RouteCardView } from '../state/route-cards';

@Component({
  selector: 'app-learning-route-card',
  standalone: true,
  imports: [RouterLink, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @let item = card();
    <a
      [routerLink]="item.link"
      class="group flex h-full flex-col overflow-hidden rounded-2xl border border-border bg-surface text-text-primary no-underline transition hover:border-primary hover:shadow-sm active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2 focus-visible:ring-offset-surface"
    >
      <span class="relative block aspect-video overflow-hidden bg-primary/10">
        @if (item.thumbnail_url) {
          <img
            class="h-full w-full object-cover motion-safe:transition-transform motion-safe:group-hover:scale-105"
            [src]="item.thumbnail_url"
            alt=""
            loading="lazy"
          />
        } @else {
          <span class="grid h-full place-items-center text-primary">
            <app-icon name="book-open" [size]="32" />
          </span>
        }
        @if (item.state === 'finished') {
          <span
            class="absolute right-2 top-2 inline-flex items-center gap-1 rounded-full bg-surface px-2 py-1 text-xs font-semibold text-text-primary"
          >
            <app-icon name="check-circle" [size]="14" class="text-success" /> Terminada
          </span>
        }
      </span>
      <span class="flex flex-1 flex-col gap-1.5 p-4">
        @if (item.tags.length) {
          <span class="flex flex-wrap gap-1.5">
            @for (tag of tags(); track tag) {
              <span class="rounded-full bg-primary/10 px-2 py-0.5 text-xs font-semibold text-primary-on-tint">{{ tag }}</span>
            }
          </span>
        }
        <span class="text-base font-bold leading-snug">{{ item.title }}</span>
        @if (item.summary) {
          <span class="line-clamp-2 text-sm text-text-secondary">{{ item.summary }}</span>
        }
        <span class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-text-secondary">
          <span>{{ item.meta }}</span>
          @if (item.rating; as rating) {
            <span class="inline-flex items-center gap-1">
              <app-icon name="star" [size]="12" class="fill-current text-warning" />
              <span class="sr-only">Calificación:</span>
              <strong class="font-bold text-text-primary">{{ average() }}</strong>
              ({{ rating.count }})
            </span>
          }
        </span>
        @if (item.state === 'started') {
          <span class="mt-auto flex flex-col gap-1.5 pt-2">
            <span class="block h-1.5 overflow-hidden rounded-full bg-text-secondary/15" aria-hidden="true">
              <span class="block h-full rounded-full bg-primary" [style.width.%]="item.percent"></span>
            </span>
            <span class="text-xs text-text-secondary">{{ item.progress }}</span>
          </span>
        }
      </span>
    </a>
  `,
  styles: `:host { display: block; min-width: 0; }`,
})
export class LearningRouteCardComponent {
  readonly card = input.required<RouteCardView>();

  /** Una ruta de muchas industrias no llena la tarjeta de etiquetas. */
  protected readonly tags = computed(() => {
    const { tags } = this.card();
    return tags.length > 3 ? [...tags.slice(0, 2), `+${tags.length - 2}`] : tags;
  });
  protected readonly average = computed(() =>
    (this.card().rating?.average ?? 0).toLocaleString('es-CO', {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    }),
  );
}
