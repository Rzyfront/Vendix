import { Component, DestroyRef, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { Subject, debounceTime, distinctUntilChanged, switchMap } from 'rxjs';
import { MultiSelectorComponent, MultiSelectorOption } from '../../../../../../shared/components';
import {
  StoreUserLookupService,
  StoreUserOption,
} from '../../../../../../shared/services/store-user-lookup.service';
import { MAX_LIST_VALUES } from './segment-conditions.utils';

/** People the lookup returns per search (its own limit). */
const PAGE = 20;
const SEARCH_DEBOUNCE_MS = 300;

/** Team members of the «Responsable» rule: several, searched on the server. */
@Component({
  selector: 'app-crm-segment-owner-select',
  standalone: true,
  imports: [FormsModule, MultiSelectorComponent],
  template: `
    <app-multi-selector
      ariaLabel="Responsable"
      placeholder="Elige una o varias personas"
      searchPlaceholder="Buscar persona del equipo..."
      size="sm"
      [maxSelected]="max"
      [options]="options()"
      [ngModel]="values()"
      (ngModelChange)="valuesChange.emit($event.map(asText))"
      (searchChange)="search$.next($event)"
    ></app-multi-selector>
  `,
})
export class SegmentOwnerSelectComponent {
  private readonly lookup = inject(StoreUserLookupService);
  private readonly destroyRef = inject(DestroyRef);

  readonly values = input.required<string[]>();
  readonly valuesChange = output<string[]>();

  protected readonly max = MAX_LIST_VALUES;
  protected readonly search$ = new Subject<string>();
  /** Everyone seen so far, so chips keep their name while the search changes. */
  private readonly known = signal<ReadonlyMap<string, string>>(new Map());
  private readonly requested = new Set<string>();

  protected readonly options = computed<MultiSelectorOption[]>(() =>
    [...this.known()].map(([value, label]) => ({ value, label })),
  );

  constructor() {
    this.search$
      .pipe(
        debounceTime(SEARCH_DEBOUNCE_MS),
        distinctUntilChanged(),
        switchMap((term) => this.lookup.search(term, { limit: PAGE, mode: 'staff' })),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((people) => this.remember(people));

    // A saved rule only brings ids: ask for the names it does not know yet.
    effect(() => {
      const missing = this.values().filter(
        (id) => !untracked(this.known).has(id) && !this.requested.has(id),
      );
      for (const id of missing) {
        this.requested.add(id);
        this.lookup
          .getById(Number(id), { mode: 'staff' })
          .pipe(takeUntilDestroyed(this.destroyRef))
          .subscribe((person) => this.remember([person ?? { id: Number(id), name: '(persona eliminada)' }]));
      }
    });
  }

  protected asText(value: string | number): string {
    return String(value);
  }

  private remember(people: readonly StoreUserOption[]): void {
    this.known.update(
      (known) => new Map([...known, ...people.map((person): [string, string] => [String(person.id), person.name])]),
    );
  }
}
