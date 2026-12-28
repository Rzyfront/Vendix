import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  linkedSignal,
  output,
  signal,
} from '@angular/core';

import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import { activeStoreId } from '../../../../../core/utils/store-scoped-cache';
import {
  ButtonComponent,
  IconComponent,
  ToastService,
} from '../../../../../shared/components/index';
import type { FilterValues } from '../../../../../shared/components/options-dropdown/options-dropdown.interfaces';
import {
  MAX_SAVED_FILTERS,
  activeFilterValues,
  parseSavedFilters,
  withSavedFilter,
  type SavedOrderFilter,
} from './orders-bulk-filters.util';

/**
 * QUI-1412 — filtros que la persona guarda para volver a usarlos con un toque.
 * Quedan en este navegador, separados por tienda y por usuario.
 */
@Component({
  selector: 'app-orders-bulk-saved-filters',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ButtonComponent, IconComponent],
  host: { class: 'block' },
  template: `
    @if (saved().length || hasFilters()) {
      <div
        class="flex flex-wrap items-center gap-1.5"
        role="group"
        aria-label="Filtros guardados"
      >
        @for (item of saved(); track item.name) {
          <span
            class="inline-flex min-h-8 max-w-full items-center rounded-full border border-border bg-background text-xs text-text-primary"
          >
            <button
              type="button"
              class="min-h-8 truncate rounded-l-full pl-3 pr-1 font-medium hover:text-primary"
              (click)="chosen.emit(item.values)"
            >
              {{ item.name }}
            </button>
            <button
              type="button"
              class="flex min-h-8 items-center rounded-r-full pl-1 pr-2.5 text-text-secondary hover:text-error"
              [attr.aria-label]="'Borrar el filtro guardado ' + item.name"
              (click)="remove(item.name)"
            >
              <app-icon name="x" [size]="12" />
            </button>
          </span>
        }

        @if (naming()) {
          <form
            class="flex min-w-0 flex-1 items-center gap-1.5"
            (submit)="$event.preventDefault(); save()"
          >
            <input
              type="text"
              class="min-h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-2 text-xs outline-none focus:border-primary sm:max-w-56"
              placeholder="Nombre del filtro"
              aria-label="Nombre del filtro"
              maxlength="40"
              [value]="name()"
              (input)="name.set($any($event.target).value)"
            />
            <app-button type="submit" size="xsm" [disabled]="!name().trim()">
              Guardar
            </app-button>
            <app-button variant="ghost" size="xsm" (clicked)="naming.set(false)">
              Cancelar
            </app-button>
          </form>
        } @else if (hasFilters()) {
          <app-button variant="ghost" size="xsm" (clicked)="startNaming()">
            <app-icon slot="icon" name="save" [size]="13" />
            Guardar este filtro
          </app-button>
        }
      </div>
    }
  `,
})
export class OrdersBulkSavedFiltersComponent {
  private readonly auth = inject(AuthFacade);
  private readonly toast = inject(ToastService);

  readonly values = input.required<FilterValues>();
  readonly chosen = output<FilterValues>();

  readonly naming = signal(false);
  readonly name = signal('');

  private readonly storageKey = computed(
    () =>
      `vendix_orders_bulk_filters_${activeStoreId(this.auth) ?? 0}_${this.auth.user()?.id ?? 0}`,
  );
  readonly saved = linkedSignal<SavedOrderFilter[]>(() =>
    this.read(this.storageKey()),
  );
  readonly hasFilters = computed(
    () => Object.keys(activeFilterValues(this.values())).length > 0,
  );

  startNaming(): void {
    this.name.set('');
    this.naming.set(true);
  }

  save(): void {
    const name = this.name().trim();
    if (!name) return;
    const next = withSavedFilter(this.saved(), name, this.values());
    if (next.length > MAX_SAVED_FILTERS) {
      this.toast.warning(
        `Puedes guardar hasta ${MAX_SAVED_FILTERS} filtros. Borra alguno para guardar otro.`,
      );
      return;
    }
    this.write(next);
    this.naming.set(false);
  }

  remove(name: string): void {
    this.write(this.saved().filter((item) => item.name !== name));
  }

  private read(key: string): SavedOrderFilter[] {
    try {
      return parseSavedFilters(localStorage.getItem(key));
    } catch {
      return [];
    }
  }

  private write(next: SavedOrderFilter[]): void {
    try {
      localStorage.setItem(this.storageKey(), JSON.stringify(next));
      this.saved.set(next);
    } catch {
      this.toast.error('Este navegador no permite guardar el filtro.');
    }
  }
}
