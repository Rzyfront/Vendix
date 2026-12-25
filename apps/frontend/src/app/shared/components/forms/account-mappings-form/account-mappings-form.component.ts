import {
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { CommonModule } from '@angular/common';
import { FormControl, FormRecord, ReactiveFormsModule } from '@angular/forms';

import { AccountSelectComponent } from '../../account-select/account-select.component';
import { ChartAccountScope } from '../../../services/chart-account-lookup.service';
import { ButtonComponent } from '../../button/button.component';
import { IconComponent } from '../../icon/icon.component';
import { ToggleComponent } from '../../toggle/toggle.component';
import { IconName } from '../../icon/icons.registry';
import {
  MAPPING_GROUP_DEFINITIONS,
  mappingGroupFor,
} from '../../../../private/modules/store/accounting/components/shared/mapping-groups';

/** Key of the bucket for concepts no flow claims (never hidden in the wizard). */
const OTHER_GROUP_KEY = 'other';

interface MappingFormGroup {
  key: string;
  label: string;
  icon: IconName;
  defs: MappingKeyDef[];
  total: number;
}

export interface MappingKeyDef {
  key: string;
  label: string;
  /** PUC classes the picker offers for this key (empty or absent = any). */
  allowedPrefixes?: readonly string[];
  /** Member of a balance group: it uses another concept's account, so no selector. */
  followsNote?: string | null;
}

/** One line under a row (state of the concept, set by the parent). */
export interface MappingRowNote {
  tone: 'success' | 'info' | 'error' | 'warning';
  text: string;
  /** r9 H8: a change not saved yet: clock icon (never «resolved»). */
  pending?: boolean;
}

export interface AccountMappingsValue {
  mappings: Record<string, number | string | null>;
}

@Component({
  selector: 'app-account-mappings-form',
  standalone: true,
  imports: [
    CommonModule,
    ReactiveFormsModule,
    AccountSelectComponent,
    ButtonComponent,
    IconComponent,
    ToggleComponent,
  ],
  template: `
    <form [formGroup]="form" class="space-y-3">
      <div class="flex items-center justify-between mb-2">
        <p class="text-sm text-text-secondary">
          Elige una cuenta del PUC para cada operación contable.
        </p>
        <app-button
          variant="outline"
          size="sm"
          [disabled]="disabled()"
          (clicked)="applyDefaultsClicked.emit()"
        >
          <app-icon slot="icon" name="refresh-cw" [size]="14"></app-icon>
          Volver a las cuentas del sistema
        </app-button>
      </div>

      <label
        class="inline-flex items-center gap-2 text-sm text-text-secondary cursor-pointer"
        data-only-pending
      >
        <app-toggle
          [checked]="onlyPending()"
          [ariaLabel]="onlyPendingLabel()"
          (toggled)="onlyPending.set($event)"
        ></app-toggle>
        <span>Solo las que requieren elección</span>
        @if (pendingCount() > 0) {
          <span class="text-xs font-medium text-warning">({{ pendingCount() }})</span>
        }
      </label>

      <div class="space-y-3">
        @for (group of visibleGroups(); track group.key) {
          <section class="space-y-2" [attr.data-group-header]="group.key">
            <button
              type="button"
              class="w-full flex items-center gap-2 text-left text-sm font-semibold text-text-primary"
              [attr.aria-expanded]="!collapsed().has(group.key)"
              (click)="toggleGroup(group.key)"
            >
              <app-icon [name]="group.icon" [size]="14"></app-icon>
              <span>{{ group.label }}</span>
              <span class="text-xs font-normal text-text-secondary">
                {{ group.defs.length }}{{ group.defs.length !== group.total ? ' de ' + group.total : '' }}
              </span>
              <app-icon
                class="ml-auto"
                [name]="collapsed().has(group.key) ? 'chevron-right' : 'chevron-down'"
                [size]="14"
              ></app-icon>
            </button>
            @if (!collapsed().has(group.key)) {
              @for (def of group.defs; track def.key) {
                <div
                  class="grid grid-cols-1 md:grid-cols-[1fr_2fr] gap-2 md:items-center p-2 border border-border rounded-lg"
                >
                  <label class="text-sm text-text-primary md:font-medium" data-row-label>
                    {{ def.label }}
                  </label>
                  @if (def.followsNote; as follows) {
                    <p class="flex items-start gap-1 text-xs text-text-secondary">
                      <app-icon name="link" [size]="12"></app-icon>
                      <span>{{ follows }}</span>
                    </p>
                  } @else {
                    <app-account-select
                      [formControlName]="def.key"
                      [scope]="scope()"
                      [storeId]="storeId()"
                      [allowedPrefixes]="def.allowedPrefixes ?? []"
                      [clearable]="false"
                      placeholder="Elige una cuenta"
                    ></app-account-select>
                  }
                  @if (rowNotes()[def.key]; as note) {
                    <p
                      class="md:col-start-2 flex items-start gap-1 text-xs font-medium"
                      [class.text-success]="note.tone === 'success'"
                      [class.text-error]="note.tone === 'error'"
                      [class.text-warning]="note.tone === 'warning'"
                      [style.color]="note.tone === 'info' ? 'var(--color-info)' : null"
                    >
                      <app-icon
                        [name]="note.pending ? 'clock' : note.tone === 'success' || note.tone === 'info' ? 'check-circle' : 'alert-triangle'"
                        [size]="12"
                      ></app-icon>
                      <span>{{ note.text }}</span>
                    </p>
                  }
                </div>
              }
            }
          </section>
        }

        @if (mappingKeys().length === 0) {
          <p class="text-sm text-text-secondary text-center py-4">
            No hay claves de mapeo definidas.
          </p>
        } @else if (visibleGroups().length === 0) {
          <p class="text-sm text-text-secondary text-center py-4">
            Ningún concepto requiere tu elección.
          </p>
        }
      </div>
    </form>
  `,
})
export class AccountMappingsFormComponent {
  readonly initialValue = input<Partial<AccountMappingsValue> | null>(null);
  readonly disabled = input<boolean>(false);
  readonly mappingKeys = input<MappingKeyDef[]>([]);
  /** Per-key line under the row (state, «Requiere tu elección», …). */
  readonly rowNotes = input<Record<string, MappingRowNote>>({});
  /**
   * Which controller answers the account lookup. Forwarded to every row.
   *
   * There is no `availableAccounts` input any more: each row now searches the
   * chart of accounts server-side through `app-account-select`, so the parent
   * no longer has to pull the whole catalog up front just to fill dropdowns.
   */
  readonly scope = input<ChartAccountScope>('store');
  readonly storeId = input<number | null>(null);

  readonly valueChange = output<AccountMappingsValue>();
  readonly validityChange = output<boolean>();
  readonly applyDefaultsClicked = output<void>();

  readonly valid = signal(true);

  /** L40: «Solo las que requieren elección» (rows whose line asks for a choice). */
  readonly onlyPending = signal(false);
  readonly collapsed = signal<ReadonlySet<string>>(new Set());

  /** A row asks for a choice when its line is a warning/error, not a saved or pending change. */
  private requiresChoice(key: string): boolean {
    const note = this.rowNotes()[key];
    return !!note && !note.pending && (note.tone === 'warning' || note.tone === 'error');
  }

  private readonly pendingKeys = computed(() =>
    this.mappingKeys()
      .filter((d) => !d.followsNote && this.requiresChoice(d.key))
      .map((d) => d.key),
  );

  readonly pendingCount = computed(() => this.pendingKeys().length);

  /** Nombre accesible del toggle: el mismo texto visible, con el contador. */
  readonly onlyPendingLabel = computed(() => {
    const count = this.pendingCount();
    return `Solo las que requieren elección${count > 0 ? ` (${count})` : ''}`;
  });

  /**
   * Filas que muestra el filtro, congeladas al encenderlo (`null` = apagado):
   * al elegir cuenta la fila deja de estar pendiente, pero sigue a la vista.
   * Solo se recalcula al volver a encenderlo o al recargar los datos
   * (`mappingKeys` / `initialValue`); por eso las notas se leen sin rastrear.
   */
  private readonly frozenKeys = computed<ReadonlySet<string> | null>(() => {
    if (!this.onlyPending()) return null;
    this.mappingKeys();
    this.initialValue();
    return new Set(untracked(this.pendingKeys));
  });

  /** Flows from `MAPPING_GROUP_DEFINITIONS` (same as Mapeos de tienda) + «Otros». */
  readonly visibleGroups = computed<MappingFormGroup[]>(() => {
    const frozen = this.frozenKeys();
    const buckets = new Map<string, MappingFormGroup>();
    for (const def of MAPPING_GROUP_DEFINITIONS) {
      buckets.set(def.key, { key: def.key, label: def.label, icon: def.icon, defs: [], total: 0 });
    }
    buckets.set(OTHER_GROUP_KEY, {
      key: OTHER_GROUP_KEY,
      label: 'Otros',
      icon: 'more-horizontal',
      defs: [],
      total: 0,
    });
    for (const def of this.mappingKeys()) {
      const bucket = buckets.get(mappingGroupFor(def.key)?.key ?? OTHER_GROUP_KEY)!;
      bucket.total++;
      if (!frozen || frozen.has(def.key)) bucket.defs.push(def);
    }
    return [...buckets.values()].filter((g) => g.defs.length > 0);
  });

  toggleGroup(key: string): void {
    this.collapsed.update((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  }

  private readonly destroyRef = inject(DestroyRef);

  readonly form = new FormRecord<FormControl<number | string | null>>({});

  constructor() {
    // Build / rebuild controls based on mappingKeys input
    effect(() => {
      const keys = this.mappingKeys();
      const existing = new Set(Object.keys(this.form.controls));
      const wanted = new Set(keys.map((k) => k.key));

      // Add missing
      keys.forEach((k) => {
        if (!existing.has(k.key)) {
          this.form.addControl(
            k.key,
            new FormControl<number | string | null>(null),
            { emitEvent: false },
          );
        }
      });

      // Remove obsolete
      existing.forEach((k) => {
        if (!wanted.has(k)) this.form.removeControl(k, { emitEvent: false });
      });
    });

    effect(() => {
      const v = this.initialValue();
      if (v?.mappings) {
        Object.entries(v.mappings).forEach(([key, val]) => {
          const ctrl = this.form.controls[key];
          if (ctrl) ctrl.setValue(val ?? null, { emitEvent: false });
        });
        this.emitCurrent();
      }
    });

    effect(() => {
      if (this.disabled()) this.form.disable({ emitEvent: false });
      else this.form.enable({ emitEvent: false });
    });

    this.form.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => this.emitCurrent());
  }

  getValue(): AccountMappingsValue {
    return { mappings: this.form.getRawValue() };
  }

  markAllTouched(): void {
    this.form.markAllAsTouched();
  }

  applyDefaults(defaults: Record<string, number | string | null>): void {
    Object.entries(defaults).forEach(([key, val]) => {
      const ctrl = this.form.controls[key];
      if (ctrl) ctrl.setValue(val ?? null);
    });
  }

  private emitCurrent(): void {
    const isValid = this.form.valid;
    this.valid.set(isValid);
    this.validityChange.emit(isValid);
    this.valueChange.emit(this.getValue());
  }
}
