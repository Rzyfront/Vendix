import { ChangeDetectionStrategy, Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { DOCUMENT } from '@angular/common';
import { RouterLink } from '@angular/router';
import { Meta, Title } from '@angular/platform-browser';
import { applyMarketingPageMetadata } from '../../marketing-page-metadata';
import {
  CodigoImpuesto,
  ErrorCalculadora,
  ResultadoPrecio,
  calcularPrecioVenta,
} from './margin-calculator';
import { MARGIN_CALCULATOR_INDEXABLE, MARGIN_CALCULATOR_PATH } from './margin-calculator-page.config';

export type ModoCalculo = 'margen' | 'markup';

export interface OpcionImpuesto {
  codigo: CodigoImpuesto;
  etiqueta: string;
}

export const OPCIONES_IMPUESTO: readonly OpcionImpuesto[] = [
  { codigo: 'IVA_19', etiqueta: 'IVA 19 %' },
  { codigo: 'IVA_5', etiqueta: 'IVA 5 %' },
  { codigo: 'IVA_0', etiqueta: 'Exento o excluido de IVA (0 %)' },
  { codigo: 'INC_8', etiqueta: 'Impuesto al consumo 8 % (restaurantes y bares)' },
  { codigo: 'NINGUNO', etiqueta: 'Sin impuesto' },
];

export const OPCIONES_REDONDEO: readonly { valor: number; etiqueta: string }[] = [
  { valor: 1, etiqueta: 'Al peso' },
  { valor: 50, etiqueta: 'A $50' },
  { valor: 100, etiqueta: 'A $100' },
  { valor: 1000, etiqueta: 'A $1.000' },
];

const MENSAJES_ERROR: Record<string, string> = {
  ENTRADA_NEGATIVA: 'El costo y el porcentaje no pueden ser negativos.',
  ENTRADA_INVALIDA: 'Escribe solo números (máximo un billón de pesos).',
  MARGEN_IMPOSIBLE: 'El margen sobre la venta tiene que ser menor que 100 %. Si quieres duplicar el costo, usa markup 100 %.',
  MODO_AMBIGUO: 'Elige si calculas por margen o por markup.',
  IMPUESTO_DESCONOCIDO: 'Elige un impuesto de la lista.',
};

/** Convierte lo que escribe la persona («12.500», «12500», «30,5») en número; vacío → null. */
export function leerNumero(texto: string): number | null {
  const limpio = texto.trim().replace(/\s|\$/g, '');
  if (limpio === '') return null;
  // En Colombia el punto separa miles y la coma, decimales.
  const normalizado = limpio.replace(/\./g, '').replace(',', '.');
  if (!/^-?\d+(\.\d+)?$/.test(normalizado)) return Number.NaN;
  return Number(normalizado);
}

const PESOS = new Intl.NumberFormat('es-CO', { style: 'currency', currency: 'COP', maximumFractionDigits: 0 });
const PORCENTAJE = new Intl.NumberFormat('es-CO', { maximumFractionDigits: 2 });

export function formatoPesos(valor: number): string {
  return PESOS.format(valor);
}

export function formatoPorcentaje(valor: number | null): string {
  return valor === null ? 'No aplica (costo 0)' : `${PORCENTAJE.format(valor)} %`;
}

/**
 * SEO-TECH-19: calculadora pública de precio de venta y margen. Usa el módulo puro
 * `margin-calculator.ts` (19 pruebas). Ruta detrás de MARGIN_CALCULATOR_ENABLED e indexable según
 * MARGIN_CALCULATOR_INDEXABLE. No pide datos de contacto ni guarda lo que se escribe.
 */
@Component({
  selector: 'app-margin-calculator-page',
  standalone: true,
  imports: [RouterLink],
  templateUrl: './margin-calculator-page.component.html',
  styleUrls: ['../../landing/guides/sector-guide.component.scss', './margin-calculator-page.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MarginCalculatorPageComponent {
  private readonly restoreMarketingMetadata = applyMarketingPageMetadata(
    inject(DOCUMENT),
    inject(Title),
    inject(Meta),
    {
      title: 'Calculadora de margen y precio de venta con IVA | Vendix',
      description:
        'Calcula el precio de venta de un producto a partir de su costo, el margen o markup que quieres y el IVA o impuesto al consumo. Gratis y sin registrarte.',
      robots: MARGIN_CALCULATOR_INDEXABLE ? 'index, follow' : 'noindex, follow',
      canonicalPath: `/${MARGIN_CALCULATOR_PATH}`,
    },
  );
  private readonly marketingMetadataCleanup = inject(DestroyRef).onDestroy(
    this.restoreMarketingMetadata,
  );

  readonly published = MARGIN_CALCULATOR_INDEXABLE;
  readonly opcionesImpuesto = OPCIONES_IMPUESTO;
  readonly opcionesRedondeo = OPCIONES_REDONDEO;

  readonly costoTexto = signal('');
  readonly porcentajeTexto = signal('');
  readonly modo = signal<ModoCalculo>('margen');
  readonly impuesto = signal<CodigoImpuesto>('IVA_19');
  readonly redondearA = signal(1);

  readonly calculo = computed<{ resultado: ResultadoPrecio | null; error: string | null }>(() => {
    const costo = leerNumero(this.costoTexto());
    const porcentaje = leerNumero(this.porcentajeTexto());
    if (costo === null || porcentaje === null) return { resultado: null, error: null };
    try {
      const resultado = calcularPrecioVenta({
        costo,
        impuesto: this.impuesto(),
        redondearA: this.redondearA(),
        ...(this.modo() === 'margen' ? { margenPct: porcentaje } : { markupPct: porcentaje }),
      });
      return { resultado, error: null };
    } catch (e) {
      const codigo = e instanceof ErrorCalculadora ? e.codigo : '';
      return { resultado: null, error: MENSAJES_ERROR[codigo] ?? 'Revisa los valores.' };
    }
  });

  readonly formatoPesos = formatoPesos;
  readonly formatoPorcentaje = formatoPorcentaje;

  onTexto(campo: 'costo' | 'porcentaje', event: Event): void {
    const valor = (event.target as HTMLInputElement).value;
    (campo === 'costo' ? this.costoTexto : this.porcentajeTexto).set(valor);
  }

  onModo(event: Event): void {
    this.modo.set((event.target as HTMLInputElement).value as ModoCalculo);
  }

  onImpuesto(event: Event): void {
    this.impuesto.set((event.target as HTMLSelectElement).value as CodigoImpuesto);
  }

  onRedondeo(event: Event): void {
    this.redondearA.set(Number((event.target as HTMLSelectElement).value));
  }
}
