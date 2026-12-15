import { Component, computed, inject } from '@angular/core';
import { ButtonComponent, IconComponent } from '../../../../../../shared/components/index';
import { WorkflowEditorStore } from '../workflow-editor.store';
import { RECORD_DATE_NEW_KEY, triggerAreaLabel, triggerEntry } from './library/trigger-library.utils';
import { TriggersPanelComponent } from './triggers-panel.component';

/**
 * QUI-1252 · Properties of the trigger node selected in the canvas: its name
 * and area, the same configuration the «Disparadores» panel edits (map,
 * WhatsApp filters, schedule, webhook, mail, record date) and «Quitar
 * disparador». Both read and write `triggers[]` through the editor store, so
 * they stay in sync.
 */
@Component({
  selector: 'app-trigger-properties',
  standalone: true,
  imports: [ButtonComponent, IconComponent, TriggersPanelComponent],
  template: `
    @if (selection(); as key) {
      <section class="flex flex-col gap-3" aria-label="Propiedades del disparador" data-testid="trigger-properties">
        <header class="flex items-start gap-2">
          <span class="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary" aria-hidden="true">
            <app-icon [name]="icon()" [size]="16" />
          </span>
          <div class="min-w-0 flex-1">
            <h2 class="truncate text-sm font-bold text-text-primary">{{ title() }}</h2>
            <p class="text-xs text-text-secondary">{{ subtitle() }}</p>
          </div>
          <app-button variant="ghost" size="xsm" ariaLabel="Cerrar disparador" (clicked)="store.selectTrigger(null)">
            <app-icon name="x" [size]="14" slot="icon" />
          </app-button>
        </header>
        @if (description(); as text) {
          <p class="text-xs text-text-secondary">{{ text }}</p>
        }
        <app-triggers-panel [focus]="key" />
        @if (node(); as current) {
          @if (current.removable) {
            <div>
              <app-button variant="outline-danger" size="sm" data-testid="trigger-remove" (clicked)="store.removeTrigger(current.key)">
                <app-icon name="trash-2" [size]="14" slot="icon" />
                Quitar disparador
              </app-button>
            </div>
          } @else {
            <p class="text-xs text-text-secondary" data-testid="trigger-always">
              El inicio manual siempre está disponible: no se puede quitar.
            </p>
          }
        }
      </section>
    }
  `,
})
export class TriggerPropertiesComponent {
  protected readonly store = inject(WorkflowEditorStore);

  readonly selection = this.store.triggerSelection;
  readonly node = this.store.selectedTriggerNode;
  /** The record-date section opened from the library before the first one exists. */
  private readonly entry = computed(() =>
    this.selection() === RECORD_DATE_NEW_KEY ? triggerEntry('record_date') : (this.node()?.entry ?? null),
  );

  readonly icon = computed(() => this.entry()?.icon ?? 'zap');
  readonly title = computed(() => this.entry()?.label ?? 'Disparador');
  readonly subtitle = computed(() => {
    const entry = this.entry();
    return entry ? `Disparador · ${triggerAreaLabel(entry)}` : 'Disparador';
  });
  readonly description = computed(() => this.entry()?.description ?? '');
}
