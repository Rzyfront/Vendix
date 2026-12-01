import {
  Component,
  ChangeDetectionStrategy,
  ElementRef,
  HostListener,
  OnInit,
  DestroyRef,
  effect,
  forwardRef,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import {
  ControlValueAccessor,
  NG_VALUE_ACCESSOR,
  FormsModule,
} from '@angular/forms';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Subject, debounceTime, distinctUntilChanged, of, switchMap, tap } from 'rxjs';
import { catchError } from 'rxjs/operators';
import { IconComponent } from '../icon/icon.component';
import {
  StoreUserLookupService,
  StoreUserOption,
} from '../../services/store-user-lookup.service';

const SEARCH_DEBOUNCE_MS = 300;

/**
 * Single store-scoped user selector.
 *
 * - Standalone, OnPush, zoneless + signals.
 * - ControlValueAccessor whose value is the selected user id (`number | null`).
 * - Remote debounced search via {@link StoreUserLookupService}.
 *
 * The search pattern mirrors the organization `user-select` component, but this
 * one is store-scoped and a proper CVA (instead of a `model()`), so it can be
 * driven by reactive forms in the remision / planilla / vehicle flows.
 *
 * B9 — also exposes a non-CVA `value` input / `valueChange` output pair
 * (same convention as the shared `app-selector`), for callers that hold the
 * selection as a plain signal instead of a `FormControl` (e.g. the POS
 * payment-collector's waiter-tip picker). Both channels can coexist: CVA
 * consumers keep using `[formControl]`/`formControlName`/`ngModel` and never
 * touch `[value]`.
 */
@Component({
  selector: 'app-store-user-select',
  standalone: true,
  imports: [FormsModule, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [
    {
      provide: NG_VALUE_ACCESSOR,
      useExisting: forwardRef(() => StoreUserSelectComponent),
      multi: true,
    },
  ],
  template: `
    <div class="relative">
      @if (selected(); as user) {
        <!-- Selected user chip -->
        <div
          class="flex items-center justify-between p-2 border border-border rounded-lg bg-[var(--color-surface)] hover:bg-[var(--color-surface-hover)] transition-colors"
          [class.opacity-50]="isDisabled()"
          [class.cursor-pointer]="!isDisabled()"
          [class.cursor-not-allowed]="isDisabled()"
          (click)="openDropdown()"
        >
          <div class="flex items-center gap-2 min-w-0">
            <div
              class="w-8 h-8 rounded-full overflow-hidden bg-primary-50 text-primary-600 flex items-center justify-center shrink-0"
            >
              @if (user.avatar_url) {
                <img
                  [src]="user.avatar_url"
                  [alt]="user.name"
                  class="w-full h-full object-cover"
                />
              } @else {
                <span class="text-xs font-bold">{{ initial(user.name) }}</span>
              }
            </div>
            <div class="min-w-0">
              <p class="text-sm font-medium text-[var(--color-text-primary)] truncate">
                {{ user.name }}
              </p>
              @if (user.email) {
                <p class="text-xs text-[var(--color-text-secondary)] truncate">
                  {{ user.email }}
                </p>
              }
            </div>
          </div>
          @if (!isDisabled()) {
            <button
              type="button"
              (click)="clear($event)"
              class="p-1 text-[var(--color-text-secondary)] hover:text-[var(--color-destructive)] shrink-0"
              aria-label="Quitar usuario"
            >
              <app-icon name="x" [size]="14" />
            </button>
          }
        </div>
      } @else {
        <!-- Search input -->
        <div class="relative">
          <input
            type="text"
            [placeholder]="placeholder()"
            [disabled]="isDisabled()"
            [ngModel]="query()"
            (ngModelChange)="onQueryChange($event)"
            (focus)="openDropdown()"
            (keydown.escape)="closeDropdown()"
            class="w-full px-3 py-2 pr-8 text-sm border border-border rounded-lg bg-[var(--color-surface)] text-[var(--color-text-primary)] focus:outline-none focus:ring-2 focus:ring-[var(--color-ring)] focus:border-[var(--color-primary)] placeholder-[var(--color-text-secondary)] disabled:opacity-50 disabled:cursor-not-allowed"
          />
          <app-icon
            name="search"
            [size]="14"
            class="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--color-text-secondary)] pointer-events-none"
          />
        </div>
      }

      <!-- Dropdown -->
      @if (isOpen() && !selected()) {
        <div
          class="absolute z-[10000] top-full left-0 right-0 mt-1 bg-[var(--color-surface)] border border-border rounded-lg shadow-lg max-h-64 overflow-y-auto"
        >
          @if (isLoading()) {
            <div class="flex items-center justify-center gap-2 p-4 text-sm text-[var(--color-text-secondary)]">
              <app-icon name="loader-2" [size]="16" [spin]="true" />
              Buscando...
            </div>
          } @else if (results().length === 0) {
            <div class="p-4 text-center text-sm text-[var(--color-text-secondary)]">
              @if (query().trim()) {
                No se encontraron usuarios
              } @else {
                Escribe para buscar usuarios
              }
            </div>
          } @else {
            @for (user of results(); track user.id) {
              <button
                type="button"
                class="w-full flex items-center gap-3 px-3 py-2 hover:bg-primary-50 transition-colors text-left"
                (mousedown)="select(user)"
              >
                <div
                  class="w-8 h-8 rounded-full overflow-hidden bg-primary-50 text-primary-600 flex items-center justify-center shrink-0"
                >
                  @if (user.avatar_url) {
                    <img
                      [src]="user.avatar_url"
                      [alt]="user.name"
                      class="w-full h-full object-cover"
                    />
                  } @else {
                    <span class="text-xs font-bold">{{ initial(user.name) }}</span>
                  }
                </div>
                <div class="min-w-0 flex-1">
                  <p class="text-sm font-medium text-[var(--color-text-primary)] truncate">
                    {{ user.name }}
                  </p>
                  @if (user.email) {
                    <p class="text-xs text-[var(--color-text-secondary)] truncate">
                      {{ user.email }}
                    </p>
                  }
                </div>
              </button>
            }
          }
        </div>
      }
    </div>
  `,
  styles: [
    `
      :host {
        display: block;
        position: relative;
      }
    `,
  ],
})
export class StoreUserSelectComponent implements ControlValueAccessor, OnInit {
  private readonly lookup = inject(StoreUserLookupService);
  private readonly elementRef = inject(ElementRef);
  private readonly destroyRef = inject(DestroyRef);
  private readonly searchSubject = new Subject<string>();

  readonly placeholder = input<string>('Buscar usuario...');
  readonly disabled = input<boolean>(false);
  /** User ids to exclude from search results (e.g. an already-chosen driver). */
  readonly excludeIds = input<number[]>([]);
  /**
   * Only list users carrying this role (server-side `role`, default mode only),
   * e.g. `'carrier'` for the dispatch-route carrier picker. Empty = no filter.
   */
  readonly role = input<string | null>(null);
  /**
   * B9 — `'staff'` routes search/resolve through the `store:pos:access`-gated
   * `staff-lookup` endpoint (see {@link StoreUserLookupService}) instead of
   * the default `store:users:read`-gated one. Use `'staff'` for any picker
   * reachable by cashier/waiter.
   */
  readonly lookupMode = input<'default' | 'staff'>('default');
  /** Non-CVA selection channel (plain signal consumers). See class doc. */
  readonly value = input<number | null>(null);
  /**
   * Name of the person behind `value` when the caller already knows it; saves
   * the lookup round-trip. Without it the id is resolved through the API.
   */
  readonly valueLabel = input<string | null>(null);
  readonly valueChange = output<number | null>();

  // Signal UI state (zoneless-safe)
  readonly query = signal<string>('');
  readonly selected = signal<StoreUserOption | null>(null);
  readonly results = signal<StoreUserOption[]>([]);
  readonly isLoading = signal<boolean>(false);
  readonly isOpen = signal<boolean>(false);
  /** Disabled flag written by reactive forms via `setDisabledState`. */
  private readonly disabledState = signal<boolean>(false);

  // ControlValueAccessor callbacks
  private onChange: (value: number | null) => void = () => {};
  private onTouched: () => void = () => {};

  /**
   * B9 — whether `[value]` has ever carried a non-null id. Plain field (not a
   * signal): it must NOT become a dependency of `syncValueInput` below — the
   * effect is only allowed to depend on `this.value()`.
   *
   * Consumers that use this component as a CVA (`formControlName`/`ngModel`,
   * the 5 form screens) never bind `[value]` at all, so it stays at its
   * default `null` forever. Without this flag, that default is
   * indistinguishable from "the caller explicitly cleared it", and the effect
   * would `selected.set(null)` right after every `writeValue()`/`select()` —
   * see the regression this fixes.
   */
  private receivedValueInput = false;

  /**
   * Id whose name is being fetched. A late answer is applied only while it is
   * still the latest requested id, so it never overwrites a person the user
   * picked (or cleared) in the meantime.
   */
  private resolvingId: number | null = null;

  /**
   * B9 — mirrors `writeValue` for the non-CVA `value` input: resolves the
   * incoming id to a name once (skips when it already matches `selected()`,
   * so it never fights the user's own in-progress `select()`).
   *
   * Depends ONLY on `this.value()` — `selected()` is read via `untracked()`
   * so this effect never re-runs just because CVA's `writeValue()`/`select()`
   * changed `selected` (that used to make the effect re-fire, read the
   * never-bound `value()` as `null`, and wipe out the CVA selection).
   * While `[value]` has never carried a non-null id (CVA mode), the effect is
   * a no-op: it never touches `selected` at all.
   */
  private readonly syncValueInput = effect(() => {
    const id = this.value();
    if (id == null) {
      if (!this.receivedValueInput) return; // CVA mode: `[value]` isn't bound — don't touch it.
      this.resolvingId = null;
      if (untracked(() => this.selected()) !== null) this.selected.set(null);
      return;
    }
    this.receivedValueInput = true;
    if (untracked(() => this.selected())?.id === id) {
      this.resolvingId = null;
      return;
    }
    const label = untracked(() => this.valueLabel());
    if (label) {
      this.resolvingId = null;
      this.selected.set({ id, name: label });
      return;
    }
    this.resolve(id);
  });

  ngOnInit(): void {
    this.searchSubject
      .pipe(
        debounceTime(SEARCH_DEBOUNCE_MS),
        distinctUntilChanged(),
        tap(() => this.isLoading.set(true)),
        switchMap((term) =>
          this.lookup
            .search(term, {
              excludeIds: this.excludeIds(),
              mode: this.lookupMode(),
              ...(this.role() ? { role: this.role() ?? undefined } : {}),
            })
            .pipe(catchError(() => of([] as StoreUserOption[]))),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((options) => {
        this.isLoading.set(false);
        this.results.set(options);
      });
  }

  // ── ControlValueAccessor ──────────────────────────────────────────────
  writeValue(value: number | null): void {
    if (value == null) {
      this.resolvingId = null;
      this.selected.set(null);
      // QUI-480: el formulario se reconstruye con el componente ya montado y
      // Angular llama writeValue(null); sin esto el texto buscado persiste entre
      // aperturas. Se reinicia también el distinctUntilChanged del buscador.
      this.query.set('');
      this.results.set([]);
      this.isOpen.set(false);
      this.searchSubject.next('');
      return;
    }
    if (this.selected()?.id === value) {
      this.resolvingId = null;
      return;
    }
    // Resolve name/avatar for the incoming id.
    this.resolve(value);
  }

  /**
   * Fetches the name of `id` and shows it. `Usuario #id` is only the last
   * resort, when the person no longer exists in the store.
   */
  private resolve(id: number): void {
    this.resolvingId = id;
    this.lookup
      .getById(id, { mode: this.lookupMode() })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((user) => {
        if (this.resolvingId !== id) return;
        this.resolvingId = null;
        this.selected.set(user ?? { id, name: `Usuario #${id}` });
      });
  }

  registerOnChange(fn: (value: number | null) => void): void {
    this.onChange = fn;
  }

  registerOnTouched(fn: () => void): void {
    this.onTouched = fn;
  }

  setDisabledState(isDisabled: boolean): void {
    this.disabledState.set(isDisabled);
  }

  isDisabled(): boolean {
    return this.disabled() || this.disabledState();
  }

  // ── UI handlers ───────────────────────────────────────────────────────
  onQueryChange(term: string): void {
    this.query.set(term);
    this.isOpen.set(true);
    this.searchSubject.next(term);
  }

  openDropdown(): void {
    if (this.isDisabled()) return;
    this.isOpen.set(true);
    if (!this.selected()) {
      this.searchSubject.next(this.query());
    }
  }

  closeDropdown(): void {
    this.isOpen.set(false);
  }

  select(user: StoreUserOption): void {
    this.resolvingId = null;
    this.selected.set(user);
    this.query.set('');
    this.results.set([]);
    this.isOpen.set(false);
    this.onChange(user.id);
    this.onTouched();
    this.valueChange.emit(user.id);
  }

  clear(event: Event): void {
    event.stopPropagation();
    if (this.isDisabled()) return;
    this.resolvingId = null;
    this.selected.set(null);
    this.query.set('');
    this.results.set([]);
    this.onChange(null);
    this.onTouched();
    this.valueChange.emit(null);
  }

  initial(name: string): string {
    return (name?.charAt(0) || '?').toUpperCase();
  }

  @HostListener('document:click', ['$event'])
  onDocumentClick(event: MouseEvent): void {
    if (!this.isOpen()) return;
    const path = event.composedPath();
    const isInside = path.some((node) => node === this.elementRef.nativeElement);
    if (!isInside) {
      this.isOpen.set(false);
      this.onTouched();
    }
  }
}
