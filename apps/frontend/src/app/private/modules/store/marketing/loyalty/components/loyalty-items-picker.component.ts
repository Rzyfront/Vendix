import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormControl, ReactiveFormsModule } from '@angular/forms';
import { Observable, Subject, catchError, debounceTime, of, switchMap } from 'rxjs';

import { MultiSelectorComponent, type MultiSelectorOption } from '../../../../../../shared/components';
import { LoyaltyEditorStore, type LoyaltyItemKind } from '../services/loyalty-editor.store';
import { LoyaltyService, type LoyaltyNamed } from '../services/loyalty.service';

/** The products or the categories that earn a stamp. */
@Component({
  selector: 'app-loyalty-items-picker',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ReactiveFormsModule, MultiSelectorComponent],
  host: { class: 'block' },
  template: `
    <app-multi-selector
      [label]="label()"
      [ariaLabel]="label()"
      placeholder="Escoger…"
      [options]="options()"
      [maxSelected]="kind() === 'products' ? 200 : 50"
      [errorText]="error()"
      [formControl]="control"
      (searchChange)="search$.next($event)"
      (valueChange)="picked.emit(ids($event))"
    />
  `,
})
export class LoyaltyItemsPickerComponent {
  private readonly api = inject(LoyaltyService);
  private readonly editor = inject(LoyaltyEditorStore);

  readonly kind = input<LoyaltyItemKind>('products');
  readonly label = input.required<string>();
  /** Empty: the current store. */
  readonly storeId = input<number>();
  readonly value = input.required<number[]>();
  /** Names of what is already saved. */
  readonly known = input<LoyaltyNamed[]>([]);
  readonly picked = output<number[]>();

  protected readonly control = new FormControl<(string | number)[]>([], { nonNullable: true });
  protected readonly search$ = new Subject<string>();
  protected readonly error = signal('');
  private readonly seen = signal<LoyaltyNamed[]>([]);

  /** What was found stays in the list, so nothing chosen loses its name. */
  protected readonly options = computed<MultiSelectorOption[]>(() => {
    const chosen = this.editor.namesOf(this.kind(), this.value());
    const names = new Map([...this.known(), ...chosen, ...this.seen()].map(({ id, name }) => [id, name]));
    return [...names].map(([value, label]) => ({ value, label }));
  });

  constructor() {
    effect(() => this.control.setValue(this.value(), { emitEvent: false }));
    this.search$
      .pipe(
        debounceTime(250),
        switchMap((text) => {
          const rows: Observable<LoyaltyNamed[]> =
            this.kind() === 'products'
              ? this.api.earnProducts(text, this.storeId())
              : this.api.categories(text);
          return rows.pipe(catchError(() => of(null)));
        }),
        takeUntilDestroyed(),
      )
      .subscribe((rows) => {
        this.error.set(rows ? '' : 'No se pudo cargar la lista.');
        if (!rows) return;
        this.seen.update((seen) => [...seen, ...rows]);
        this.editor.remember(this.kind(), rows);
      });
  }

  protected ids(values: (string | number)[]): number[] {
    return values.map(Number);
  }
}
