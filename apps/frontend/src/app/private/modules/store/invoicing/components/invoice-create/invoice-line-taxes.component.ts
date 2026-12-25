import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  HostListener,
  computed,
  forwardRef,
  inject,
  input,
  signal,
} from '@angular/core';
import { ControlValueAccessor, NG_VALUE_ACCESSOR } from '@angular/forms';

import { BadgeComponent } from '../../../../../../shared/components/badge/badge.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
import {
  TaxOption,
  TaxSelection,
} from '../../../../../../shared/components/tax-selector';
import { isAiuLineTaxable } from '../../../../../../core/utils/invoice-profile-config.contract';
import type {
  AiuBucket,
  AiuLineComponent,
  AiuTaxableBasis,
} from '../../../../../../core/utils/invoice-profile-config.contract';
import { TaxInclusiveChipComponent } from './tax-inclusive-chip.component';

/**
 * Cómo se NOMBRA la porción que la base declarada deja fuera.
 *
 * El rótulo tiene que decir CUÁL porción es, no sólo que hay una: bajo base
 * `'utilidad'` conviven en la misma factura una Administración fuera de base y
 * una Utilidad dentro, y un texto que sólo dijera «fuera de la base gravable
 * AIU» no permitiría distinguir el renglón correcto del renglón mal marcado.
 *
 * La entrada `costo` conserva LITERALMENTE la copia anterior —cuando el único
 * caso contemplado era el costo reembolsable— para que la constancia que el
 * operador ya conoce no cambie de redacción al ganar hermanas.
 */
const AIU_OUT_OF_BASE_NOTICE: Readonly<Record<AiuBucket, string>> = {
  costo: 'Costo reembolsable — fuera de la base gravable AIU.',
  administracion: 'Administración — fuera de la base gravable AIU.',
  imprevistos: 'Imprevistos — fuera de la base gravable AIU.',
  utilidad: 'Utilidad — fuera de la base gravable AIU.',
};

/**
 * IMPUESTOS DE UNA LÍNEA — VARIOS, DEL CATÁLOGO REAL DE LA TIENDA.
 *
 * ─── QUÉ SUSTITUYE ──────────────────────────────────────────────────────────
 *
 * Al `app-tax-selector` compartido, que es de UN SOLO impuesto y que en esta
 * pantalla se alimentaba de cuatro tarifas escritas a mano (IVA 19/5/0 e INC 8).
 * Dos problemas distintos:
 *
 *  1. **Una línea colombiana lleva más de un impuesto.** IVA + INC conviven en
 *     el mismo renglón de un restaurante, e IVA + ICUI en una bebida azucarada.
 *     Con un solo selector, el segundo impuesto no se podía declarar: la factura
 *     salía correcta ante el motor y equivocada ante la DIAN.
 *  2. **El catálogo escrito a mano ignora los impuestos de la tienda.** Un
 *     comerciante que creó su propia tarifa no la encontraba, y terminaba
 *     facturando con la más parecida.
 *
 * ─── POR QUÉ ES UN `ControlValueAccessor` ───────────────────────────────────
 *
 * Porque la versión anterior guardaba la selección en un `Map` paralelo al
 * formulario, indexado primero por posición y después por `row_uid`. Un estado
 * espejo del formulario es un estado que se desincroniza: basta con que alguien
 * añada un `removeAt` sin tocar el `Map`. Siendo un CVA, el impuesto ES el valor
 * del control `taxes` de la línea — viaja con el `FormArray`, sobrevive a
 * reordenamientos y no hay una segunda copia que pueda mentir.
 *
 * ─── QUÉ NO CALCULA ─────────────────────────────────────────────────────────
 *
 * Nada. `taxable_amount` y `tax_amount` los pone el padre en `0` y los recalcula
 * el backend (`InvoiceCalculatorService`, `Prisma.Decimal`). Este componente
 * sólo declara QUÉ tarifa aplica y si va incluida en el precio o encima de él.
 */
@Component({
  selector: 'vendix-invoice-line-taxes',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [BadgeComponent, IconComponent, TaxInclusiveChipComponent],
  providers: [
    {
      provide: NG_VALUE_ACCESSOR,
      useExisting: forwardRef(() => InvoiceLineTaxesComponent),
      multi: true,
    },
  ],
  template: `
    <div class="relative">
      <!--
        Etiqueta propia, con el mismo estilo que la de app-input. Sin ella el
        control se leía como un enlace suelto al lado del selector de producto y
        no como el campo que es.

        Sin comillas invertidas en TODO este comentario: vive dentro del template
        literal del componente y una sola lo cerraría en seco, con un error de
        parseo que apunta a otra línea y no explica nada.
      -->
      <label
        class="block text-xs font-medium text-[var(--color-text-secondary)] mb-1"
      >
        Impuestos
      </label>

      <div class="flex flex-wrap items-center gap-1.5">
        @for (tax of value(); track tax.tax_rate_id) {
          <!--
            CADA IMPUESTO ES UN CHIP DE UNA SOLA ALTURA.

            Tres versiones de la misma decisión:
              1. «Incl. / Adic.» en 10 px dentro de la píldora: nadie lo
                 encontraba, se leía como parte del nombre.
              2. Tarjeta de dos filas con un app-toggle etiquetado: se
                 encontraba, pero con dos impuestos la fila de la línea crecía
                 más que el resto de los campos.
              3. Este chip: identidad, decisión (botón con aria-pressed y la
                 palabra completa) y quitar, en 30 px. El chip no guarda
                 estado; el valor sigue siendo el de este CVA.

            Sin comillas invertidas en TODO este comentario: vive dentro del
            template literal del componente y una sola lo cerraría en seco.
          -->
          <vendix-tax-inclusive-chip
            [name]="tax.name"
            [rate]="tax.rate"
            [inclusive]="!!tax.is_inclusive"
            [disabled]="isDisabled()"
            [hint]="inclusiveHint(tax)"
            (inclusiveChange)="setInclusive(tax.tax_rate_id, $event)"
            (remove)="remove(tax.tax_rate_id)"
          />
        }

        <!--
          EL DISPARADOR ES UN BOTÓN DE AGREGAR, SIEMPRE.

          Antes, con la línea sin impuestos, el botón se pintaba con el borde y
          el texto de advertencia y decía «Sin impuesto» con un triángulo: se
          leía como un aviso, no como algo que se pulsa. El resultado era el
          contrario del buscado —la línea se quedaba sin impuesto porque nadie
          descubría que ahí se agregaba—.

          El estado sigue estando a la vista, pero donde corresponde: en una
          insignia propia al lado, y en el párrafo que explica qué afirma una
          línea sin impuesto. En una factura colombiana eso es una AFIRMACIÓN
          fiscal —excluida o exenta—, no un campo por llenar, así que no puede
          quedar en gris; pero tampoco puede disfrazar la única acción de la
          fila.

          Altura y radio de control (min-h-[38px], text-sm) para alinearse con
          los app-input vecinos; tinte del color primario para que se lea como
          acción y no como campo.
        -->
        @if (value().length === 0) {
          <app-badge variant="warning" size="xs" badgeStyle="outline">
            <app-icon name="alert-triangle" [size]="11" class="mr-1" />
            Sin impuesto
          </app-badge>

          <button
            type="button"
            class="inline-flex flex-1 items-center justify-center gap-1.5 px-3 min-h-[38px] rounded-xl border text-sm font-medium transition-colors disabled:opacity-50"
            [style.border-color]="'var(--color-primary)'"
            [style.color]="'var(--color-primary)'"
            [style.background]="
              'color-mix(in srgb, var(--color-primary) 6%, transparent)'
            "
            [disabled]="isDisabled()"
            [title]="triggerHint()"
            (click)="togglePanel($event)"
          >
            <app-icon name="plus" [size]="14" />
            Agregar impuesto
          </button>
        } @else {
          <!--
            Con impuestos ya elegidos, el disparador se encoge a un chip de la
            misma altura que los demás: la acción principal de la fila ya
            ocurrió y agregar un segundo impuesto es lo excepcional. El texto
            pasa al aria-label y al tooltip, no desaparece.
          -->
          <button
            type="button"
            class="inline-flex h-[30px] w-[30px] items-center justify-center rounded-xl border transition-colors disabled:opacity-50"
            [style.border-color]="'var(--color-primary)'"
            [style.color]="'var(--color-primary)'"
            [style.background]="
              'color-mix(in srgb, var(--color-primary) 6%, transparent)'
            "
            [disabled]="isDisabled()"
            [title]="triggerHint()"
            [attr.aria-label]="
              counterSale()
                ? 'Agregar otro impuesto a este ítem'
                : 'Agregar otro impuesto a esta línea'
            "
            (click)="togglePanel($event)"
          >
            <app-icon name="plus" [size]="14" />
          </button>
        }
      </div>

      @if (value().length === 0) {
        @if (aiuOutOfBaseNotice(); as notice) {
          <p
            class="mt-1 text-[11px] leading-snug text-[var(--color-text-secondary)]"
          >
            {{ notice }}
          </p>
        } @else if (counterSale()) {
          <p class="mt-1 text-[11px] leading-snug text-warning">
            Se cobra sin impuesto.
          </p>
        } @else {
          <p class="mt-1 text-[11px] leading-snug text-warning">
            Esta línea declara una operación excluida o exenta. Si no lo es,
            la factura sub-declara impuesto y el faltante sólo aparece en una
            fiscalización.
          </p>
        }
      }

      @if (panelOpen()) {
        <!--
          El panel se alinea al campo («w-full») en vez de a un ancho fijo de
          16 rem, con ese mismo ancho como piso para que siga siendo legible en
          una columna estrecha.
        -->
        <div
          class="absolute z-[10000] top-full left-0 mt-1 w-full min-w-[16rem] max-h-64 overflow-y-auto rounded-lg border border-border bg-[var(--color-surface)] shadow-lg"
        >
          <div class="p-2 border-b border-border">
            <input
              type="text"
              class="w-full px-2 py-1.5 text-xs border border-border rounded-md bg-[var(--color-surface)] text-text-primary focus:outline-none focus:ring-2 focus:ring-[var(--color-ring)]"
              placeholder="Buscar impuesto..."
              autocomplete="off"
              [value]="query()"
              (input)="onQuery($event)"
              (keydown.escape)="closePanel()"
            />
          </div>

          @if (catalogEmpty()) {
            <p class="p-3 text-xs text-[var(--color-text-secondary)]">
              @if (counterSale()) {
                La tienda no tiene impuestos configurados. Créalos en Finanzas →
                Impuestos de venta.
              } @else {
                La tienda no tiene impuestos configurados. Créalos en Finanzas →
                Impuestos de venta; una factura sin impuesto es válida sólo si la operación
                realmente es excluida o exenta.
              }
            </p>
          } @else if (visibleTaxes().length === 0) {
            <p class="p-3 text-xs text-[var(--color-text-secondary)]">
              Ningún impuesto coincide con la búsqueda.
            </p>
          } @else {
            @for (option of visibleTaxes(); track option.id) {
              <button
                type="button"
                class="w-full flex items-center gap-2 px-3 py-2 text-left hover:bg-primary-50 transition-colors"
                (click)="toggleTax(option)"
              >
                <span
                  class="w-3.5 h-3.5 shrink-0 rounded border flex items-center justify-center"
                  [class.border-primary]="isSelected(option.id)"
                  [class.bg-primary]="isSelected(option.id)"
                  [class.border-border]="!isSelected(option.id)"
                >
                  @if (isSelected(option.id)) {
                    <app-icon
                      name="check"
                      [size]="10"
                      class="text-[var(--color-text-on-primary)]"
                    />
                  }
                </span>
                <span class="flex-1 min-w-0">
                  <span class="block text-xs text-text-primary truncate">
                    {{ option.name }}
                  </span>
                  <span
                    class="block text-[10px] text-[var(--color-text-secondary)]"
                  >
                    {{ formatRate(option.rate) }}%
                    @if (option.tax_type) {
                      · {{ option.tax_type.toUpperCase() }}
                    }
                  </span>
                </span>
              </button>
            }
          }
        </div>
      }
    </div>
  `,
})
export class InvoiceLineTaxesComponent implements ControlValueAccessor {
  private readonly elementRef = inject(ElementRef);

  /** Catálogo completo de la tienda. Lo carga el padre una sola vez. */
  readonly taxes = input<TaxOption[]>([]);

  /**
   * Componente AIU declarado por la línea; `null` cuando no lleva ninguno —la
   * porción de COSTO reembolsable, que es la ausencia de componente y no un
   * componente más—.
   *
   * Sustituye al booleano `aiuCostLine`, que sólo sabía distinguir «lleva
   * componente» de «no lleva», y por eso acusaba de sub-declarar a una
   * Administración que bajo base `'utilidad'` está CORRECTAMENTE sin impuesto.
   * Quién grava no lo decide la presencia del componente sino la pareja
   * componente + base declarada, así que las dos viajan juntas.
   */
  readonly aiuLineComponent = input<AiuLineComponent | null>(null);

  /**
   * Base gravable AIU del documento; `null` cuando el documento NO es AIU.
   *
   * `null` —y no una base por omisión— es lo que preserva la copia histórica
   * en las facturas ordinarias: sin base declarada no hay porción que pueda
   * quedar «fuera de base», así que una línea sin impuesto sigue afirmando una
   * operación excluida o exenta, exactamente como antes de este input.
   */
  readonly aiuTaxableBasis = input<AiuTaxableBasis | null>(null);

  /** «Ítem libre» de la caja: mismos impuestos, textos sin factura ni DIAN. */
  readonly counterSale = input<boolean>(false);

  /** Valor del control: los impuestos declarados para esta línea. */
  readonly value = signal<TaxSelection[]>([]);
  readonly panelOpen = signal(false);
  readonly query = signal('');
  private readonly disabledState = signal(false);

  readonly catalogEmpty = computed(() => this.taxes().length === 0);

  /**
   * La constancia neutra que reemplaza al aviso de sub-declaración, o `null`
   * si la línea sí debía llevar impuesto.
   *
   * La regla NO se reescribe acá: la resuelve `isAiuLineTaxable`, que a su vez
   * lee `AIU_TAXABLE_BUCKETS_BY_BASIS`. Ésa es la misma tabla que gobierna el
   * cálculo del backend, así que el aviso de la pantalla y la base que se
   * declara ante la DIAN no pueden divergir — que es justo lo que pasaba
   * cuando el predicado preguntaba por la presencia del componente.
   *
   * `'contrato'` (Modelo 1) no puede quedar fuera de base bajo ninguna de las
   * tres bases —contiene siempre alguna porción gravable—, así que la guarda
   * es defensiva y sólo existe para que el rótulo, que se indexa por PORCIÓN,
   * no reciba algo que no lo es.
   */
  readonly aiuOutOfBaseNotice = computed<string | null>(() => {
    const basis = this.aiuTaxableBasis();
    if (basis === null) return null;

    const component = this.aiuLineComponent();
    if (isAiuLineTaxable(component, basis)) return null;
    if (component === 'contrato') return null;

    return AIU_OUT_OF_BASE_NOTICE[component ?? 'costo'];
  });

  /**
   * Qué significa el estado actual del campo, en el tooltip del disparador.
   * Es el espejo del párrafo de abajo: cuando la porción de la línea queda
   * fuera de la base declarada, la línea sin impuesto no afirma una operación
   * excluida ni exenta, y el tooltip dice la misma constancia con el mismo
   * nombre de porción.
   */
  readonly triggerHint = computed(() => {
    if (this.counterSale()) return 'Agregar impuesto a este ítem.';
    if (this.value().length > 0) {
      return 'Agregar otro impuesto a esta línea. Una línea colombiana puede llevar varios (IVA + INC).';
    }
    return (
      this.aiuOutOfBaseNotice() ??
      'Esta línea no declara ningún impuesto: sale al XML como operación excluida o exenta. Sólo es correcto si realmente lo es.'
    );
  });

  readonly visibleTaxes = computed<TaxOption[]>(() => {
    const term = this.query().trim().toLowerCase();
    if (!term) return this.taxes();
    return this.taxes().filter((option) => {
      const name = option.name?.toLowerCase() ?? '';
      const type = option.tax_type?.toLowerCase() ?? '';
      return name.includes(term) || type.includes(term);
    });
  });

  private onChange: (value: TaxSelection[]) => void = () => {};
  private onTouched: () => void = () => {};

  // ── ControlValueAccessor ────────────────────────────────────

  writeValue(value: TaxSelection[] | null): void {
    this.value.set(Array.isArray(value) ? [...value] : []);
  }

  registerOnChange(fn: (value: TaxSelection[]) => void): void {
    this.onChange = fn;
  }

  registerOnTouched(fn: () => void): void {
    this.onTouched = fn;
  }

  setDisabledState(isDisabled: boolean): void {
    this.disabledState.set(isDisabled);
    if (isDisabled) {
      this.panelOpen.set(false);
    }
  }

  isDisabled(): boolean {
    return this.disabledState();
  }

  // ── Interacción ─────────────────────────────────────────────

  togglePanel(event: Event): void {
    event.stopPropagation();
    if (this.isDisabled()) return;
    this.query.set('');
    this.panelOpen.update((open) => !open);
  }

  closePanel(): void {
    this.panelOpen.set(false);
  }

  onQuery(event: Event): void {
    this.query.set((event.target as HTMLInputElement).value);
  }

  isSelected(taxRateId: number): boolean {
    return this.value().some((tax) => tax.tax_rate_id === taxRateId);
  }

  toggleTax(option: TaxOption): void {
    if (this.isDisabled()) return;
    if (this.isSelected(option.id)) {
      this.remove(option.id);
      return;
    }
    this.commit([
      ...this.value(),
      {
        tax_rate_id: option.id,
        rate: option.rate,
        name: option.name,
        tax_type: option.tax_type,
        // El default del catálogo (`tax_rates.is_inclusive`) es una decisión ya
        // tomada por el comerciante al configurar el impuesto; imponer
        // "adicional" aquí la contradiría en silencio.
        is_inclusive: option.default_is_inclusive ?? false,
      },
    ]);
  }

  toggleInclusive(taxRateId: number): void {
    if (this.isDisabled()) return;
    this.setInclusive(
      taxRateId,
      !this.value().find((tax) => tax.tax_rate_id === taxRateId)?.is_inclusive,
    );
  }

  /**
   * Fija el estado del conmutador con el valor QUE ÉL REPORTA, no invirtiendo
   * el actual: `app-toggle` ya pinta su propio estado al pulsarse, y un padre
   * que además invierte puede quedar medio paso desfasado del control que el
   * operador está mirando. El valor guardado sigue siendo el mismo booleano
   * `is_inclusive` de siempre — el contrato del CVA no cambia.
   */
  setInclusive(taxRateId: number, isInclusive: boolean): void {
    if (this.isDisabled()) return;
    this.commit(
      this.value().map((tax) =>
        tax.tax_rate_id === taxRateId
          ? { ...tax, is_inclusive: isInclusive }
          : tax,
      ),
    );
  }

  remove(taxRateId: number): void {
    if (this.isDisabled()) return;
    this.commit(this.value().filter((tax) => tax.tax_rate_id !== taxRateId));
  }

  formatRate(rate: number | null | undefined): string {
    if (rate == null) return '0';
    return Number.isInteger(rate) ? String(rate) : rate.toFixed(2);
  }

  inclusiveHint(tax: TaxSelection): string {
    return tax.is_inclusive
      ? 'El impuesto ya está dentro del precio unitario. Click para cambiarlo a adicional.'
      : 'El impuesto se suma sobre el precio unitario. Click para cambiarlo a incluido.';
  }

  private commit(next: TaxSelection[]): void {
    this.value.set(next);
    this.onChange(next);
    this.onTouched();
  }

  @HostListener('document:click', ['$event'])
  onDocumentClick(event: MouseEvent): void {
    if (!this.panelOpen()) return;
    const inside = event
      .composedPath()
      .some((node) => node === this.elementRef.nativeElement);
    if (!inside) {
      this.closePanel();
      this.onTouched();
    }
  }
}
