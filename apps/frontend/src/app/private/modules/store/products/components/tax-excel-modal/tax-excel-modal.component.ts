import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  model,
  output,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { concatMap, finalize, from } from 'rxjs';
import {
  ButtonComponent,
  IconComponent,
  ModalComponent,
  ToastService,
} from '../../../../../../shared/components';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import {
  parseApiError,
  parseApiErrorAsync,
} from '../../../../../../core/utils/parse-api-error';
import {
  ProductTaxesService,
  TAX_APPLY_CHUNK,
  type TaxApplyRow,
  type TaxExcelPreview,
  type TaxHistoryBatch,
} from '../../services/product-taxes.service';
import { panelHour } from '../../../../../../shared/utils/panel-reading.util';

const VIA_LABELS: Record<string, string> = {
  manual: 'A mano',
  excel: 'Excel',
  vex: 'Vex',
  compra: 'Compra',
  revert: 'Deshecho',
};

type Busy = 'download' | 'read' | 'apply' | 'revert' | null;

/**
 * QUI-1209 (vía B) — cambiar impuestos con Excel: descargar, editar «Impuesto
 * nuevo», subir, revisar el resumen y aprobar. Nada se guarda antes de aprobar,
 * y cada cambio (también los hechos a mano o con Vex) se puede deshacer aquí.
 */
@Component({
  selector: 'app-tax-excel-modal',
  standalone: true,
  imports: [ModalComponent, ButtonComponent, IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      size="lg"
      title="Impuestos por Excel"
      [canClose]="canClose"
    >
      @if (error(); as message) {
        <p
          class="mb-3 rounded-xl border border-error/30 bg-error/10 px-3 py-2 text-sm text-error"
          role="alert"
        >
          {{ message }}
        </p>
      }

      @if (outcome(); as done) {
        <div class="flex flex-col gap-3" data-testid="tax-excel-outcome">
          <p class="m-0 text-base font-semibold text-text-primary">
            {{ products(done.applied) }} con impuesto nuevo.
          </p>
          @if (done.issues.length) {
            <details class="rounded-xl border border-border px-3 py-2" open>
              <summary class="cursor-pointer text-sm text-text-primary">
                {{ products(done.issues.length) }} sin cambiar
              </summary>
              <ul class="m-0 mt-2 flex list-none flex-col gap-1 p-0">
                @for (row of done.issues; track row.product_id) {
                  <li class="text-sm text-text-secondary">
                    <span class="text-text-primary">{{ row.name }}:</span>
                    {{ row.message }}
                  </li>
                }
              </ul>
            </details>
          }
        </div>
      } @else if (preview(); as plan) {
        <div class="flex flex-col gap-3" data-testid="tax-excel-summary">
          <p class="m-0 text-base font-semibold text-text-primary">
            {{
              plan.changes.length
                ? products(plan.changes.length) + ' por cambiar'
                : 'El archivo no trae cambios'
            }}
          </p>
          @if (plan.changes.length && !canApprove()) {
            <p
              class="m-0 text-sm text-text-secondary"
              data-testid="tax-excel-needs-approver"
            >
              Solo el dueño o el contador pueden aplicar estos cambios.
            </p>
          }
          @if (plan.changes.length) {
            <ul class="m-0 flex list-none flex-col gap-1 p-0">
              @for (group of groups(); track group.to) {
                <li class="flex justify-between gap-3 text-sm">
                  <span class="min-w-0 break-words text-text-primary">{{
                    group.to
                  }}</span>
                  <span class="shrink-0 text-text-secondary">{{
                    products(group.count)
                  }}</span>
                </li>
              }
            </ul>
            <p class="m-0 text-sm text-text-secondary">
              {{
                priceChanges()
                  ? 'El precio final al cliente cambia en ' +
                    products(priceChanges()) +
                    '.'
                  : 'El precio final al cliente no cambia.'
              }}
              Las facturas ya emitidas no cambian.
            </p>
            <details class="rounded-xl border border-border px-3 py-2">
              <summary class="cursor-pointer text-sm text-text-primary">
                Ver cada producto
              </summary>
              <ul
                class="m-0 mt-2 flex max-h-72 list-none flex-col gap-2 overflow-y-auto p-0"
              >
                @for (row of plan.changes; track row.product_id) {
                  <li class="text-sm">
                    <span class="font-medium text-text-primary">{{
                      row.name
                    }}</span>
                    <span class="block text-text-secondary">
                      {{ row.from }} → {{ row.to }}
                    </span>
                    @if (row.price_changes) {
                      <span class="block text-text-secondary">{{
                        row.price
                      }}</span>
                    }
                  </li>
                }
              </ul>
            </details>
          }
          @if (plan.issues.length) {
            <details
              class="rounded-xl border border-warning/40 bg-warning/10 px-3 py-2"
              open
            >
              <summary class="cursor-pointer text-sm text-text-primary">
                {{
                  plan.issues.length === 1
                    ? '1 fila no se puede aplicar'
                    : plan.issues.length + ' filas no se pueden aplicar'
                }}
              </summary>
              <ul
                class="m-0 mt-2 flex max-h-48 list-none flex-col gap-1 overflow-y-auto p-0"
              >
                @for (row of plan.issues; track row.row) {
                  <li class="text-sm text-text-secondary">
                    <span class="text-text-primary"
                      >Fila {{ row.row }}, {{ row.name }}:</span
                    >
                    {{ row.message }}
                  </li>
                }
              </ul>
            </details>
          }
        </div>
      } @else {
        <div class="flex flex-col gap-4">
          <ol class="m-0 list-decimal pl-5 text-sm text-text-secondary">
            <li>Descarga tus productos con su impuesto actual.</li>
            <li>Cambia solo la columna «Impuesto nuevo».</li>
            <li>Sube el archivo y revisa el resumen antes de aplicar.</li>
          </ol>
          <div class="flex flex-col gap-2 sm:flex-row">
            <app-button
              class="flex-1"
              variant="outline"
              [fullWidth]="true"
              [loading]="busy() === 'download'"
              [disabled]="busy() !== null"
              (clicked)="download()"
            >
              <app-icon slot="icon" name="download" [size]="16"></app-icon>
              Descargar Excel
            </app-button>
            <app-button
              class="flex-1"
              variant="primary"
              [fullWidth]="true"
              [loading]="busy() === 'read'"
              [disabled]="busy() !== null"
              (clicked)="file.click()"
            >
              <app-icon slot="icon" name="upload" [size]="16"></app-icon>
              Subir Excel
            </app-button>
            <input
              #file
              type="file"
              class="hidden"
              accept=".xlsx,.xls"
              aria-label="Archivo de Excel con los impuestos"
              (change)="onFile(file)"
            />
          </div>

          @if (history().length) {
            <section class="flex flex-col gap-2">
              <h4 class="m-0 text-sm font-semibold text-text-primary">
                Cambios recientes
              </h4>
              <ul
                class="m-0 flex max-h-72 list-none flex-col gap-2 overflow-y-auto p-0"
              >
                @for (row of history(); track $index) {
                  <li
                    class="flex items-start justify-between gap-3 rounded-xl border border-border px-3 py-2"
                  >
                    <details class="min-w-0 flex-1">
                      <summary class="cursor-pointer text-sm text-text-primary">
                        {{ products(row.products) }} · {{ via(row.via) }}
                        <span class="block text-xs text-text-secondary">
                          {{ when(row.created_at)
                          }}{{ row.approved_by ? ' · ' + row.approved_by : '' }}
                        </span>
                      </summary>
                      <ul class="m-0 mt-2 flex list-none flex-col gap-1 p-0">
                        @for (item of row.items; track $index) {
                          <li class="text-xs text-text-secondary">
                            <span class="text-text-primary"
                              >{{ item.name }}:</span
                            >
                            {{ item.from }} → {{ item.to }}
                          </li>
                        }
                      </ul>
                    </details>
                    @if (row.reverted) {
                      <span class="shrink-0 text-xs text-text-secondary"
                        >Deshecho</span
                      >
                    } @else if (row.batch_id && canApprove()) {
                      <app-button
                        class="shrink-0"
                        variant="outline"
                        size="sm"
                        [loading]="reverting() === row.batch_id"
                        [disabled]="busy() !== null"
                        (clicked)="revert(row.batch_id)"
                      >
                        Deshacer
                      </app-button>
                    }
                  </li>
                }
              </ul>
            </section>
          }
        </div>
      }

      <div slot="footer" class="flex w-full justify-end gap-2">
        @if (outcome()) {
          <app-button variant="outline" (clicked)="restart()">
            Ver cambios recientes
          </app-button>
          <app-button variant="primary" (clicked)="isOpen.set(false)">
            Listo
          </app-button>
        } @else if (preview(); as plan) {
          <app-button
            variant="outline"
            [disabled]="busy() !== null"
            (clicked)="restart()"
          >
            Volver
          </app-button>
          @if (plan.changes.length && canApprove()) {
            <app-button
              variant="primary"
              [loading]="busy() === 'apply'"
              [showTextWhileLoading]="true"
              [disabled]="busy() !== null"
              (clicked)="apply()"
            >
              {{
                busy() === 'apply'
                  ? 'Aplicando ' + progress() + ' de ' + plan.changes.length
                  : 'Aplicar a ' + products(plan.changes.length)
              }}
            </app-button>
          }
        } @else {
          <app-button
            variant="outline"
            [disabled]="busy() !== null"
            (clicked)="isOpen.set(false)"
          >
            Cerrar
          </app-button>
        }
      </div>
    </app-modal>
  `,
})
export class TaxExcelModalComponent {
  private readonly service = inject(ProductTaxesService);
  private readonly toast = inject(ToastService);
  private readonly auth = inject(AuthFacade);
  private readonly destroyRef = inject(DestroyRef);

  readonly isOpen = model<boolean>(false);
  /** Algún producto cambió de impuesto: el listado debe recargarse. */
  readonly changed = output<void>();

  /** T37.5: preparar lo hace quien edita en lista; aprobar, dueño o contador. */
  protected readonly canApprove = computed(
    () =>
      this.auth.isOwner() ||
      this.auth.hasPermission('store:products:taxes:approve'),
  );

  protected readonly busy = signal<Busy>(null);
  protected readonly error = signal<string | null>(null);
  protected readonly preview = signal<TaxExcelPreview | null>(null);
  protected readonly progress = signal(0);
  protected readonly outcome = signal<{
    applied: number;
    issues: TaxApplyRow[];
  } | null>(null);
  protected readonly history = signal<TaxHistoryBatch[]>([]);
  protected readonly reverting = signal<string | null>(null);

  protected readonly groups = computed(() => {
    const counts = new Map<string, number>();
    for (const row of this.preview()?.changes ?? []) {
      counts.set(row.to, (counts.get(row.to) ?? 0) + 1);
    }
    return [...counts].map(([to, count]) => ({ to, count }));
  });
  protected readonly priceChanges = computed(
    () => (this.preview()?.changes ?? []).filter((r) => r.price_changes).length,
  );

  /** Cerrar a mitad de la aplicación dejaría a la persona sin el resultado. */
  protected readonly canClose = () =>
    this.busy() !== 'apply' && this.busy() !== 'revert';

  constructor() {
    effect(() => {
      if (this.isOpen()) untracked(() => this.restart());
    });
  }

  protected products(count: number): string {
    return `${count} ${count === 1 ? 'producto' : 'productos'}`;
  }

  protected via(value: string): string {
    return VIA_LABELS[value] ?? value;
  }

  protected when(value: string): string {
    const date = new Date(value);
    return Number.isNaN(date.getTime())
      ? ''
      : new Intl.DateTimeFormat('es-CO', panelHour({
          dateStyle: 'medium',
          timeStyle: 'short',
        })).format(date);
  }

  protected restart(): void {
    this.error.set(null);
    this.preview.set(null);
    this.outcome.set(null);
    this.progress.set(0);
    this.loadHistory();
  }

  protected download(): void {
    this.start('download');
    this.service
      .exportExcel()
      .pipe(
        finalize(() => this.busy.set(null)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (blob) => {
          const url = URL.createObjectURL(blob);
          const link = document.createElement('a');
          link.href = url;
          link.download = 'impuestos_productos.xlsx';
          link.click();
          URL.revokeObjectURL(url);
        },
        // El error de una descarga llega como Blob: se lee aparte.
        error: async (error: unknown) =>
          this.error.set((await parseApiErrorAsync(error)).userMessage),
      });
  }

  protected onFile(input: HTMLInputElement): void {
    const file = input.files?.[0];
    // Vaciarlo permite volver a subir el mismo archivo ya corregido.
    input.value = '';
    if (!file) return;
    this.start('read');
    this.service
      .previewExcel(file)
      .pipe(
        finalize(() => this.busy.set(null)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (plan) => this.preview.set(plan),
        error: (error: unknown) => this.fail(error),
      });
  }

  protected apply(): void {
    const plan = this.preview();
    if (!plan?.changes.length || this.busy() || !this.canApprove()) return;
    const chunks: (typeof plan.changes)[] = [];
    for (let i = 0; i < plan.changes.length; i += TAX_APPLY_CHUNK) {
      chunks.push(plan.changes.slice(i, i + TAX_APPLY_CHUNK));
    }
    let applied = 0;
    const issues: TaxApplyRow[] = [];
    const finish = () => {
      this.outcome.set({ applied, issues });
      if (applied) this.changed.emit();
    };
    this.start('apply');
    this.progress.set(0);
    from(chunks)
      .pipe(
        concatMap((chunk) => this.service.applyExcel(plan.batch_id, chunk)),
        finalize(() => this.busy.set(null)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (result) => {
          applied += result.applied;
          issues.push(...result.results.filter((row) => row.message));
          this.progress.update((n) => n + result.results.length);
        },
        error: (error: unknown) => {
          this.fail(error);
          // Lo que alcanzó a aplicarse se informa; lo demás se puede reintentar
          // con el mismo archivo. Sin respuesta, el servidor pudo haber
          // guardado: la lista y el historial se refrescan igual.
          if (applied) finish();
          else this.changed.emit();
          this.loadHistory();
        },
        complete: finish,
      });
  }

  protected revert(batch_id: string): void {
    if (this.busy() || !this.canApprove()) return;
    this.start('revert');
    this.reverting.set(batch_id);
    this.service
      .revert(batch_id)
      .pipe(
        finalize(() => {
          this.busy.set(null);
          this.reverting.set(null);
          this.loadHistory();
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: ({ applied, failed, reason }) => {
          const kept = failed ? ` ${this.products(failed)} sin tocar.` : '';
          if (applied) {
            this.toast.success(
              `${this.products(applied)} con el impuesto anterior.${kept}`,
            );
            this.changed.emit();
          } else {
            this.error.set(
              `No se deshizo nada. ${reason ?? 'Esos impuestos ya cambiaron otra vez.'}`,
            );
          }
        },
        error: (error: unknown) => this.fail(error),
      });
  }

  private loadHistory(): void {
    this.service
      .recentChanges()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (rows) => this.history.set(rows),
        // El historial acompaña: si falla, el Excel sigue funcionando.
        error: () => this.history.set([]),
      });
  }

  private start(action: Exclude<Busy, null>): void {
    this.error.set(null);
    this.busy.set(action);
  }

  private fail(error: unknown): void {
    this.error.set(parseApiError(error).userMessage);
  }
}
