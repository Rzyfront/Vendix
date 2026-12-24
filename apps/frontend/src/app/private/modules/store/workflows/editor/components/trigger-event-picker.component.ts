import { Component, computed, inject, input, model, output, signal } from '@angular/core';
import { IconComponent, InputsearchComponent, ModalComponent } from '../../../../../../shared/components/index';
import { WorkflowTriggerKey } from '../../../../../../shared/workflows/contract/workflow-contract';
import { WorkflowEditorStore } from '../workflow-editor.store';
import { normalizeSearchText } from './library/node-library.utils';
import { TRIGGER_GROUPS, TriggerOption, triggerBlockedReason } from './library/trigger-library.utils';

/**
 * QUI-1258 · «¿Qué inicia este flujo?»: the events of the registry grouped by
 * module, with their icon and a search. Closing it without choosing changes
 * nothing.
 */
@Component({
  selector: 'app-trigger-event-picker',
  standalone: true,
  imports: [IconComponent, InputsearchComponent, ModalComponent],
  template: `
    <app-modal
      [(isOpen)]="isOpen"
      title="¿Qué inicia este flujo?"
      subtitle="Cada disparador tiene un solo evento."
      size="lg"
      [closeOnBackdrop]="true"
      [fullScreenOnMobile]="true"
      (opened)="query.set('')"
    >
      @if (isOpen()) {
        <div class="flex flex-col gap-4" data-testid="trigger-event-picker">
          <app-inputsearch
            placeholder="Buscar evento: venta, reserva, WhatsApp…"
            ariaLabel="Buscar evento"
            size="sm"
            [debounceTime]="150"
            (searchChange)="query.set($event)"
          />
          @for (group of groups(); track group.label) {
            <section class="flex flex-col gap-2" [attr.aria-label]="group.label" [attr.data-testid]="'event-group-' + group.label">
              <h3 class="flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-text-secondary">
                <app-icon [name]="group.icon" [size]="14" />
                {{ group.label }}
              </h3>
              <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
                @for (row of group.rows; track row.option.key) {
                  <button
                    type="button"
                    class="flex min-h-14 items-start gap-3 rounded-xl border border-border bg-surface p-3 text-left transition-colors hover:border-primary/40 hover:bg-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/20 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:border-border disabled:hover:bg-surface"
                    [disabled]="!!row.blocked"
                    [attr.data-testid]="'event-option-' + row.option.key"
                    (click)="pick(row.option)"
                  >
                    <span class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary" aria-hidden="true">
                      <app-icon [name]="row.option.icon" [size]="16" />
                    </span>
                    <span class="min-w-0">
                      <span class="block text-sm font-semibold text-text-primary">{{ row.option.label }}</span>
                      <span class="block text-xs text-text-secondary">{{ row.blocked ?? row.option.description }}</span>
                    </span>
                  </button>
                }
              </div>
            </section>
          } @empty {
            <p class="py-6 text-center text-sm text-text-secondary" data-testid="event-empty">Ningún evento coincide con «{{ query() }}».</p>
          }
        </div>
      }
    </app-modal>
  `,
})
export class TriggerEventPickerComponent {
  private readonly store = inject(WorkflowEditorStore);

  readonly isOpen = model(false);
  /** Trigger whose event is being changed; null when adding one. */
  readonly triggerId = input<string | null>(null);
  readonly picked = output<WorkflowTriggerKey>();

  readonly query = signal('');

  readonly groups = computed(() => {
    const words = normalizeSearchText(this.query()).split(/\s+/).filter(Boolean);
    const triggers = this.store.draft()?.triggers;
    return TRIGGER_GROUPS.map((group) => ({
      label: group.label,
      icon: group.icon,
      rows: group.options
        .filter((o) => {
          const text = normalizeSearchText(`${o.label} ${o.description} ${o.module}`);
          return words.every((w) => text.includes(w));
        })
        .map((option) => ({ option, blocked: triggerBlockedReason(triggers, option.key, this.triggerId()) })),
    })).filter((group) => group.rows.length > 0);
  });

  pick(option: TriggerOption): void {
    this.isOpen.set(false);
    this.picked.emit(option.key);
  }
}
