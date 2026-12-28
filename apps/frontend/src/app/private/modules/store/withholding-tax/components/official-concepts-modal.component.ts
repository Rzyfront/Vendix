import {
  Component,
  DestroyRef,
  OnInit,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Observable } from 'rxjs';
import {
  AlertBannerComponent,
  ButtonComponent,
  ModalComponent,
  SelectorComponent,
  SelectorOption,
  SpinnerComponent,
  ToastService,
} from '../../../../../shared/components';
import { ApiErrorService } from '../../../../../core/services/api-error.service';
import {
  APPLIES_TO_OPTIONS,
  SUPPLIER_TYPE_OPTIONS,
  formatCivilDate,
  formatFraction,
  formatUvt,
} from '../../../../../shared/official-fiscal/official-fiscal.model';
import {
  OfficialWithholdingConcept,
  WithholdingConcept,
} from '../interfaces/withholding.interface';
import { isLaborWithholdingConcept } from '../utils/labor-withholding-concept.util';
import { followsLapsedOfficial } from '../utils/withholding-rate.util';

/** Tienda y organización consultan rutas distintas con las mismas respuestas. */
export interface OfficialConceptsApi {
  list: () => Observable<OfficialWithholdingConcept[]>;
  follow: (code: string, conceptId?: number) => Observable<unknown>;
  unfollow: (conceptId: number) => Observable<unknown>;
}

interface OfficialRow {
  official: OfficialWithholdingConcept;
  value: string;
  detail: string;
  followers: WithholdingConcept[];
  /** Conceptos propios de la misma operación que aún no lo siguen. */
  candidates: SelectorOption[];
  /** Con qué otro concepto choca en las compras de servicios; vacío si no choca. */
  purchaseNotice: string;
  /** Otro concepto activo de la misma operación compite con el que lo sigue. */
  duplicateNotice: string;
}

/**
 * QUI-1208 — la organización decide, concepto por concepto, si sigue el valor
 * oficial. Nada se aplica sin que lo acepte aquí.
 */
@Component({
  selector: 'app-official-concepts-modal',
  standalone: true,
  imports: [
    AlertBannerComponent,
    ButtonComponent,
    ModalComponent,
    SelectorComponent,
    SpinnerComponent,
  ],
  template: `
    <app-modal
      [isOpen]="true"
      (isOpenChange)="closed.emit()"
      size="lg"
      title="Tabla oficial de retenciones"
      subtitle="Elige en qué conceptos quieres usar el valor oficial"
    >
      <div class="flex flex-col gap-4">
        <app-alert-banner variant="info" icon="info" heading="Tú decides">
          El valor oficial rige en los documentos desde hoy y se actualiza solo cuando cambia la
          ley. La última palabra la tiene tu contador.
        </app-alert-banner>

        @if (warnsSelfWithholding()) {
          <app-alert-banner variant="warning" icon="alert-triangle" heading="Eres autorretenedor: revisa tus ventas">
            Tus facturas de venta se autorretienen con uno solo de tus conceptos activos de
            retención en la fuente, aunque sea de compras o de arriendo.
            @if (selfWithholdingConcepts(); as current) {
              Hoy tienes: {{ current }}.
            }
            Usar un valor oficial, o volver al tuyo, puede cambiar esa tarifa. Revísalo antes con tu
            contador.
          </app-alert-banner>
        }

        @for (concept of lapsed(); track concept.id) {
          <app-alert-banner variant="warning" icon="alert-triangle" heading="Revisa esta tarifa con tu contador">
            «{{ concept.name }}» sigue un valor oficial que ya no está vigente. Mientras tanto se
            aplica tu propio valor: {{ describe(concept.rate, concept.min_uvt_threshold) }}. Si no es
            correcto, deja de seguir la tabla y edita el concepto.
            <app-button
              variant="outline"
              size="sm"
              [disabled]="busy() !== null"
              [loading]="busy() === '' + concept.id"
              (clicked)="unfollow(concept)"
            >Dejar de seguir la tabla</app-button>
          </app-alert-banner>
        }

        @if (error(); as msg) {
          <app-alert-banner variant="danger" icon="alert-triangle" heading="No se pudo cargar la tabla oficial">
            {{ msg }}
            <app-button variant="outline" size="sm" (clicked)="load()">Reintentar</app-button>
          </app-alert-banner>
        } @else if (loading()) {
          <div class="flex justify-center py-8"><app-spinner></app-spinner></div>
        } @else {
          @for (row of rows(); track row.official.code) {
            <section class="rounded-2xl border border-border p-4 flex flex-col gap-3">
              <div class="flex flex-col md:flex-row md:items-start md:justify-between gap-1">
                <div class="min-w-0">
                  <h3 class="text-sm font-semibold text-text-primary">{{ row.official.name }}</h3>
                  <p class="text-xs text-text-secondary mt-0.5">{{ row.detail }}</p>
                  @if (row.official.source_url; as url) {
                    <a class="text-xs text-primary underline" [href]="url" target="_blank" rel="noopener">
                      {{ row.official.source_ref || 'Ver la norma' }}
                    </a>
                  }
                </div>
                <p class="text-sm font-semibold text-text-primary shrink-0">{{ row.value }}</p>
              </div>
              @if (row.purchaseNotice) {
                <p class="text-xs text-text-secondary">{{ row.purchaseNotice }}</p>
              }
              @if (row.duplicateNotice) {
                <p class="text-xs text-text-secondary">{{ row.duplicateNotice }}</p>
              }

              @if (row.official.may_change_self_withholding && (row.candidates.length > 0 || row.followers.length === 0)) {
                <p class="text-xs text-warning">{{ selfWithholdingNotice }}</p>
              }

              @for (concept of row.followers; track concept.id) {
                <div class="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-primary/10 px-3 py-2">
                  <p class="text-sm text-text-primary">«{{ concept.name }}» usa este valor.</p>
                  <app-button variant="ghost" size="sm" [disabled]="busy() !== null" (clicked)="unfollow(concept)">
                    Volver a mi valor ({{ fraction(concept.rate) }})
                  </app-button>
                  <p class="w-full text-xs text-text-secondary">{{ pendingNotice }}</p>
                </div>
              }

              @if (row.candidates.length > 0) {
                <div class="flex flex-col sm:flex-row sm:items-end gap-2">
                  <app-selector
                    class="flex-1 min-w-0"
                    label="¿Cuál de tus conceptos lo sigue?"
                    size="sm"
                    placeholder="Elige tu concepto"
                    [options]="row.candidates"
                    [value]="selected(row)"
                    (valueChange)="select(row.official.code, $event)"
                  ></app-selector>
                  <app-button
                    variant="outline"
                    size="sm"
                    [disabled]="selected(row) === null || busy() !== null"
                    [loading]="busy() === row.official.code"
                    (clicked)="follow(row)"
                  >Usar el valor oficial</app-button>
                </div>
                @if (followsAnother(row)) {
                  <p class="text-xs text-text-secondary">{{ pendingNotice }}</p>
                }
              } @else if (row.followers.length === 0) {
                <app-button
                  class="self-start"
                  variant="outline"
                  size="sm"
                  [disabled]="busy() !== null"
                  [loading]="busy() === row.official.code"
                  (clicked)="follow(row)"
                >Crear este concepto</app-button>
              }
            </section>
          } @empty {
            <p class="py-8 text-center text-sm text-text-secondary">
              Todavía no hay conceptos oficiales activos. Sigue usando los tuyos.
            </p>
          }
        }
      </div>
      <div slot="footer" class="flex justify-end">
        <app-button variant="outline" (clicked)="closed.emit()">Cerrar</app-button>
      </div>
    </app-modal>
  `,
})
export class OfficialConceptsModalComponent implements OnInit {
  private readonly errors = inject(ApiErrorService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly concepts = input.required<WithholdingConcept[]>();
  readonly api = input.required<OfficialConceptsApi>();
  /** Un concepto empezó o dejó de seguir la tabla: hay que recargar la lista. */
  readonly changed = output<void>();
  readonly closed = output<void>();

  /** Consecuencia de soltar o cambiar el concepto oficial: va junto a la acción. */
  readonly pendingNotice =
    'Si lo cambias, las retenciones pendientes de compras anteriores usarán tu propio valor.';

  readonly selfWithholdingNotice =
    'Si lo aceptas, la autorretención de tus facturas de venta puede cambiar.';

  readonly official = signal<OfficialWithholdingConcept[]>([]);
  readonly loading = signal(false);
  readonly error = signal<string | null>(null);
  /** Código (o id propio) con una petición en curso. */
  readonly busy = signal<string | null>(null);
  private readonly choices = signal<Record<string, number | null>>({});

  /** Los que el motor usa en compras y ventas: el de salarios es solo de nómina. */
  private readonly operationConcepts = computed(() =>
    this.concepts().filter((concept) => !isLaborWithholdingConcept(concept)),
  );

  /** Siguen un valor oficial retirado: no aparecen en la tabla y no se podían soltar. */
  readonly lapsed = computed(() => this.concepts().filter(followsLapsedOfficial));

  readonly warnsSelfWithholding = computed(() =>
    this.official().some((official) => official.may_change_self_withholding),
  );

  /** Los que hoy compiten por la autorretención de las ventas, con su valor vigente. */
  readonly selfWithholdingConcepts = computed(() =>
    this.operationConcepts()
      .filter(
        (concept) =>
          concept.is_active && (concept.withholding_type ?? 'retefuente') === 'retefuente',
      )
      .map((concept) => `«${concept.name}» (${this.describeCurrent(concept)})`)
      .join(', '),
  );

  readonly rows = computed<OfficialRow[]>(() =>
    this.official().map((official) => {
      const same_operation = this.operationConcepts().filter(
        (concept) =>
          concept.is_active &&
          (concept.withholding_type ?? 'retefuente') === official.withholding_type &&
          concept.applies_to === official.applies_to &&
          concept.supplier_type_filter === official.supplier_type_filter,
      );
      return {
        official,
        value: this.describe(official.rate, official.min_uvt_threshold),
        detail: [
          this.label(APPLIES_TO_OPTIONS, official.applies_to),
          this.label(SUPPLIER_TYPE_OPTIONS, official.supplier_type_filter),
          `desde ${formatCivilDate(official.effective_from)}`,
        ].join(' · '),
        followers: this.concepts().filter(
          (concept) => concept.is_active && concept.official_code === official.code,
        ),
        candidates: same_operation
          .filter((concept) => concept.official_code !== official.code)
          .map((concept) => ({
            value: concept.id,
            label: `${concept.name} (hoy ${this.describeCurrent(concept)})`,
          })),
        purchaseNotice: this.purchaseNotice(official),
        duplicateNotice: this.duplicateNotice(official, same_operation),
      };
    }),
  );

  ngOnInit(): void {
    this.load();
  }

  load(): void {
    this.loading.set(true);
    this.error.set(null);
    this.api()
      .list()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (official) => {
          this.official.set(official);
          this.loading.set(false);
        },
        error: (err) => {
          this.error.set(this.errors.humanize(err, 'Inténtalo de nuevo.'));
          this.loading.set(false);
        },
      });
  }

  /** Con un solo concepto posible ya queda elegido; con varios, decide la persona. */
  selected(row: OfficialRow): number | null {
    const choice = this.choices()[row.official.code];
    if (row.candidates.some((option) => option.value === choice)) return choice as number;
    return row.candidates.length === 1 ? Number(row.candidates[0].value) : null;
  }

  /** El concepto elegido ya sigue otro valor oficial. */
  followsAnother(row: OfficialRow): boolean {
    const id = this.selected(row);
    return this.concepts().some((concept) => concept.id === id && !!concept.official_code);
  }

  select(code: string, value: string | number | null): void {
    this.choices.update((choices) => ({
      ...choices,
      [code]: value === null || value === '' ? null : Number(value),
    }));
  }

  follow(row: OfficialRow): void {
    const concept_id = this.selected(row);
    if (row.candidates.length > 0 && concept_id === null) return;
    this.run(
      row.official.code,
      this.api().follow(row.official.code, concept_id ?? undefined),
      `${row.official.name}: ya usas el valor oficial`,
    );
  }

  unfollow(concept: WithholdingConcept): void {
    this.run(
      String(concept.id),
      this.api().unfollow(concept.id),
      `«${concept.name}» volvió a tu valor`,
    );
  }

  fraction(rate: number): string {
    return formatFraction(Number(rate));
  }

  /**
   * En una compra, honorarios y arriendos son productos de tipo servicio y el
   * motor no puede distinguirlos: manda «Servicios», y sin él, el de honorarios
   * o arriendo; «Otros» va de último (`splitPracticedOperations`).
   */
  private purchaseNotice(official: OfficialWithholdingConcept): string {
    const operation = official.applies_to;
    if (official.withholding_type !== 'retefuente' || operation === 'purchase') return '';
    const own = (...operations: string[]) =>
      this.operationConcepts().find(
        (concept) =>
          concept.is_active &&
          (concept.withholding_type ?? 'retefuente') === 'retefuente' &&
          operations.includes(concept.applies_to) &&
          concept.official_code !== official.code &&
          (concept.supplier_type_filter === 'any' ||
            official.supplier_type_filter === 'any' ||
            concept.supplier_type_filter === official.supplier_type_filter),
      );

    if (operation === 'service') {
      const replaced = own('fees', 'rent');
      return replaced
        ? `En compras, todo producto de tipo servicio usa el concepto de servicios, no «${replaced.name}». Si pagas honorarios o arriendos, revisa esa retención con tu contador.`
        : '';
    }
    const first = own('service') ?? (operation === 'other' ? own('fees', 'rent') : undefined);
    if (first) {
      return `Tus compras de servicios usan «${first.name}», no este valor. Revisa esa retención con tu contador.`;
    }
    const mixed = operation === 'other' ? undefined : own(operation === 'fees' ? 'rent' : 'fees');
    return mixed
      ? `También tienes «${mixed.name}»: en una compra de servicios no se distingue cuál de los dos corresponde. Revisa esa retención con tu contador.`
      : 'En compras rige para los productos de tipo servicio, mientras no tengas un concepto de servicios.';
  }

  /** Con dos conceptos iguales en operación y proveedor, el motor usa uno solo. */
  private duplicateNotice(
    official: OfficialWithholdingConcept,
    same_operation: WithholdingConcept[],
  ): string {
    if (!same_operation.some((concept) => concept.official_code === official.code)) return '';
    const other = same_operation.find((concept) => concept.official_code !== official.code);
    return other
      ? `También tienes activo «${other.name}» para la misma operación y solo se aplica uno. Deja activo el que corresponda.`
      : '';
  }

  describe(rate: number, min_uvt: number): string {
    const base = Number(min_uvt) > 0 ? ` desde ${formatUvt(Number(min_uvt))}` : '';
    return `${formatFraction(Number(rate))}${base}`;
  }

  private describeCurrent(concept: WithholdingConcept): string {
    return this.describe(
      concept.official?.rate ?? concept.rate,
      concept.official?.min_uvt_threshold ?? concept.min_uvt_threshold,
    );
  }

  private label(options: Array<{ value: string; label: string }>, value: string): string {
    return options.find((option) => option.value === value)?.label ?? value;
  }

  private run(key: string, request: Observable<unknown>, done: string): void {
    if (this.busy() !== null) return;
    this.busy.set(key);
    request.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: () => {
        this.busy.set(null);
        this.toast.success(done);
        this.changed.emit();
      },
      error: (err) => {
        this.busy.set(null);
        this.toast.error(this.errors.humanize(err, 'No se pudo guardar el cambio.'));
      },
    });
  }
}
