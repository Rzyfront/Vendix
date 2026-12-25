import { Component, computed, effect, input, output, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  ButtonComponent,
  IconComponent,
  InputComponent,
  SelectorComponent,
} from '../../../../../../../shared/components/index';
import {
  WORKFLOW_ACTION_OUTPUT_PATHS,
  WORKFLOW_LIMITS,
  WorkflowActionOutputKind,
  WorkflowFieldDef,
} from '../../../../../../../shared/workflows/contract/workflow-contract';
import {
  OutputRow,
  outputFields,
  toOutputRecord,
  toOutputRows,
} from '../http-action/http-action.utils';

const FIRST = 'first';
const FIRST_PREFIX = 'first.';

interface PathOption {
  value: string;
  label: string;
}

/** Paths the user can pick per output kind (the contract validates them). */
const PATH_OPTIONS: Partial<Record<WorkflowActionOutputKind, PathOption[]>> = {
  records: [
    { value: 'count', label: 'Cantidad' },
    { value: 'ids', label: 'Ids' },
    { value: 'items', label: 'Resultados (JSON)' },
    { value: FIRST, label: 'Primer resultado: ' },
  ],
  stock: [
    { value: 'available', label: 'Disponible' },
    { value: 'on_hand', label: 'En bodega' },
    { value: 'reserved', label: 'Reservado' },
  ],
  payment_link: [
    { value: 'url', label: 'Link' },
    { value: 'id', label: 'Id del link' },
  ],
  // QUI-1225 (F6): «Consultar pago de Wompi».
  payment_status: [
    { value: 'status', label: 'Estado' },
    { value: 'paid', label: 'Pagado (sí/no)' },
    { value: 'amount', label: 'Valor' },
    { value: 'transaction_id', label: 'Transacción' },
  ],
  // QUI-1225 (F6, batch 2): Alegra, Envía.
  external_record: [
    { value: 'id', label: 'Id' },
    { value: 'number', label: 'Número' },
    { value: 'total', label: 'Total' },
  ],
  shipping_quote: [
    { value: 'price', label: 'Precio' },
    { value: 'carrier', label: 'Transportadora' },
    { value: 'service', label: 'Servicio' },
    { value: 'days', label: 'Días de entrega' },
  ],
  shipping_guide: [
    { value: 'tracking_number', label: 'Número de guía' },
    { value: 'tracking_url', label: 'Link de rastreo' },
    { value: 'label_url', label: 'Etiqueta (PDF)' },
    { value: 'price', label: 'Precio' },
    { value: 'carrier', label: 'Transportadora' },
  ],
};

/**
 * «Guardar ... en campos»: rows `campo ← ruta` of an action output. For `http` the path is
 * typed (body.id); for records / stock / payment_link it is picked from the allowed paths.
 */
@Component({
  selector: 'app-action-output-map',
  standalone: true,
  imports: [FormsModule, ButtonComponent, IconComponent, InputComponent, SelectorComponent],
  template: `
    <div class="flex flex-col gap-2 rounded-lg border border-border p-3" data-testid="action-output">
      <div>
        <p class="text-xs font-semibold text-text-primary">{{ title() }}</p>
        <ng-content />
      </div>
      @for (row of rows(); track $index; let i = $index) {
        <!-- Stacked on mobile, one row from sm up. -->
        <div class="flex flex-col gap-2 sm:flex-row sm:items-end" data-testid="action-output-row">
          <div class="min-w-0 flex-1">
            <app-selector
              size="sm"
              label="Campo"
              placeholder="Elige un campo"
              [options]="fieldOptions()"
              [value]="row.field === '' ? null : row.field"
              (valueChange)="setRowField(i, $event)"
            />
          </div>
          @if (pathOptions(); as options) {
            <div class="min-w-0 flex-1">
              <app-selector
                size="sm"
                label="Dato del resultado"
                placeholder="Elige un dato"
                [options]="options"
                [value]="choiceOf(row.path)"
                (valueChange)="setRowChoice(i, $event)"
              />
            </div>
            @if (choiceOf(row.path) === first) {
              <div class="min-w-0 flex-1">
                <app-input
                  size="sm"
                  label="Columna"
                  placeholder="nombre_columna"
                  [error]="columnError(row.path)"
                  [ngModel]="row.path.slice(firstPrefix.length)"
                  (ngModelChange)="setRowColumn(i, $event)"
                />
              </div>
            }
          } @else {
            <div class="min-w-0 flex-1">
              <app-input
                size="sm"
                label="Ruta de la respuesta"
                placeholder="body.id"
                [error]="row.path !== '' && !validPath(row.path) ? 'Ruta no válida' : undefined"
                [ngModel]="row.path"
                (ngModelChange)="setRowPath(i, $event)"
              />
            </div>
          }
          <app-button class="self-end" variant="outline-danger" size="xsm" ariaLabel="Quitar salida" (clicked)="removeRow(i)">
            <app-icon name="trash-2" [size]="12" slot="icon" />
          </app-button>
        </div>
      }
      <div>
        <app-button
          variant="outline"
          size="xsm"
          [disabled]="rows().length >= maxOutputs || fieldOptions().length === 0"
          (clicked)="addRow()"
        >
          <app-icon name="plus" [size]="12" slot="icon" />
          Agregar salida
        </app-button>
        @if (fieldOptions().length === 0) {
          <span class="ml-2 text-xs text-text-secondary">Primero crea los campos del flujo donde guardar el resultado.</span>
        }
      </div>
    </div>
  `,
})
export class ActionOutputMapComponent {
  readonly kind = input.required<WorkflowActionOutputKind>();
  readonly title = input('Guardar resultado en campos');
  readonly outputMap = input<Record<string, string> | undefined>(undefined);
  readonly fields = input<WorkflowFieldDef[]>([]);
  readonly outputMapChange = output<Record<string, string> | undefined>();

  readonly first = FIRST;
  readonly firstPrefix = FIRST_PREFIX;
  readonly maxOutputs = WORKFLOW_LIMITS.maxHttpOutputs;

  /** Includes rows the user has not finished; only complete ones reach the definition. */
  readonly rows = signal<OutputRow[]>([]);

  readonly pathOptions = computed(() => PATH_OPTIONS[this.kind()] ?? null);
  readonly fieldOptions = computed(() => outputFields(this.fields()).map((f) => ({ value: f.key, label: f.label })));

  constructor() {
    // The definition is the source of truth: unfinished rows survive only while it does not change.
    effect(() => {
      const incoming = this.outputMap();
      this.kind();
      untracked(() => {
        if (JSON.stringify(incoming ?? {}) !== JSON.stringify(toOutputRecord(this.rows(), (p) => this.validPath(p)))) {
          this.rows.set(toOutputRows(incoming));
        }
      });
    });
  }

  validPath(path: string): boolean {
    return WORKFLOW_ACTION_OUTPUT_PATHS[this.kind()].test(path.trim());
  }

  /** `first.<columna>` (even unfinished) is the «Primer resultado» choice. */
  choiceOf(path: string): string | null {
    if (path === '') return null;
    return path.startsWith(FIRST_PREFIX) ? FIRST : path;
  }

  columnError(path: string): string | undefined {
    return path.length > FIRST_PREFIX.length && !this.validPath(path)
      ? 'Usa minúsculas, números y _, empezando por una letra.'
      : undefined;
  }

  addRow(): void {
    this.rows.update((rows) => [...rows, { field: '', path: '' }]);
  }

  removeRow(index: number): void {
    this.update(this.rows().filter((_, i) => i !== index));
  }

  setRowField(index: number, value: string | number | null): void {
    this.update(this.rows().map((row, i) => (i === index ? { ...row, field: value === null ? '' : String(value) } : row)));
  }

  setRowPath(index: number, value: string): void {
    this.update(this.rows().map((row, i) => (i === index ? { ...row, path: value ?? '' } : row)));
  }

  setRowChoice(index: number, value: string | number | null): void {
    const choice = value === null ? '' : String(value);
    this.setRowPath(index, choice === FIRST ? FIRST_PREFIX : choice);
  }

  setRowColumn(index: number, value: string): void {
    this.setRowPath(index, `${FIRST_PREFIX}${(value ?? '').trim()}`);
  }

  private update(rows: OutputRow[]): void {
    this.rows.set(rows);
    const record = toOutputRecord(rows, (p) => this.validPath(p));
    this.outputMapChange.emit(Object.keys(record).length > 0 ? record : undefined);
  }
}
