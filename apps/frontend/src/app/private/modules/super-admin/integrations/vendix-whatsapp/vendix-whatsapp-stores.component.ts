import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, input, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { finalize } from 'rxjs';

import { parseApiError } from '../../../../../core/utils/parse-api-error';
import {
  ButtonComponent,
  InputComponent,
  InputsearchComponent,
  PaginationComponent,
  ToastService,
  ToggleComponent,
} from '../../../../../shared/components';
import { ChannelStore, VendixWhatsappAdminService } from './vendix-whatsapp-admin.service';
import { initialPageSize } from '../../../../../shared/utils/panel-reading.util';

const PAGE_SIZE = 20;

/** Stores on the WhatsApp of Vendix: this month's use, own limit and switch of each one. */
@Component({
  selector: 'app-vendix-whatsapp-stores',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  imports: [
    FormsModule,
    ButtonComponent,
    InputComponent,
    InputsearchComponent,
    PaginationComponent,
    ToggleComponent,
  ],
  template: `
    <section class="rounded-2xl border border-border bg-surface" aria-labelledby="wa-stores">
      <div class="flex flex-col gap-3 border-b border-border p-4 md:flex-row md:items-center">
        <h2 id="wa-stores" class="min-w-0 flex-1 text-sm font-bold text-text-primary">Tiendas</h2>
        <app-inputsearch
          class="w-full md:w-72"
          size="sm"
          placeholder="Buscar tienda"
          ariaLabel="Buscar tienda"
          (searchChange)="find($event)"
        />
      </div>
      @if (error()) {
        <div class="flex flex-wrap items-center gap-3 p-4" role="alert">
          <p class="min-w-0 flex-1 text-sm text-text-primary">{{ error() }}</p>
          <app-button variant="outline" size="sm" (clicked)="load()">Reintentar</app-button>
        </div>
      } @else if (stores(); as list) {
        <ul class="divide-y divide-border">
          @for (store of list; track store.store_id) {
            <li class="flex flex-col gap-3 p-4 md:flex-row md:items-center" data-testid="whatsapp-store">
              <div class="min-w-0 flex-1">
                <p class="truncate text-sm font-semibold text-text-primary">{{ store.name }}</p>
                <p class="truncate text-xs text-text-secondary">{{ store.organization_name }}</p>
                <p class="text-xs text-text-secondary">
                  {{ count(store.messages) }} de {{ count(store.effective_limit) }} mensajes este mes · US$
                  {{ money(store.cost_usd) }}
                </p>
                @if (!store.enabled && !store.assistant_enabled) {
                  <p class="text-xs text-text-secondary">La tienda no lo ha encendido</p>
                }
              </div>
              <div class="flex flex-wrap items-center gap-2">
                <app-input
                  class="w-36"
                  size="sm"
                  inputMode="numeric"
                  placeholder="Tope general"
                  [ariaLabel]="'Tope mensual de ' + fullName(store)"
                  [disabled]="busy() || readOnly()"
                  [ngModel]="limit(store)"
                  (ngModelChange)="typeLimit(store, $event)"
                />
                @if (changed(store)) {
                  <app-button size="sm" [disabled]="busy() || !valid(store)" (clicked)="saveLimit(store)">
                    Guardar
                  </app-button>
                }
                <app-toggle
                  [ariaLabel]="'Permitir en ' + fullName(store)"
                  [checked]="!store.blocked"
                  [disabled]="busy() || readOnly()"
                  (toggled)="allow(store, $event)"
                />
              </div>
            </li>
          } @empty {
            <li class="p-4 text-sm text-text-secondary">
              {{ search() ? 'Sin resultados' : 'Ninguna tienda lo ha encendido.' }}
            </li>
          }
        </ul>
        @if (pages() > 1) {
          <div class="border-t border-border p-4">
            <app-pagination
              [currentPage]="page()"
              [totalPages]="pages()"
              [total]="total()"
              [limit]="pageSize"
              (pageChange)="go($event)"
            />
          </div>
        }
      } @else {
        <p class="p-4 text-sm text-text-secondary" role="status">Cargando…</p>
      }
    </section>
  `,
})
export class VendixWhatsappStoresComponent {
  private readonly api = inject(VendixWhatsappAdminService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly readOnly = input(false);

  protected readonly pageSize = initialPageSize(PAGE_SIZE);
  readonly stores = signal<ChannelStore[] | null>(null);
  protected readonly total = signal(0);
  readonly page = signal(1);
  readonly search = signal('');
  protected readonly error = signal('');
  protected readonly busy = signal(false);
  protected readonly pages = computed(() => Math.ceil(this.total() / this.pageSize));
  /** Limits typed and not saved yet, by store. */
  private readonly limits = signal<Record<number, string>>({});
  private loadRun = 0;

  constructor() {
    this.load();
  }

  load(): void {
    const run = ++this.loadRun;
    this.error.set('');
    this.api
      .stores(this.page(), this.pageSize, this.search())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ stores, total }) => {
          if (run !== this.loadRun) return;
          this.stores.set(stores);
          this.total.set(total);
        },
        error: (error: unknown) => {
          if (run === this.loadRun) this.error.set(parseApiError(error).userMessage);
        },
      });
  }

  find(text: string): void {
    if (text.trim() === this.search()) return;
    this.search.set(text.trim());
    this.go(1);
  }

  go(page: number): void {
    this.page.set(page);
    this.limits.set({});
    this.load();
  }

  allow(store: ChannelStore, allowed: boolean): void {
    this.patch(store, { blocked: !allowed });
    this.save(store, { blocked: !allowed }, () => this.patch(store, { blocked: store.blocked }));
  }

  // ── Limit: empty = the general one ────────────────────────────────────────

  protected limit(store: ChannelStore): string {
    return this.limits()[store.store_id] ?? savedLimit(store);
  }

  typeLimit(store: ChannelStore, value: string | number | null): void {
    this.limits.update((limits) => ({ ...limits, [store.store_id]: String(value ?? '').trim() }));
  }

  protected changed(store: ChannelStore): boolean {
    return this.limit(store) !== savedLimit(store);
  }

  protected valid(store: ChannelStore): boolean {
    const typed = this.limit(store);
    return typed === '' || (/^\d+$/.test(typed) && Number(typed) <= 1_000_000);
  }

  saveLimit(store: ChannelStore): void {
    if (!this.valid(store)) return;
    const typed = this.limit(store);
    this.save(store, { monthly_limit: typed === '' ? null : Number(typed) });
  }

  protected fullName({ name, organization_name }: ChannelStore): string {
    return `${name}, ${organization_name}`;
  }

  protected count(value: number): string {
    return value.toLocaleString('es-CO');
  }

  protected money(value: number): string {
    return value.toLocaleString('es-CO', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  private patch({ store_id }: ChannelStore, change: Partial<ChannelStore>): void {
    this.stores.update(
      (stores) => stores && stores.map((row) => (row.store_id === store_id ? { ...row, ...change } : row)),
    );
  }

  private save(
    store: ChannelStore,
    change: { blocked?: boolean; monthly_limit?: number | null },
    undo?: () => void,
  ): void {
    if (this.busy()) return;
    this.busy.set(true);
    this.api
      .updateStore(store.store_id, change)
      .pipe(
        finalize(() => this.busy.set(false)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: () => {
          if (change.monthly_limit !== undefined) {
            this.limits.update(({ [store.store_id]: _saved, ...rest }) => rest);
          }
          // Its effective limit is resolved by the server.
          this.load();
        },
        error: (error: unknown) => {
          undo?.();
          this.toast.error(parseApiError(error).userMessage);
        },
      });
  }
}

function savedLimit({ monthly_limit }: ChannelStore): string {
  return monthly_limit === null ? '' : String(monthly_limit);
}
