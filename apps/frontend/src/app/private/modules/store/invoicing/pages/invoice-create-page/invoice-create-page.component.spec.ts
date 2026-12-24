import { DestroyRef, provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router } from '@angular/router';
import { Actions } from '@ngrx/effects';
import { Store } from '@ngrx/store';
import { NEVER, Subject, of } from 'rxjs';
import { FormArray, FormControl, FormGroup } from '@angular/forms';
import { AIU_TAXABLE_BUCKETS_BY_BASIS } from '../../../../../../core/utils/invoice-profile-config.contract';
import { computeLineMath } from '../../utils/invoice-line-math';
import type {
  TaxOption,
  TaxSelection,
} from '../../../../../../shared/components/tax-selector';
import type {
  Customer,
  ExternalCustomerLookupResult,
} from '../../../customers/models/customer.model';
import { CustomersService } from '../../../customers/services/customers.service';
import { InvoicingService } from '../../services/invoicing.service';
import { InvoiceEmitReadinessService } from '../../services/invoice-emit-readiness.service';
import { ExchangeRateService } from '../../services/exchange-rate.service';
import { InvoiceProfileService } from '../../services/invoice-profile.service';
import { InvoiceTaxCatalogService } from '../../components/invoice-create/invoice-tax-catalog.service';
import { InvoiceAiuSettingsService } from '../../components/invoice-create/invoice-aiu-settings.service';
import {
  InvoiceWithholdingCatalogService,
  WithholdingConceptOption,
} from '../../components/invoice-create/invoice-withholding-catalog.service';
import { DialogService } from '../../../../../../shared/components/index';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { PrintGatewayClientService } from '../../../../../../shared/services/print/print-gateway-client.service';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import {
  InvoiceCreatePageComponent,
  addressPayloadToAcquirerAddress,
  buildInlineCustomerFromForm,
  customerInvoiceAddress,
  customerNeedsFullRecord,
  customerToAcquirerPrefill,
  externalIdentityToInlineCustomer,
  fillEmptyAcquirerFields,
  missingAcquirerEmissionFields,
  unwrapCustomerResponse,
  type AcquirerEmissionState,
  aiuDocumentFingerprint,
  aiuLineTaxableShare,
  applyAiuMarkingToRows,
  buildAiuSummaryRows,
  deriveAiuTotals,
  isAiuOperation,
  isDocumentLikeTerm,
  isLocalRequirement,
  localRequirement,
  mergeRequirementsByTarget,
  resolveAiuBucketTaxes,
  resolveSubmitHint,
  shouldAutoApplyAiuBase,
  shouldOfferAiuReapply,
  splitAiuContratoAmount,
  type AiuAutoApplyState,
  type AiuContratoSplit,
  type SubmitHintState,
  INVOICE_MAX_LINES,
  dropRowMarkField,
  isCapturedInvoiceLine,
  planInvoiceDraft,
  type InvoiceDraftPlanContext,
  withEmitImmediately,
  resolveEmissionResult,
  invoiceDetailNavigation,
} from './invoice-create-page.component';
import {
  countDraftFilledFields,
  facturiaFilledHeadline,
} from '../../utils/invoice-draft-mapping';
import type { CreateInvoiceDto } from '../../interfaces/invoice.interface';
import type {
  DraftField,
  InvoiceDraftLine,
  InvoiceDraftScanResult,
} from '../../interfaces/invoice-draft-scan.interface';

/**
 * Paso 1 del plan AIU — `deriveAiuTotals`, probado donde es PURO.
 *
 * La propiedad custodiada: la lectura reagrupa la MISMA `lineMath` por
 * cubeta con la tabla ÚNICA `AIU_TAXABLE_BUCKETS_BY_BASIS`, sin recalcular
 * nada. El caso real (contrato $2.587.556 bajo base utilidad, IVA 19 % sólo
 * en la utilidad) fija `taxableBase`, `contractAmount` y `taxAmount`; las
 * otras dos bases fijan qué cubetas entran.
 *
 * Lo que este spec NO cubre, a propósito: la puerta `isAiu()` del computed
 * `aiuTotals` (fuera de operación 09 devuelve `null` y la barra queda
 * idéntica) y el `submitHint()` viven en el componente de página, cuya
 * instanciación exige el harness completo del store (Store, Router, una
 * decena de servicios) que no existe como spec hermano. Probarlos con mocks
 * afirmaría contra los mocks, no contra el comportamiento.
 */
describe('invoice-create-page · deriveAiuTotals (paso 1 AIU)', () => {
  const iva19 = (overrides: Partial<TaxSelection> = {}): TaxSelection => ({
    tax_rate_id: 1,
    rate: 19,
    name: 'IVA 19 %',
    tax_type: 'iva',
    is_inclusive: false,
    ...overrides,
  });

  const line = (
    unitPrice: number,
    aiuComponent: string | null,
    taxes: TaxSelection[] = [],
  ) => ({
    item: { aiu_component: aiuComponent },
    input: {
      quantity: 1,
      unit_price: unitPrice,
      discount_amount: 0,
      taxes,
    },
  });

  /** Caso real del plan: costo + A + I + U bajo base utilidad. */
  const casoReal = () => {
    const rows = [
      line(2328800, null),
      line(129378, 'administracion'),
      line(51751, 'imprevistos'),
      line(77627, 'utilidad', [iva19()]),
    ];
    return {
      items: rows.map((row) => row.item),
      math: rows.map((row) => computeLineMath(row.input)),
    };
  };

  it('caso real bajo base utilidad: taxableBase 77627, contrato 2587556, impuesto 14749.13', () => {
    const { items, math } = casoReal();
    const out = deriveAiuTotals(
      items,
      math,
      AIU_TAXABLE_BUCKETS_BY_BASIS['utilidad'],
    );
    expect(out.taxableBase).toBe(77627);
    expect(out.contractAmount).toBe(2587556);
    expect(out.aiuAmount).toBe(129378 + 51751 + 77627);
    expect(out.taxAmount).toBeCloseTo(14749.13, 2);
  });

  it("bajo base 'aiu' gravan A+I+U pero el costo queda fuera", () => {
    const { items, math } = casoReal();
    const out = deriveAiuTotals(items, math, AIU_TAXABLE_BUCKETS_BY_BASIS['aiu']);
    expect(out.taxableBase).toBe(129378 + 51751 + 77627);
    expect(out.contractAmount).toBe(2587556);
    expect(out.taxAmount).toBeCloseTo(14749.13, 2);
  });

  it("bajo base 'subtotal' grava el contrato entero, costo incluido", () => {
    const { items, math } = casoReal();
    const out = deriveAiuTotals(
      items,
      math,
      AIU_TAXABLE_BUCKETS_BY_BASIS['subtotal'],
    );
    expect(out.taxableBase).toBe(2587556);
    expect(out.taxableBase).toBe(out.contractAmount);
  });

  it('sin líneas devuelve ceros, no NaN ni null', () => {
    expect(deriveAiuTotals([], [], AIU_TAXABLE_BUCKETS_BY_BASIS['aiu'])).toEqual({
      contractAmount: 0,
      aiuAmount: 0,
      taxableBase: 0,
      taxAmount: 0,
      portions: {
        administracion: 0,
        imprevistos: 0,
        utilidad: 0,
        costo: 0,
      },
    });
  });

  it('una línea de contrato SIN reparto configurado no inventa base gravable: declara de más, nunca de menos', () => {
    const rows = [line(100000, 'contrato', [iva19()])];
    const out = deriveAiuTotals(
      rows.map((row) => row.item),
      rows.map((row) => computeLineMath(row.input)),
      AIU_TAXABLE_BUCKETS_BY_BASIS['utilidad'],
    );
    expect(out.contractAmount).toBe(100000);
    expect(out.aiuAmount).toBe(100000);
    expect(out.taxableBase).toBe(0);
    expect(out.taxAmount).toBe(0);
  });

  it('el descuento reduce el contrato igual que en totals(): la lectura es la misma cifra, reagrupada', () => {
    const rows = [
      {
        item: { aiu_component: null },
        input: { quantity: 1, unit_price: 100000, discount_amount: 20000, taxes: [] as TaxSelection[] },
      },
    ];
    const out = deriveAiuTotals(
      rows.map((row) => row.item),
      rows.map((row) => computeLineMath(row.input)),
      AIU_TAXABLE_BUCKETS_BY_BASIS['subtotal'],
    );
    expect(out.contractAmount).toBe(80000);
  });
});

/**
 * Puerta de la operación AIU (paso 1, caso `operation_type='10'`).
 *
 * La barra sólo existe en `09`: con cualquier otro tipo `aiuTotals()` es
 * `null` y el template pinta la rama histórica byte a byte. Esta puerta es
 * esa condición, probada donde es pura.
 */
describe('invoice-create-page · isAiuOperation (paso 1, puerta 09/10)', () => {
  it("la operación '09' es AIU", () => {
    expect(isAiuOperation('09')).toBe(true);
  });

  it("la operación '10' NO es AIU: la barra queda idéntica a la histórica", () => {
    expect(isAiuOperation('10')).toBe(false);
  });

  it('cualquier otro valor (vacío, nulo, otra operación) NO es AIU', () => {
    expect(isAiuOperation('')).toBe(false);
    expect(isAiuOperation(null)).toBe(false);
    expect(isAiuOperation(undefined)).toBe(false);
    expect(isAiuOperation('01')).toBe(false);
  });
});

/**
 * Frase de estado de la cabecera (paso 3), probada donde es pura.
 *
 * La propiedad custodiada: con operación `09`, líneas de costo y ninguna
 * línea con componente, la frase NO es «Todo listo para emitir.»; tras
 * aplicar (o fuera de AIU) vuelve al estado listo.
 */
describe('invoice-create-page · resolveSubmitHint (paso 3)', () => {
  const listo: SubmitHintState = {
    checkingEmitReadiness: false,
    createdInvoiceId: null,
    mode: 'manual',
    orderIdValue: null,
    itemCount: 2,
    hasActiveResolution: true,
    isCredit: false,
    hasDueDate: false,
    incompleteWithholdingRow: 0,
    formStatus: 'VALID',
    isAiu: false,
    aiuWithoutComponent: false,
  };

  it('documento válido no AIU: «Todo listo para emitir.»', () => {
    expect(resolveSubmitHint(listo)).toBe('Todo listo para emitir.');
  });

  it("documento válido en operación '10': también listo (no es AIU)", () => {
    expect(resolveSubmitHint({ ...listo })).toBe('Todo listo para emitir.');
  });

  it('09 con costo y sin componente: NO dice «Todo listo para emitir.»', () => {
    expect(
      resolveSubmitHint({ ...listo, isAiu: true, aiuWithoutComponent: true }),
    ).toBe('Falta aplicar la base AIU a las líneas.');
  });

  it('09 con el AIU ya aplicado: vuelve al estado listo', () => {
    expect(
      resolveSubmitHint({ ...listo, isAiu: true, aiuWithoutComponent: false }),
    ).toBe('Todo listo para emitir.');
  });

  it('las ramas previas mandan antes que la AIU: sin líneas y con retención incompleta', () => {
    expect(resolveSubmitHint({ ...listo, itemCount: 0 })).toBe(
      'Agrega al menos una línea.',
    );
    expect(
      resolveSubmitHint({ ...listo, incompleteWithholdingRow: 2 }),
    ).toBe(
      'La retención #2 está incompleta: elige concepto, tarifa y base.',
    );
  });
});

/**
 * Paso 8 — `resolveAiuBucketTaxes`, probado donde es PURO.
 *
 * La propiedad custodiada: la regla gravable que el catálogo no resuelve
 * viaja con nombre (tributo + tarifa) en vez de perderse en un `continue`.
 * El camino feliz —tarifa exacta en el catálogo— devuelve la selección de
 * siempre y ningún bloqueo.
 */
describe('invoice-create-page · resolveAiuBucketTaxes (paso 8)', () => {
  const iva19: TaxOption = {
    id: 7,
    name: 'IVA 19 %',
    rate: 19,
    tax_type: 'iva',
    default_is_inclusive: false,
  };
  const reglaUtilidad1900 = {
    bucket: 'utilidad',
    taxable: true,
    tax_code: '01',
    rate: '19.00',
  };

  it('tarifa exacta en el catálogo: selección de siempre, sin bloqueos', () => {
    const out = resolveAiuBucketTaxes(
      [reglaUtilidad1900],
      'utilidad',
      'Utilidad',
      [iva19],
    );
    expect(out.unresolved).toEqual([]);
    expect(out.selections).toEqual([
      {
        tax_rate_id: 7,
        rate: 19,
        name: 'IVA 19 %',
        tax_type: 'iva',
        is_inclusive: false,
      },
    ]);
  });

  it('catálogo sin la tarifa exacta: nombra tributo y tarifa', () => {
    const out = resolveAiuBucketTaxes(
      [reglaUtilidad1900],
      'utilidad',
      'Utilidad',
      [{ ...iva19, rate: 5 }],
    );
    expect(out.selections).toEqual([]);
    expect(out.unresolved.length).toBe(1);
    expect(out.unresolved[0].reason).toBe('missing-rate');
    expect(out.unresolved[0].message).toContain('IVA');
    expect(out.unresolved[0].message).toContain('19.00 %');
    expect(out.unresolved[0].message).toContain('Utilidad');
  });

  it('catálogo vacío: lo dice con su propio texto y no rompe', () => {
    const out = resolveAiuBucketTaxes(
      [reglaUtilidad1900],
      'utilidad',
      'Utilidad',
      [],
    );
    expect(out.selections).toEqual([]);
    expect(out.unresolved.length).toBe(1);
    expect(out.unresolved[0].reason).toBe('empty-catalog');
    expect(out.unresolved[0].message).toContain('vacío');
  });

  it('código de tributo desconocido y tarifa ilegible: cada uno con su texto', () => {
    const rara = resolveAiuBucketTaxes(
      [{ bucket: 'utilidad', taxable: true, tax_code: 'ZZ', rate: '19.00' }],
      'utilidad',
      'Utilidad',
      [iva19],
    );
    expect(rara.unresolved[0].reason).toBe('unknown-tax-code');
    expect(rara.unresolved[0].message).toContain('«ZZ»');

    const rota = resolveAiuBucketTaxes(
      [{ bucket: 'utilidad', taxable: true, tax_code: '01', rate: 'diecinueve' }],
      'utilidad',
      'Utilidad',
      [iva19],
    );
    expect(rota.unresolved[0].reason).toBe('unparsable-rate');
  });

  it('la regla no gravable o de otra cubeta sigue muda: es filtro, no fallo', () => {
    const out = resolveAiuBucketTaxes(
      [
        { bucket: 'costo', taxable: false, tax_code: '01', rate: '19.00' },
        { bucket: 'administracion', taxable: true, tax_code: '01', rate: '19.00' },
      ],
      'utilidad',
      'Utilidad',
      [],
    );
    expect(out).toEqual({ selections: [], unresolved: [] });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// PLAN «AIU MODELO NO SUMADA» — pasos 6, 7 y 8
// ─────────────────────────────────────────────────────────────────────────────

/** El reparto del caso reportado por el dueño: AIU 5/2/3 medido sobre el contrato. */
const REPARTO_523: AiuContratoSplit = {
  percentsScaled: { administracion: 500, imprevistos: 200, utilidad: 300 },
  basis: 'contract',
};

/** El contrato del caso reportado: una sola línea de $2.328.800. */
const CONTRATO_CASO_REAL = 2328800;

const IVA_19: TaxSelection = {
  tax_rate_id: 7,
  rate: 19,
  name: 'IVA 19 %',
  tax_type: 'iva',
  is_inclusive: false,
};

/**
 * Paso 6 — el reparto INTERNO de una línea Modelo 1.
 *
 * La propiedad custodiada: bajo `'contract'` los porcentajes se miden contra el
 * importe de la línea y el remanente hasta el 100 % es costo reembolsable
 * embebido; bajo `'aiu'` la línea ENTERA es el AIU y se normaliza por Σ. En los
 * dos casos las cuatro porciones cierran EXACTAMENTE contra el importe de la
 * línea: un centavo suelto entre la cabecera y las líneas es un rechazo FAU06
 * con el consecutivo ya tomado.
 */
describe('invoice-create-page · splitAiuContratoAmount (paso 6)', () => {
  it("con 'contract' y 5/2/3 sobre $2.328.800: A 116.440 · I 46.576 · U 69.864 · costo 2.095.920", () => {
    const out = splitAiuContratoAmount(CONTRATO_CASO_REAL, REPARTO_523);
    expect(out.administracion).toBe(116440);
    expect(out.imprevistos).toBe(46576);
    expect(out.utilidad).toBe(69864);
    expect(out.costo).toBe(2095920);
  });

  it('las cuatro porciones cierran contra el importe de la línea, al centavo', () => {
    const out = splitAiuContratoAmount(CONTRATO_CASO_REAL, REPARTO_523);
    expect(
      out.administracion + out.imprevistos + out.utilidad + out.costo,
    ).toBeCloseTo(CONTRATO_CASO_REAL, 2);
  });

  it("con 'aiu' la línea ENTERA es el AIU: no queda costo y la utilidad absorbe el residuo", () => {
    const out = splitAiuContratoAmount(1000, {
      percentsScaled: { administracion: 5000, imprevistos: 2000, utilidad: 3000 },
      basis: 'aiu',
    });
    expect(out.costo).toBe(0);
    expect(out.administracion).toBe(500);
    expect(out.imprevistos).toBe(200);
    expect(out.utilidad).toBe(300);
    expect(
      out.administracion + out.imprevistos + out.utilidad + out.costo,
    ).toBeCloseTo(1000, 2);
  });

  it('el truncamiento no pierde ni un centavo: el residuo aterriza en una cubeta', () => {
    const out = splitAiuContratoAmount(1000.01, {
      percentsScaled: { administracion: 3333, imprevistos: 3333, utilidad: 3334 },
      basis: 'aiu',
    });
    expect(
      out.administracion + out.imprevistos + out.utilidad + out.costo,
    ).toBeCloseTo(1000.01, 2);
  });

  /**
   * EL RESIDUO ATERRIZA EN UTILIDAD, Y ESTE CASO LO FIJA CONTRA EL BACKEND.
   *
   * Es el mismo importe que custodia `invoice-calculator.service.spec.ts` para
   * `explodeAiuContratoLine`, y tiene que dar las mismas cuatro cifras: la
   * pantalla y el XML declaran la misma base gravable o la DIAN valida una
   * cifra que el operador nunca vio. Con el residuo en el costo —como se
   * repartía antes— la utilidad daba 30.000,00 y la base gravable bajo
   * `'utilidad'` salía un centavo corta: el sesgo era sistemáticamente a
   * sub-declarar IVA.
   */
  it("con 'contract' el residuo va a UTILIDAD, igual que el calculador", () => {
    const out = splitAiuContratoAmount(1000000.07, REPARTO_523);

    expect(out.administracion).toBe(50000);
    expect(out.imprevistos).toBe(20000);
    expect(out.utilidad).toBe(30000.01);
    expect(out.costo).toBe(900000.06);
    expect(
      out.administracion + out.imprevistos + out.utilidad + out.costo,
    ).toBeCloseTo(1000000.07, 2);
  });

  it("un reparto imposible bajo 'contract' (Σ > 100 %) NO produce un costo negativo", () => {
    const out = splitAiuContratoAmount(1000, {
      percentsScaled: { administracion: 8000, imprevistos: 4000, utilidad: 3000 },
      basis: 'contract',
    });
    expect(out.costo).toBe(0);
    expect(
      out.administracion + out.imprevistos + out.utilidad + out.costo,
    ).toBeCloseTo(1000, 2);
  });

  it('sin reparto configurado todo es costo: no se inventa AIU', () => {
    const out = splitAiuContratoAmount(1000, {
      percentsScaled: { administracion: 0, imprevistos: 0, utilidad: 0 },
      basis: 'contract',
    });
    expect(out.costo).toBe(1000);
    expect(out.administracion).toBe(0);
  });
});

/**
 * Paso 6 — EL DEFECTO REPORTADO, en una sola afirmación.
 *
 * El dueño eligió «Base AIU NO sumada al total», pulsó «Aplicar a las líneas»
 * y el sistema creó tres renglones que subieron el total de $2.328.800 a
 * $2.587.556: $258.756 facturados de más. Bajo el Modelo 1 aplicar la base NO
 * crea, NO borra y NO reordena líneas — marca las que hay— y el impuesto sale
 * de la porción que la base declarada admite, no del contrato entero.
 *
 * Se prueba sobre un `FormArray` de verdad, que es el mismo objeto que la
 * pantalla muta: `applyAiuMarkingToRows` es la función que el componente
 * delega, no una copia escrita para el spec.
 */
describe('invoice-create-page · Modelo 1 «no sumada»: marcar, no crear (paso 6)', () => {
  const itemsArray = (): FormArray<FormGroup> =>
    new FormArray<FormGroup>([
      new FormGroup({
        description: new FormControl('Servicio de aseo — contrato'),
        quantity: new FormControl(1),
        unit_price: new FormControl(CONTRATO_CASO_REAL),
        discount_amount: new FormControl(0),
        taxes: new FormControl<TaxSelection[]>([]),
        aiu_component: new FormControl(''),
      }),
    ]);

  it('aplicar la base deja UNA línea, marcada «contrato», sin crear ni borrar nada', () => {
    const array = itemsArray();
    expect(array.length).toBe(1);

    const marked = applyAiuMarkingToRows(array.controls, [0], [IVA_19]);

    expect(marked).toBe(1);
    expect(array.length).toBe(1);
    expect(array.at(0).get('aiu_component')!.value).toBe('contrato');
    expect(array.at(0).get('unit_price')!.value).toBe(CONTRATO_CASO_REAL);
    expect(array.at(0).get('taxes')!.value).toEqual([IVA_19]);
  });

  it('el line_extension_amount del documento es IDÉNTICO antes y después', () => {
    const array = itemsArray();
    const antes = computeLineMath(array.at(0).value).base;
    applyAiuMarkingToRows(array.controls, [0], [IVA_19]);
    const despues = computeLineMath(array.at(0).value).base;
    expect(despues).toBe(antes);
    expect(despues).toBe(CONTRATO_CASO_REAL);
  });

  it("base 'utilidad' + 5/2/3: el impuesto del documento es $13.274,16, no $442.472", () => {
    const array = itemsArray();
    applyAiuMarkingToRows(array.controls, [0], [IVA_19]);

    const items = array.controls.map((row) => row.value);
    const math = items.map((item) => computeLineMath(item));
    const out = deriveAiuTotals(
      items,
      math,
      AIU_TAXABLE_BUCKETS_BY_BASIS['utilidad'],
      REPARTO_523,
    );

    // Utilidad = 3 % × 2.328.800 = 69.864,00 · IVA 19 % = 13.274,16
    expect(out.contractAmount).toBe(CONTRATO_CASO_REAL);
    expect(out.taxableBase).toBeCloseTo(69864, 2);
    expect(out.taxAmount).toBeCloseTo(13274.16, 2);
    // El total facturado sube SÓLO el impuesto: 2.328.800 + 13.274,16.
    expect(out.contractAmount + out.taxAmount).toBeCloseTo(2342074.16, 2);
  });

  it('el AIU embebido no altera el valor del contrato: A+I+U salen de dentro', () => {
    const array = itemsArray();
    applyAiuMarkingToRows(array.controls, [0], [IVA_19]);
    const items = array.controls.map((row) => row.value);
    const out = deriveAiuTotals(
      items,
      items.map((item) => computeLineMath(item)),
      AIU_TAXABLE_BUCKETS_BY_BASIS['utilidad'],
      REPARTO_523,
    );
    expect(out.portions.administracion).toBe(116440);
    expect(out.portions.imprevistos).toBe(46576);
    expect(out.portions.utilidad).toBe(69864);
    expect(out.portions.costo).toBe(2095920);
    expect(out.contractAmount).toBe(CONTRATO_CASO_REAL);
  });

  it("bajo base 'aiu' la misma línea grava A+I+U: 232.880, no el contrato entero", () => {
    const array = itemsArray();
    applyAiuMarkingToRows(array.controls, [0], [IVA_19]);
    const items = array.controls.map((row) => row.value);
    const out = deriveAiuTotals(
      items,
      items.map((item) => computeLineMath(item)),
      AIU_TAXABLE_BUCKETS_BY_BASIS['aiu'],
      REPARTO_523,
    );
    expect(out.taxableBase).toBeCloseTo(232880, 2);
    expect(out.taxAmount).toBeCloseTo(232880 * 0.19, 2);
  });

  it("bajo base 'subtotal' grava el contrato entero, costo embebido incluido", () => {
    const array = itemsArray();
    applyAiuMarkingToRows(array.controls, [0], [IVA_19]);
    const items = array.controls.map((row) => row.value);
    const out = deriveAiuTotals(
      items,
      items.map((item) => computeLineMath(item)),
      AIU_TAXABLE_BUCKETS_BY_BASIS['subtotal'],
      REPARTO_523,
    );
    expect(out.taxableBase).toBeCloseTo(CONTRATO_CASO_REAL, 2);
  });

  it('marca las N líneas del contrato, no sólo la primera', () => {
    const array = itemsArray();
    array.push(
      new FormGroup({
        description: new FormControl('Vigilancia — contrato'),
        quantity: new FormControl(1),
        unit_price: new FormControl(1000000),
        discount_amount: new FormControl(0),
        taxes: new FormControl<TaxSelection[]>([]),
        aiu_component: new FormControl(''),
      }),
    );
    const marked = applyAiuMarkingToRows(array.controls, [0, 1], [IVA_19]);
    expect(marked).toBe(2);
    expect(array.length).toBe(2);
    expect(array.at(1).get('aiu_component')!.value).toBe('contrato');
  });

  it('un índice que ya no existe no rompe ni desplaza nada', () => {
    const array = itemsArray();
    expect(applyAiuMarkingToRows(array.controls, [0, 5], [IVA_19])).toBe(1);
    expect(array.length).toBe(1);
  });
});

/**
 * Paso 6 — la fracción gravable de una línea, que es lo que la previsión de
 * pantalla usa para escalar el impuesto.
 *
 * La propiedad custodiada: fuera del Modelo 1 la respuesta sigue siendo binaria
 * (1 o 0), exactamente como el `includes` histórico. El Modelo 2 no cambia ni un
 * centavo por este camino.
 */
describe('invoice-create-page · aiuLineTaxableShare (paso 6)', () => {
  it("línea 'contrato' bajo base 'utilidad' con 5/2/3: grava el 3 % de sí misma", () => {
    const share = aiuLineTaxableShare(
      'contrato',
      CONTRATO_CASO_REAL,
      AIU_TAXABLE_BUCKETS_BY_BASIS['utilidad'],
      REPARTO_523,
    );
    expect(share).toBeCloseTo(0.03, 6);
    expect(CONTRATO_CASO_REAL * share * 0.19).toBeCloseTo(13274.16, 2);
  });

  it('línea de utilidad del Modelo 2: grava entera, como siempre', () => {
    expect(
      aiuLineTaxableShare(
        'utilidad',
        77627,
        AIU_TAXABLE_BUCKETS_BY_BASIS['utilidad'],
        REPARTO_523,
      ),
    ).toBe(1);
  });

  it('línea de administración bajo base utilidad: no grava, como siempre', () => {
    expect(
      aiuLineTaxableShare(
        'administracion',
        129378,
        AIU_TAXABLE_BUCKETS_BY_BASIS['utilidad'],
        REPARTO_523,
      ),
    ).toBe(0);
  });

  it('línea de costo reembolsable: fuera bajo utilidad y AIU, dentro bajo subtotal', () => {
    expect(
      aiuLineTaxableShare('', 2328800, AIU_TAXABLE_BUCKETS_BY_BASIS['aiu'], null),
    ).toBe(0);
    expect(
      aiuLineTaxableShare(
        '',
        2328800,
        AIU_TAXABLE_BUCKETS_BY_BASIS['subtotal'],
        null,
      ),
    ).toBe(1);
  });
});

/**
 * Paso 7 — el desglose A/I/U del resumen de cobro.
 *
 * La propiedad custodiada: SIEMPRE tres filas, con la marca de gravabilidad
 * leída de `AIU_TAXABLE_BUCKETS_BY_BASIS` y no de una lista escrita a mano.
 * Bajo base `'utilidad'` sólo la Utilidad lleva «Gravable»; ver a
 * Administración marcada «No gravable» es lo que evita que el operador crea que
 * el documento está sub-declarando.
 */
describe('invoice-create-page · buildAiuSummaryRows (paso 7)', () => {
  const portions = {
    administracion: 116440,
    imprevistos: 46576,
    utilidad: 69864,
    costo: 2095920,
  };

  it('son TRES filas, en el orden A · I · U', () => {
    const rows = buildAiuSummaryRows(portions, 'utilidad');
    expect(rows.length).toBe(3);
    expect(rows.map((row) => row.key)).toEqual([
      'administracion',
      'imprevistos',
      'utilidad',
    ]);
    expect(rows.map((row) => row.label)).toEqual([
      'Administración',
      'Imprevistos',
      'Utilidad',
    ]);
  });

  it("bajo base 'utilidad' SÓLO la Utilidad lleva el badge «Gravable»", () => {
    const rows = buildAiuSummaryRows(portions, 'utilidad');
    expect(rows.map((row) => row.badge)).toEqual([
      'No gravable',
      'No gravable',
      'Gravable',
    ]);
    expect(rows.filter((row) => row.taxable).map((row) => row.key)).toEqual([
      'utilidad',
    ]);
  });

  it("bajo base 'aiu' las tres porciones gravan", () => {
    const rows = buildAiuSummaryRows(portions, 'aiu');
    expect(rows.every((row) => row.taxable)).toBe(true);
    expect(rows.every((row) => row.badge === 'Gravable')).toBe(true);
  });

  it("bajo base 'subtotal' las tres gravan también (y el costo, que no es fila)", () => {
    const rows = buildAiuSummaryRows(portions, 'subtotal');
    expect(rows.every((row) => row.taxable)).toBe(true);
    expect(rows.some((row) => String(row.key) === 'costo')).toBe(false);
  });

  it('cada fila lleva su importe, y la porción en cero sigue siendo una fila', () => {
    const rows = buildAiuSummaryRows(
      { administracion: 0, imprevistos: 0, utilidad: 69864, costo: 0 },
      'utilidad',
    );
    expect(rows.length).toBe(3);
    expect(rows[0].amount).toBe(0);
    expect(rows[2].amount).toBe(69864);
  });
});

/**
 * Paso 8 — la base se aplica sola UNA vez, y después avisa en vez de pisar.
 *
 * La propiedad custodiada: se aplica sobre un documento virgen (operación 09,
 * plan aplicable, líneas capturadas, ninguna con componente) y JAMÁS vuelve a
 * hacerlo. Tras editar un importe a mano el documento cambia, el reparto
 * escrito deja de corresponder, y lo que sale es el aviso — no una
 * sobrescritura silenciosa de cifras que el operador no escribió.
 */
describe('invoice-create-page · auto-aplicación de la base AIU (paso 8)', () => {
  const virgen: AiuAutoApplyState = {
    isAiu: true,
    planMode: 'marcado',
    planReady: true,
    applied: false,
    lineCount: 1,
    linesWithComponent: 0,
    fingerprint: '2328800.00:costo',
    appliedFingerprint: null,
  };

  it('documento virgen con la primera línea capturada: se aplica sola', () => {
    expect(shouldAutoApplyAiuBase(virgen)).toBe(true);
  });

  it('ya aplicada: NUNCA vuelve a aplicarse sola', () => {
    expect(
      shouldAutoApplyAiuBase({
        ...virgen,
        applied: true,
        linesWithComponent: 0,
      }),
    ).toBe(false);
  });

  it('con una línea ya marcada a mano no se mete: cede el turno al aviso', () => {
    expect(
      shouldAutoApplyAiuBase({ ...virgen, linesWithComponent: 1 }),
    ).toBe(false);
  });

  it('sin líneas, sin plan aplicable o fuera de la operación AIU: no se aplica', () => {
    expect(shouldAutoApplyAiuBase({ ...virgen, lineCount: 0 })).toBe(false);
    expect(shouldAutoApplyAiuBase({ ...virgen, planReady: false })).toBe(false);
    expect(shouldAutoApplyAiuBase({ ...virgen, isAiu: false })).toBe(false);
  });

  /**
   * EL MODELO 2 NO SE APLICA SOLO, y no es una omisión: su plan queda `ready`
   * en cuanto hay un peso capturado. Con el operador a medio teclear el importe
   * del contrato —2 pesos leídos de 2.328.800— el automatismo escribiría tres
   * renglones de AIU que suman veintidós centavos y daría el reparto por hecho,
   * dejando el documento en 2.328.800,22 en vez de 2.587.555,56. El marcado no
   * puede equivocarse así porque no inventa importes.
   */
  it('bajo el Modelo 2 (creación de renglones) NUNCA se aplica sola', () => {
    expect(shouldAutoApplyAiuBase({ ...virgen, planMode: 'creacion' })).toBe(
      false,
    );
  });

  it('sin plan todavía no hay forma que aplicar: no se aplica', () => {
    expect(shouldAutoApplyAiuBase({ ...virgen, planMode: null })).toBe(false);
  });

  /**
   * El aviso de re-aplicación SÍ vive en los dos modelos: es la contrapartida
   * de no sobrescribir, y un documento del Modelo 2 al que le editaron un
   * importe después de aplicar a mano tiene exactamente el mismo problema.
   */
  it('el aviso de re-aplicación no distingue el modelo', () => {
    expect(
      shouldOfferAiuReapply({
        ...virgen,
        planMode: 'creacion',
        applied: true,
        fingerprint: '2500000.00:administracion',
        appliedFingerprint: '2328800.00:administracion',
      }),
    ).toBe(true);
  });

  it('tras aplicar y NO tocar nada: ni se re-aplica ni avisa', () => {
    const aplicado: AiuAutoApplyState = {
      ...virgen,
      applied: true,
      linesWithComponent: 1,
      fingerprint: '2328800.00:contrato',
      appliedFingerprint: '2328800.00:contrato',
    };
    expect(shouldAutoApplyAiuBase(aplicado)).toBe(false);
    expect(shouldOfferAiuReapply(aplicado)).toBe(false);
  });

  it('tras editar un importe a mano: NO sobrescribe y expone el aviso', () => {
    const editadoAMano: AiuAutoApplyState = {
      ...virgen,
      applied: true,
      linesWithComponent: 1,
      fingerprint: '2500000.00:contrato',
      appliedFingerprint: '2328800.00:contrato',
    };
    expect(shouldAutoApplyAiuBase(editadoAMano)).toBe(false);
    expect(shouldOfferAiuReapply(editadoAMano)).toBe(true);
  });

  it('sin haber aplicado nunca no hay nada que re-aplicar: el aviso calla', () => {
    expect(shouldOfferAiuReapply(virgen)).toBe(false);
  });

  it('la huella cambia con el importe y con la porción, no con la descripción', () => {
    const items = [{ aiu_component: 'contrato' }];
    const math = [{ base: 2328800 }];
    expect(aiuDocumentFingerprint(items, math)).toBe('2328800.00:contrato');
    expect(aiuDocumentFingerprint(items, [{ base: 2500000 }])).not.toBe(
      '2328800.00:contrato',
    );
    expect(aiuDocumentFingerprint([{ aiu_component: '' }], math)).toBe(
      '2328800.00:costo',
    );
    // Una línea añadida cambia la huella aunque las anteriores no se toquen.
    expect(
      aiuDocumentFingerprint(
        [...items, { aiu_component: '' }],
        [...math, { base: 1000 }],
      ),
    ).toBe('2328800.00:contrato|1000.00:costo');
  });
});

/**
 * Paso 6 — LA NO REGRESIÓN DEL MODELO 2.
 *
 * `'sumada'` es lo que emiten hoy todos los contratos AIU del sistema. La
 * propiedad custodiada es que ninguna de las funciones nuevas lo toca: pasarles
 * un reparto configurado no mueve ni un centavo mientras no haya una línea
 * `'contrato'`, que es la única forma del Modelo 1.
 */
describe('invoice-create-page · el Modelo 2 no cambia (paso 6)', () => {
  const iva19: TaxSelection = { ...IVA_19, tax_rate_id: 1, name: 'IVA 19 %' };
  const rows = [
    { item: { aiu_component: null }, input: { quantity: 1, unit_price: 2328800, discount_amount: 0, taxes: [] as TaxSelection[] } },
    { item: { aiu_component: 'administracion' }, input: { quantity: 1, unit_price: 129378, discount_amount: 0, taxes: [] as TaxSelection[] } },
    { item: { aiu_component: 'imprevistos' }, input: { quantity: 1, unit_price: 51751, discount_amount: 0, taxes: [] as TaxSelection[] } },
    { item: { aiu_component: 'utilidad' }, input: { quantity: 1, unit_price: 77627, discount_amount: 0, taxes: [iva19] } },
  ];

  const items = rows.map((row) => row.item);
  const math = rows.map((row) => computeLineMath(row.input));

  it('con reparto configurado o sin él, el documento del Modelo 2 da las MISMAS cifras', () => {
    const sinReparto = deriveAiuTotals(
      items,
      math,
      AIU_TAXABLE_BUCKETS_BY_BASIS['utilidad'],
    );
    const conReparto = deriveAiuTotals(
      items,
      math,
      AIU_TAXABLE_BUCKETS_BY_BASIS['utilidad'],
      REPARTO_523,
    );
    expect(conReparto).toEqual(sinReparto);
  });

  it('las cifras del Modelo 2 siguen siendo las históricas, al centavo', () => {
    const out = deriveAiuTotals(
      items,
      math,
      AIU_TAXABLE_BUCKETS_BY_BASIS['utilidad'],
      REPARTO_523,
    );
    expect(out.contractAmount).toBe(2587556);
    expect(out.taxableBase).toBe(77627);
    expect(out.taxAmount).toBeCloseTo(14749.13, 2);
    expect(out.portions.administracion).toBe(129378);
    expect(out.portions.imprevistos).toBe(51751);
    expect(out.portions.utilidad).toBe(77627);
    expect(out.portions.costo).toBe(2328800);
  });

  it('la fracción gravable del Modelo 2 sigue siendo binaria: 1 o 0', () => {
    const shares = items.map((item, index) =>
      aiuLineTaxableShare(
        String(item.aiu_component ?? ''),
        math[index].base,
        AIU_TAXABLE_BUCKETS_BY_BASIS['utilidad'],
        REPARTO_523,
      ),
    );
    expect(shares).toEqual([0, 0, 0, 1]);
  });
});

/**
 * Checklist viva — los helpers PUROS del faltante local y de la unión con los
 * hallazgos del backend. La orquestación (focus, debounce, validate-draft)
 * vive en el componente y exige el harness completo del store.
 */
describe('invoice-create-page · requisitos locales con destino', () => {
  it('localRequirement arma una fila focus con id local:', () => {
    const row = localRequirement(
      'customer_name',
      'Nombre del adquiriente',
      'Falta el nombre.',
      'customer_name',
    );
    expect(row.id).toBe('local:customer_name');
    expect(row.severity).toBe('blocker');
    expect(row.action).toEqual({
      label: 'Ir al campo',
      kind: 'focus',
      target: 'customer_name',
    });
    expect(isLocalRequirement(row)).toBe(true);
  });

  it('un aviso lleva severity required y una fila navigate conserva la ruta', () => {
    const warn = localRequirement('a', 'A', 'r', 'items.0.unit_code', {
      severity: 'required',
    });
    const nav = localRequirement('res', 'Resolución', 'r', '/admin/x', {
      kind: 'navigate',
    });
    expect(warn.severity).toBe('required');
    expect(nav.action?.kind).toBe('navigate');
    expect(nav.action?.target).toBe('/admin/x');
  });

  it('mergeRequirementsByTarget deja ganar a la primera lista y no repite destino', () => {
    const local = localRequirement('n', 'Nombre', 'local', 'customer_name');
    const backend = {
      id: 'identity:legal_name',
      label: 'Razón social',
      reason: 'backend',
      severity: 'blocker' as const,
      action: { label: 'Ir', kind: 'focus' as const, target: 'customer_name' },
    };
    const other = {
      ...backend,
      id: 'identity:email',
      action: { label: 'Ir', kind: 'focus' as const, target: 'customer_email' },
    };
    const merged = mergeRequirementsByTarget([local], [backend, other]);
    expect(merged.map((r) => r.id)).toEqual(['local:n', 'identity:email']);
  });

  it('una fila navigate y una focus al mismo texto de destino no se pisan', () => {
    const focus = localRequirement('a', 'A', 'r', 'x');
    const nav = localRequirement('b', 'B', 'r', 'x', { kind: 'navigate' });
    expect(mergeRequirementsByTarget([focus], [nav]).length).toBe(2);
  });
});

describe('invoice-create-page · isDocumentLikeTerm (consulta RUES del adquiriente)', () => {
  it('reconoce documentos con o sin puntos, guion de DV o espacios', () => {
    expect(isDocumentLikeTerm('900123456')).toBe(true);
    expect(isDocumentLikeTerm('900.123.456-8')).toBe(true);
    expect(isDocumentLikeTerm(' 1020 304 050 ')).toBe(true);
  });

  it('no consulta RUES por nombres, correos ni documentos de menos de 5 dígitos', () => {
    expect(isDocumentLikeTerm('Tecnicell')).toBe(false);
    expect(isDocumentLikeTerm('compras@tecnicell.co')).toBe(false);
    expect(isDocumentLikeTerm('1234')).toBe(false);
  });
});

describe('invoice-create-page · customerToAcquirerPrefill (precarga del adquiriente)', () => {
  const base = (overrides: Partial<Customer> = {}): Customer => ({
    id: 42,
    email: 'compras@acme.co',
    first_name: '',
    last_name: '',
    legal_name: 'ACME S.A.S.',
    phone: '6015550000',
    document_type: 'NIT',
    document_number: '900123456',
    verification_digit: '8',
    fiscal_responsibilities: ['O-13'],
    tax_regime: 'COMUN',
    person_type: 'JURIDICA',
    ...overrides,
  });

  it('prefiere la dirección de facturación y no pega la ciudad a la línea', () => {
    const prefill = customerToAcquirerPrefill(
      base({
        billing_address: {
          id: 1,
          address_line1: 'Cra 10 # 20-30',
          address_line2: 'Of. 401',
          city: 'Medellín',
          state_province: 'Antioquia',
          municipality_code: '05001',
        },
        addresses: [
          { id: 2, address_line1: 'Calle 1', city: 'Bogotá', municipality_code: '11001' },
        ],
      }),
    );
    expect(prefill.customer_address).toBe('Cra 10 # 20-30, Of. 401');
    expect(prefill.customer_municipality_code).toBe('05001');
    expect(prefill.customer_city_name).toBe('Medellín');
    expect(prefill.customer_department_name).toBe('Antioquia');
  });

  it('cae a la primera dirección de envío sin facturación', () => {
    const prefill = customerToAcquirerPrefill(
      base({
        billing_address: null,
        addresses: [
          { id: 2, address_line1: 'Calle 1 # 2-3', city: 'Bogotá', state_province: 'Bogotá D.C.', municipality_code: '11001' },
        ],
      }),
    );
    expect(prefill.customer_address).toBe('Calle 1 # 2-3');
    expect(prefill.customer_municipality_code).toBe('11001');
  });

  it('rellena identidad, régimen, responsabilidades y contacto de la ficha', () => {
    const prefill = customerToAcquirerPrefill(base());
    expect(prefill.customer_id).toBe(42);
    expect(prefill.customer_name).toBe('ACME S.A.S.');
    expect(prefill.customer_document_type).toBe('31');
    expect(prefill.customer_tax_id).toBe('900123456');
    expect(prefill.customer_verification_digit).toBe('8');
    expect(prefill.customer_person_type).toBe('JURIDICA');
    expect(prefill.customer_tax_regime).toBe('COMUN');
    expect(prefill.customer_fiscal_responsibilities).toEqual(['O-13']);
    expect(prefill.customer_email).toBe('compras@acme.co');
    expect(prefill.customer_phone).toBe('6015550000');
    expect(prefill.customer_address).toBe('');
  });

  it('persona sin tipo guardado: natural con cédula, nombre por nombres', () => {
    const prefill = customerToAcquirerPrefill(
      base({
        legal_name: null,
        first_name: 'Keilin',
        last_name: 'Sierra',
        document_type: 'CC',
        person_type: null,
        phone: null,
        addresses: [{ id: 3, address_line1: 'Mz 4 Casa 2', phone_number: '3001112233' }],
      }),
    );
    expect(prefill.customer_person_type).toBe('NATURAL');
    expect(prefill.customer_name).toBe('Keilin Sierra');
    expect(prefill.customer_phone).toBe('3001112233');
  });

  it('pide la ficha completa sólo si falta dirección o municipio', () => {
    expect(customerNeedsFullRecord(base())).toBe(true);
    expect(
      customerNeedsFullRecord(
        base({ billing_address: { id: 1, address_line1: 'x', municipality_code: '' } }),
      ),
    ).toBe(true);
    expect(
      customerNeedsFullRecord(
        base({ billing_address: { id: 1, address_line1: 'x', municipality_code: '05001' } }),
      ),
    ).toBe(false);
    expect(customerInvoiceAddress(base())).toBeNull();
  });
});

describe('invoice-create-page · fillEmptyAcquirerFields / unwrapCustomerResponse', () => {
  it('sólo completa lo vacío y nunca toca customer_id', () => {
    const prefill = customerToAcquirerPrefill({
      id: 7,
      email: 'a@b.co',
      first_name: 'Ana',
      last_name: 'Ruiz',
      document_type: 'CC',
      document_number: '1020304050',
      billing_address: { id: 1, address_line1: 'Cra 1', city: 'Cali', municipality_code: '76001' },
    });
    const patch = fillEmptyAcquirerFields(
      {
        customer_id: 7,
        customer_email: 'escrito@mano.co',
        customer_address: '',
        customer_municipality_code: null,
        customer_fiscal_responsibilities: [],
      },
      prefill,
    );
    expect(patch['customer_id']).toBeUndefined();
    expect(patch['customer_email']).toBeUndefined();
    expect(patch['customer_address']).toBe('Cra 1');
    expect(patch['customer_municipality_code']).toBe('76001');
    expect(patch['customer_fiscal_responsibilities']).toBeUndefined();
  });

  it('acepta la ficha a secas o envuelta en data', () => {
    expect(unwrapCustomerResponse({ id: 3, email: '' })?.id).toBe(3);
    expect(unwrapCustomerResponse({ data: { id: 4 } })?.id).toBe(4);
    expect(unwrapCustomerResponse({ success: false })).toBeNull();
    expect(unwrapCustomerResponse(null)).toBeNull();
  });
});

describe('invoice-create-page · missingAcquirerEmissionFields (validación en pantalla)', () => {
  const state = (overrides: Partial<AcquirerEmissionState> = {}): AcquirerEmissionState => ({
    customer_id: null,
    customer_name: '',
    customer_tax_id: '',
    customer_document_type: '31',
    customer_address: '',
    customer_municipality_code: '',
    customer_email: 'compras@acme.co',
    isExport: false,
    ...overrides,
  });
  const fields = (s: AcquirerEmissionState) =>
    missingAcquirerEmissionFields(s).map((missing) => missing.field);

  it('consumidor final (sin documento) no exige nada', () => {
    expect(fields(state())).toEqual([]);
  });

  it('con documento y sin ficha exige nombre, dirección y municipio', () => {
    expect(fields(state({ customer_tax_id: '900123456' }))).toEqual([
      'customer_name',
      'customer_address',
      'customer_municipality_code',
    ]);
  });

  it('con ficha vinculada el nombre lo pone el servidor; la dirección sigue', () => {
    expect(
      fields(state({ customer_id: 9, customer_tax_id: '900123456', customer_address: 'Cra 1' })),
    ).toEqual(['customer_municipality_code']);
  });

  it('dirección completa con municipio no deja faltantes', () => {
    expect(
      fields(
        state({
          customer_tax_id: '900123456',
          customer_name: 'ACME',
          customer_address: 'Cra 1',
          customer_municipality_code: '05001',
        }),
      ),
    ).toEqual([]);
  });

  it('municipio sin dirección pide la dirección; sin tipo de documento lo pide', () => {
    expect(fields(state({ customer_municipality_code: '05001' }))).toEqual([
      'customer_address',
    ]);
    expect(
      fields(
        state({
          customer_tax_id: '1',
          customer_name: 'X',
          customer_document_type: '',
          customer_address: 'a',
          customer_municipality_code: '05001',
        }),
      ),
    ).toEqual(['customer_document_type']);
  });

  it('exportación no exige dirección ni municipio DANE', () => {
    expect(
      fields(state({ customer_tax_id: '900123456', customer_name: 'ACME', isExport: true })),
    ).toEqual([]);
  });

  describe('correo del adquiriente (obligatorio en captura manual)', () => {
    const complete = (overrides: Partial<AcquirerEmissionState> = {}) =>
      state({
        customer_tax_id: '900123456',
        customer_name: 'ACME',
        customer_address: 'Cra 1',
        customer_municipality_code: '05001',
        ...overrides,
      });

    it('adquiriente con documento sin correo ⇒ bloquea con «Requerido para emitir»', () => {
      const missing = missingAcquirerEmissionFields(complete({ customer_email: '' }));
      expect(missing.map((m) => m.field)).toEqual(['customer_email']);
      expect(missing[0].label).toBe('Correo del adquiriente');
      expect(missing[0].reason).toContain('Requerido para emitir');
    });

    it('correo en blanco (sólo espacios) cuenta como ausente', () => {
      expect(fields(complete({ customer_email: '   ' }))).toEqual(['customer_email']);
    });

    it('cliente vinculado sin correo también lo exige (la ficha no lo trae)', () => {
      expect(
        fields(complete({ customer_id: 9, customer_name: '', customer_email: null })),
      ).toEqual(['customer_email']);
    });

    it('consumidor final sin documento queda exento', () => {
      expect(fields(state({ customer_email: '' }))).toEqual([]);
    });

    it('consumidor final con el documento genérico 222222222222 queda exento', () => {
      expect(
        fields(complete({ customer_tax_id: '222222222222', customer_email: '' })),
      ).toEqual([]);
    });

    it('con correo no aparece', () => {
      expect(fields(complete())).toEqual([]);
    });
  });
});

describe('invoice-create-page · alta inline del adquiriente', () => {
  it('RUES jurídica → base con razón social y sigla del documento', () => {
    const inline = externalIdentityToInlineCustomer({
      source: 'rues',
      document_type: 'NIT',
      document_number: '900123456',
      verification_digit: '8',
      person_type: 'JURIDICA',
      legal_name: 'ACME S.A.S.',
      first_name: null,
      last_name: null,
      registration_status: 'ACTIVA',
      is_active: true,
      last_renewed_year: 2026,
      chamber: 'Bogotá',
      source_updated_at: null,
    });
    expect(inline.legal_name).toBe('ACME S.A.S.');
    expect(inline.document_type).toBe('NIT');
    expect(inline.person_type).toBe('JURIDICA');
    expect(inline.first_name).toBe('');
  });

  it('la pantalla manda: correo, régimen y documento salen del formulario; vacíos se omiten', () => {
    const result = buildInlineCustomerFromForm(
      {
        first_name: '',
        last_name: '',
        legal_name: 'ACME S.A.S.',
        document_type: 'NIT',
        document_number: '900123456',
        verification_digit: '8',
        person_type: 'JURIDICA',
        ciiu_code: '4711',
      },
      {
        customer_name: 'ACME SAS',
        customer_person_type: 'JURIDICA',
        customer_email: 'compras@acme.co',
        customer_phone: '',
        customer_tax_regime: '',
        customer_fiscal_responsibilities: ['O-13'],
      },
      { taxIdBase: '900123456', dv: '8', isNit: true },
    );
    expect(result.legal_name).toBe('ACME SAS');
    expect(result.email).toBe('compras@acme.co');
    expect('phone' in result).toBe(false);
    expect('tax_regime' in result).toBe(false);
    expect(result.fiscal_responsibilities).toEqual(['O-13']);
    expect(result.ciiu_code).toBe('4711');
    expect(result.verification_digit).toBe('8');
  });

  it('cédula: persona natural, sin DV, nombre corregido va entero', () => {
    const result = buildInlineCustomerFromForm(
      { first_name: 'Keilin', last_name: 'Sierra', document_type: 'CC', person_type: 'NATURAL' },
      { customer_name: 'Keilin Luz Sierra Toro', customer_person_type: 'JURIDICA' },
      { taxIdBase: '1118860902', dv: '', isNit: false },
    );
    expect(result.person_type).toBe('NATURAL');
    expect(result.verification_digit).toBeNull();
    expect(result.first_name).toBe('Keilin Luz Sierra Toro');
    expect(result.last_name).toBe('');
    expect(result.document_number).toBe('1118860902');
  });

  it('nombre sin cambios conserva nombres y apellidos separados', () => {
    const result = buildInlineCustomerFromForm(
      { first_name: 'Keilin', last_name: 'Sierra', person_type: 'NATURAL' },
      { customer_name: 'Keilin Sierra' },
      { taxIdBase: '1118860902', dv: '', isNit: false },
    );
    expect(result.first_name).toBe('Keilin');
    expect(result.last_name).toBe('Sierra');
  });

  it('dirección del modal de alta: líneas sin ciudad, municipio y nombres', () => {
    expect(
      addressPayloadToAcquirerAddress({
        address_line1: 'Cra 10 # 20-30',
        address_line2: null,
        city: 'Medellín',
        state_province: 'Antioquia',
        municipality_code: '05001',
      }),
    ).toEqual({
      customer_address: 'Cra 10 # 20-30',
      customer_municipality_code: '05001',
      customer_city_name: 'Medellín',
      customer_department_name: 'Antioquia',
    });
  });
});

/**
 * «Cargar documentos» (escáner IA) — `planInvoiceDraft`, probado donde es
 * PURO, y aplicado sobre un `FormGroup` real con los MISMOS nombres de
 * control que `invoiceForm`. El componente de página no se instancia aquí por
 * lo mismo que el resto de este spec (harness completo de store y servicios);
 * lo que se custodia es que el plan escribe los controles correctos y deja
 * las marcas «IA»/«Revisar» donde corresponde.
 */
describe('invoice-create-page · planInvoiceDraft (borrador IA)', () => {
  const field = <T>(value: T | null, confidence = 95): DraftField<T> => ({
    value,
    confidence,
    warning: null,
  });
  const empty = <T>(): DraftField<T> => field<T>(null, 0);

  const iva19: TaxOption = { id: 1, name: 'IVA 19%', rate: 19, tax_type: 'iva' };

  const draftLine = (
    description: string,
    quantity: number,
    unitPrice: number,
    taxRate: number,
  ): InvoiceDraftLine => ({
    description: field(description),
    quantity: field(quantity),
    unit_price: field(unitPrice),
    discount_percent: empty<number>(),
    tax_rate: field(taxRate),
    sku: null,
    product_id: null,
    product_variant_id: null,
    match_status: 'none',
    match_confidence: 0,
  });

  const sample = (): InvoiceDraftScanResult => ({
    acquirer: {
      document_type: field('NIT'),
      document_number: field('900123456'),
      verification_digit: empty<string>(),
      person_type: field<'NATURAL' | 'JURIDICA'>('JURIDICA'),
      name: field('Constructora Andina SAS'),
      // Confianza baja ⇒ «Revisar».
      email: field('compras@andina.co', 40),
      phone: empty<string>(),
      address_line: field('Cra 10 # 20-30'),
      city_name: field('Bogotá'),
      department_name: field('Bogotá D.C.'),
      municipality_code: field('11001'),
      tax_regime: empty<string>(),
      fiscal_responsibilities: empty<string[]>(),
      existing_customer_id: null,
    },
    invoice: {
      issue_date: field('2026-10-14'),
      due_date: empty<string>(),
      currency: field('COP'),
      reference: field('OC-77'),
      notes: field('Anticipo del 50 %'),
    },
    payment: {
      payment_form: field<'cash' | 'credit'>('credit'),
      payment_term_days: field(30),
      payment_method_hint: field('transferencia'),
    },
    lines: [
      draftLine('Diseño estructural', 1, 1000000, 19),
      // 7 % no existe en el catálogo ⇒ sin impuesto y «Revisar: impuesto».
      draftLine('Visita técnica', 2, 150000, 7),
    ],
    totals: { subtotal: 1300000, tax_total: 190000, total: 1490000, consistent: false },
    note_applied: 'Se facturó el 50 % del anticipo.',
    missing_fields: ['acquirer.phone'],
    requires_review: ['lines.1.unit_price'],
    extraction_notes: null,
    documents_scanned: 2,
  });

  const ctx = (
    overrides: Partial<InvoiceDraftPlanContext> = {},
  ): InvoiceDraftPlanContext => ({
    today: '2026-10-14',
    currentNotes: '',
    notesLimit: 500,
    foreignCurrencies: ['USD', 'EUR'],
    taxes: [iva19],
    currentItems: [{ description: '', unit_price: 0, product_id: null }],
    maxLines: INVOICE_MAX_LINES,
    descriptionLimit: 300,
    ...overrides,
  });

  /** Los controles de `invoiceForm` que toca el borrador, con sus nombres reales. */
  const buildForm = (): FormGroup =>
    new FormGroup({
      customer_id: new FormControl<number | null>(null),
      customer_name: new FormControl(''),
      customer_document_type: new FormControl('31'),
      customer_tax_id: new FormControl(''),
      customer_verification_digit: new FormControl(''),
      customer_person_type: new FormControl('JURIDICA'),
      customer_tax_regime: new FormControl(''),
      customer_fiscal_responsibilities: new FormControl<string[]>([]),
      customer_email: new FormControl(''),
      customer_phone: new FormControl(''),
      customer_address: new FormControl(''),
      customer_municipality_code: new FormControl(''),
      customer_city_name: new FormControl(''),
      customer_department_name: new FormControl(''),
      issue_date: new FormControl('2026-10-14'),
      due_date: new FormControl({ value: '2026-10-14', disabled: true }),
      payment_form: new FormControl('1'),
      payment_means_code: new FormControl('10'),
      notes: new FormControl(''),
      use_foreign_currency: new FormControl(false),
      foreign_currency: new FormControl(''),
      items: new FormArray<FormGroup>([]),
    });

  const lineGroup = () =>
    new FormGroup({
      product_id: new FormControl<number | null>(null),
      product_name: new FormControl(''),
      description: new FormControl(''),
      quantity: new FormControl(1),
      unit_price: new FormControl(0),
      discount_amount: new FormControl(0),
      taxes: new FormControl<TaxSelection[]>([]),
    });

  it('precarga adquiriente, cabecera, pago y líneas en los controles reales', () => {
    const plan = planInvoiceDraft(sample(), ctx());
    const form = buildForm();

    // Mismo orden que la página: patch → syncDueDate (habilita en crédito) → vencimiento.
    form.patchValue({ ...plan.acquirer.patch, customer_id: null });
    form.patchValue(plan.invoice.patch);
    form.get('due_date')!.enable();
    form.get('due_date')!.setValue(plan.invoice.dueDate);
    const items = form.get('items') as FormArray<FormGroup>;
    if (plan.replaceLines) items.clear();
    for (const line of plan.lines) {
      const group = lineGroup();
      group.patchValue(line.value);
      items.push(group);
    }

    const raw = form.getRawValue();
    expect(raw.customer_document_type).toBe('31');
    expect(raw.customer_tax_id).toBe('900123456');
    expect(raw.customer_name).toBe('Constructora Andina SAS');
    expect(raw.customer_address).toBe('Cra 10 # 20-30');
    expect(raw.customer_municipality_code).toBe('11001');
    expect(raw.customer_city_name).toBe('Bogotá');
    expect(raw.payment_form).toBe('2');
    expect(raw.due_date).toBe('2026-11-13');
    expect(raw.payment_means_code).toBe('47');
    expect(raw.notes).toContain('Anticipo del 50 %');
    expect(raw.notes).toContain('Referencia: OC-77');
    // COP no enciende la conversión.
    expect(raw.use_foreign_currency).toBe(false);

    expect(plan.replaceLines).toBe(true);
    expect(items.length).toBe(2);
    expect(items.at(0).get('description')!.value).toBe('Diseño estructural');
    expect(items.at(0).get('unit_price')!.value).toBe(1000000);
    expect(items.at(0).get('taxes')!.value[0].tax_rate_id).toBe(1);
    expect(items.at(1).get('quantity')!.value).toBe(2);
    expect(items.at(1).get('taxes')!.value).toEqual([]);

    // La base del alta inline lleva la sigla, que la pantalla no expone.
    expect(plan.inlineBase.document_type).toBe('NIT');
    expect(plan.inlineBase.legal_name).toBe('Constructora Andina SAS');
  });

  it('marca lo leído como IA y lo dudoso como Revisar (pending gana)', () => {
    const plan = planInvoiceDraft(sample(), ctx());

    expect(plan.headerMarks['customer_name']).toBe('ai');
    expect(plan.headerMarks['customer_tax_id']).toBe('ai');
    expect(plan.headerMarks['payment_form']).toBe('ai');
    expect(plan.headerMarks['due_date']).toBe('ai');
    expect(plan.headerMarks['notes']).toBe('ai');
    // Confianza 40 < 75: lo escribió la IA, pero hay que revisarlo.
    expect(plan.headerMarks['customer_email']).toBe('pending');
    // `missing_fields` del backend.
    expect(plan.headerMarks['customer_phone']).toBe('pending');

    const [first, second] = plan.lines;
    expect(first.mark.ai).toEqual(
      jasmine.arrayContaining(['description', 'quantity', 'unit_price', 'taxes']),
    );
    expect(first.mark.pending).toEqual([]);
    expect(second.mark.pending).toEqual(
      jasmine.arrayContaining(['taxes', 'unit_price']),
    );
    expect(second.mark.note).toContain('7 %');
  });

  it('borrador sin correo del adquiriente ⇒ el correo queda en «Revisar»', () => {
    const draft = sample();
    draft.acquirer = { ...draft.acquirer, email: empty<string>() };
    const plan = planInvoiceDraft(draft, ctx());
    expect(plan.headerMarks['customer_email']).toBe('pending');
    // Y el faltante bloquea la emisión mientras siga vacío.
    expect(
      missingAcquirerEmissionFields({
        customer_id: null,
        customer_name: plan.acquirer.patch['customer_name'],
        customer_tax_id: plan.acquirer.patch['customer_tax_id'],
        customer_document_type: plan.acquirer.patch['customer_document_type'],
        customer_address: plan.acquirer.patch['customer_address'],
        customer_municipality_code: plan.acquirer.patch['customer_municipality_code'],
        customer_email: plan.acquirer.patch['customer_email'] ?? '',
        isExport: false,
      }).map((m) => m.field),
    ).toEqual(['customer_email']);
  });

  it('el aviso nombra pendientes, nota aplicada y totales que no cuadran', () => {
    const { notice } = planInvoiceDraft(sample(), ctx());
    expect(notice.documents).toBe(2);
    expect(notice.pending).toEqual(
      jasmine.arrayContaining(['Teléfono del adquiriente', 'Línea 2: precio unitario']),
    );
    expect(notice.noteApplied).toBe('Se facturó el 50 % del anticipo.');
    expect(notice.totalsInconsistent).toBe(true);
    expect(notice.documentTotal).toBe(1490000);
  });

  it('el aviso trae el N de «FacturIA completó N campos» (adquiriente como nuevo)', () => {
    const plan = planInvoiceDraft(sample(), ctx());
    expect(plan.notice.filled).toBe(plan.filled.filled);
    expect(plan.notice.filled).toBeGreaterThan(0);
    // Cliente existente: el adquiriente sale de la ficha y no cuenta.
    const withoutAcquirer = countDraftFilledFields(plan, { includeAcquirer: false });
    expect(withoutAcquirer.filled).toBe(plan.filled.filled - plan.filled.acquirer);
    expect(facturiaFilledHeadline(plan.notice.filled)).toBe(
      `FacturIA completó ${plan.notice.filled} campos · revisa los marcados`,
    );
  });

  it('con líneas capturadas AGREGA al final y respeta el tope', () => {
    const plan = planInvoiceDraft(
      sample(),
      ctx({
        currentItems: [
          { description: 'Línea del operador', unit_price: 5000, product_id: null },
          { description: '', unit_price: 0, product_id: null },
        ],
        maxLines: 2,
      }),
    );
    expect(plan.replaceLines).toBe(false);
    // Una capturada ocupa un lugar de dos: cabe una sola leída.
    expect(plan.lines.length).toBe(1);
    expect(plan.droppedLines).toBe(1);
    expect(plan.notice.unresolved.join(' ')).toContain('no se cargaron');
  });

  it('retenciones leídas ⇒ filas sufridas; con filas ya capturadas no se tocan; conteo del aviso', () => {
    const draft: InvoiceDraftScanResult = {
      ...sample(),
      withholdings: [
        {
          type: field('retefuente' as const),
          rate: field(4),
          concept_hint: 'Servicios',
        },
      ],
    };
    const concepts = [
      { id: 9, label: '2307 · Servicios', name: 'Servicios', ratePercent: 4, type: 'retefuente' },
    ];
    const plan = planInvoiceDraft(draft, ctx({ withholdingConcepts: concepts }));
    expect(plan.withholdings).toEqual([
      jasmine.objectContaining({ concept_id: 9, role: 'suffered', rate: 4 }),
    ]);
    expect(plan.filled.withholdings).toBe(1);
    expect(plan.filled.filled).toBe(
      plan.filled.acquirer + plan.filled.document + plan.filled.lines + 1,
    );
    expect(plan.filled.lines).toBeGreaterThan(0);

    const kept = planInvoiceDraft(
      draft,
      ctx({ withholdingConcepts: concepts, currentWithholdings: 1 }),
    );
    expect(kept.withholdings).toEqual([]);
    expect(kept.notice.unresolved.join(' ')).toContain('ya tiene retenciones');
  });

  it('isCapturedInvoiceLine: descripción, precio o producto cuentan como trabajo', () => {
    expect(isCapturedInvoiceLine({ description: '', unit_price: 0, product_id: null })).toBe(false);
    expect(isCapturedInvoiceLine({ description: ' x ' })).toBe(true);
    expect(isCapturedInvoiceLine({ unit_price: 10 })).toBe(true);
    expect(isCapturedInvoiceLine({ product_id: 7 })).toBe(true);
  });

  it('dropRowMarkField suelta el campo editado y la fila cuando no queda nada', () => {
    const mark = { ai: ['description'], pending: ['taxes'], note: 'n' };
    expect(dropRowMarkField(mark, 'taxes')).toEqual({
      ai: ['description'],
      pending: [],
      note: 'n',
    });
    expect(dropRowMarkField({ ai: ['description'], pending: [] }, 'description')).toBeNull();
  });
});

/**
 * «Emitir directamente» y aviso de FacturIA, probados donde son PUROS (la
 * página exige el harness completo del store; ver la nota del primer bloque).
 */
describe('invoice-create-page · «Emitir directamente» (emit_immediately)', () => {
  const payload = {
    invoice_type: 'sales_invoice',
    issue_date: '2026-10-14',
    items: [],
  } as unknown as CreateInvoiceDto;

  it('apagado: el payload sale igual, sin la clave', () => {
    const out = withEmitImmediately(payload, false);
    expect(out).toBe(payload);
    expect('emit_immediately' in out).toBeFalse();
  });

  it('encendido: agrega emit_immediately=true sin mutar el original', () => {
    const out = withEmitImmediately(payload, true);
    expect(out.emit_immediately).toBeTrue();
    expect(out.items).toBe(payload.items);
    expect('emit_immediately' in payload).toBeFalse();
  });

  it('sin emission (o no intentada) ⇒ flujo de siempre', () => {
    expect(resolveEmissionResult(undefined)).toEqual({ kind: 'none' });
    expect(resolveEmissionResult(null)).toEqual({ kind: 'none' });
    expect(
      resolveEmissionResult({ attempted: false, success: false, phase: null }),
    ).toEqual({ kind: 'none' });
  });

  it('emission.success ⇒ «emitted»', () => {
    expect(
      resolveEmissionResult({ attempted: true, success: true, phase: null, status: 'sent' }),
    ).toEqual({ kind: 'emitted' });
  });

  it('emission.success === false ⇒ advertencia con el motivo del backend', () => {
    expect(
      resolveEmissionResult({
        attempted: true,
        success: false,
        phase: 'send',
        message: 'La DIAN no respondió a tiempo.',
      }),
    ).toEqual({
      kind: 'failed',
      message: 'La factura se creó pero no se pudo emitir: La DIAN no respondió a tiempo.',
    });
  });

  it('fallo sin mensaje ⇒ advertencia genérica que invita a reintentar', () => {
    const result = resolveEmissionResult({
      attempted: true,
      success: false,
      phase: 'validate',
      message: '  ',
    });
    expect(result.kind).toBe('failed');
    expect(result.kind === 'failed' && result.message).toBe(
      'La factura se creó pero no se pudo emitir. Ábrela para reintentar la emisión.',
    );
  });

  it('el detalle de la factura creada se abre en el listado con ?invoiceId=', () => {
    expect(invoiceDetailNavigation(321)).toEqual({
      commands: ['/admin/invoicing/invoices'],
      extras: { queryParams: { invoiceId: 321 } },
    });
  });
});

describe('invoice-create-page · aviso de FacturIA', () => {
  it('N campos, singular y cero sin la palabra «borrador»', () => {
    expect(facturiaFilledHeadline(12)).toBe('FacturIA completó 12 campos · revisa los marcados');
    expect(facturiaFilledHeadline(1)).toBe('FacturIA completó 1 campo · revisa los marcados');
    const zero = facturiaFilledHeadline(0);
    expect(zero).toContain('FacturIA');
    expect(zero.toLowerCase()).not.toContain('borrador');
    expect(facturiaFilledHeadline(Number.NaN)).toBe(zero);
  });
});

/**
 * QUI-1265 — Como quien factura en la tienda B, quiero agregar a mi tienda al
 * cliente de otra tienda que ya tiene ese correo, y usarlo en la factura.
 *
 * Se ejecuta el método real sobre los campos que usa: montar la página completa
 * exige el harness del store (ver la nota del primer spec).
 */
describe('invoice-create-page · «Agregar a esta tienda» (QUI-1265)', () => {
  const customer = { id: 7, email: 'ana@test.co', first_name: 'Ana' } as Customer;
  const setup = () => {
    const response = new Subject<Customer>();
    const page = {
      conflictingCustomer: signal<unknown>({ id: 7, document: '', email: 'ana@test.co', otherStore: true }),
      linkingConflictingCustomer: signal(false),
      customersService: {
        addToStoreByEmail: jasmine.createSpy('addToStoreByEmail').and.returnValue(response),
      },
      destroyRef: { onDestroy: () => () => undefined } as unknown as DestroyRef,
      toastService: { error: jasmine.createSpy('error') },
      selectCustomer: jasmine.createSpy('selectCustomer'),
      clearSubmitError: jasmine.createSpy('clearSubmitError'),
    };
    const click = () =>
      InvoiceCreatePageComponent.prototype.selectConflictingCustomer.call(
        page as unknown as InvoiceCreatePageComponent,
      );
    return { page, response, click };
  };

  it('el 409 de un cliente de otra tienda conserva el correo escrito y ofrece agregarlo', () => {
    const page = {
      submitting: signal(true),
      createResultUncertain: false,
      persistPendingRequestKey: () => undefined,
      submitError: signal<string | null>(null),
      submitErrorCode: signal<string | null>(null),
      submitErrorDetails: signal<string[]>([]),
      conflictingCustomer: signal<unknown>(null),
      isArithmeticRejection: () => false,
    };
    const fail = (existing_customer: object) =>
      (InvoiceCreatePageComponent.prototype as unknown as {
        onCreateFailed(failure: unknown, form: null): void;
      }).onCreateFailed.call(page, {
        error: 'Conflicto', errorCode: 'SYS_CONFLICT_001', httpStatus: 409,
        details: { kind: 'email', value: 'ana@test.co', existing_customer_id: 7, existing_customer },
      }, null);

    fail({ id: 7, in_store: false });
    expect(page.conflictingCustomer()).toEqual({
      id: 7, document: '', otherStore: true, email: 'ana@test.co',
    });
    expect(page.submitError()).toContain('agrégalo a esta tienda');

    page.submitting.set(true);
    fail({ ...customer, in_store: true });
    expect(page.conflictingCustomer()).toEqual({
      id: 7, document: '', otherStore: false, customer: { ...customer, in_store: true } as never,
    });
  });

  it('enlaza por correo y luego selecciona; un doble clic envía una sola petición', () => {
    const { page, response, click } = setup();
    click();
    click();

    expect(page.customersService.addToStoreByEmail).toHaveBeenCalledOnceWith('ana@test.co');
    expect(page.linkingConflictingCustomer()).toBeTrue();
    expect(page.selectCustomer).not.toHaveBeenCalled();

    response.next(customer);
    response.complete();

    expect(page.selectCustomer).toHaveBeenCalledOnceWith(customer);
    expect(page.conflictingCustomer()).toBeNull();
    expect(page.linkingConflictingCustomer()).toBeFalse();
  });

  it('si falla muestra el motivo, no selecciona y deja reintentar', () => {
    const { page, response, click } = setup();
    const message = 'Ya existe un cliente con este documento en esta tienda: Luis Gómez';
    click();
    response.error({
      status: 409,
      error: { error_code: 'SYS_CONFLICT_001', message, details: { kind: 'document' } },
    });

    expect(page.toastService.error).toHaveBeenCalledOnceWith(message);
    expect(page.selectCustomer).not.toHaveBeenCalled();
    expect(page.linkingConflictingCustomer()).toBeFalse();
  });
});

/**
 * QUI-1266 — Como quien factura, quiero corregir el número buscado sin ver el
 * resultado anterior ni que el sistema elija un cliente por mí.
 */
describe('invoice-create-page · corregir el número buscado (QUI-1266)', () => {
  interface SearchMethods {
    onCustomerQuery(event: Event): void;
    onCustomerSearchResults(term: string, results: Customer[]): void;
  }
  const methods = InvoiceCreatePageComponent.prototype as unknown as SearchMethods;
  const ana = { id: 7, document_number: '10203040' } as Customer;
  const setup = () => {
    const page = {
      customerQuery: signal(''),
      customerResults: signal<Customer[]>([]),
      externalResult: signal<unknown>(null),
      externalLoading: signal(false),
      clearExternalLookup: jasmine.createSpy('clearExternalLookup'),
      customerSearch$: new Subject<string>(),
      lookupDocumentThenExternal: jasmine.createSpy('lookupDocumentThenExternal'),
      selectCustomer: jasmine.createSpy('selectCustomer'),
    };
    const type = (value: string) =>
      methods.onCustomerQuery.call(page, { target: { value } } as unknown as Event);
    const answer = (term: string, results: Customer[]) =>
      methods.onCustomerSearchResults.call(page, term, results);
    return { page, type, answer };
  };

  it('al cambiar el número quita los resultados anteriores e ignora la respuesta tardía', () => {
    const { page, type, answer } = setup();
    type('10203040');
    answer('10203040', [ana]);
    expect(page.customerResults()).toEqual([ana]);

    type('99999999');
    expect(page.customerResults()).toEqual([]);
    answer('10203040', [ana]);
    expect(page.customerResults()).toEqual([]);
  });

  it('un número con el mismo prefijo ofrece el cliente en la lista, sin elegirlo', () => {
    const { page, type, answer } = setup();
    type('102030');
    answer('102030', [ana]);
    expect(page.customerResults()).toEqual([ana]);
    expect(page.selectCustomer).not.toHaveBeenCalled();
  });

  it('sin coincidencias sigue consultando el documento exacto', () => {
    const { page, type, answer } = setup();
    type('900123456');
    answer('900123456', []);
    expect(page.lookupDocumentThenExternal).toHaveBeenCalledOnceWith('900123456');
  });
});

/**
 * QUI-1266 — la página real (constructor incluido, sin plantilla): lo que se
 * teclea pasa por el debounce y el `switchMap` de verdad.
 */
describe('invoice-create-page · volver a buscar el mismo número (QUI-1266)', () => {
  const ana = { id: 7, first_name: 'Ana', document_number: '10203040' } as Customer;
  let page: InvoiceCreatePageComponent;
  let customers: jasmine.SpyObj<CustomersService>;
  const toast = { warning: jasmine.createSpy('warning') };
  let withholdingCatalog: jasmine.SpyObj<InvoiceWithholdingCatalogService>;

  const search = (value: string) => {
    page.onCustomerQuery({ target: { value } } as unknown as Event);
    jasmine.clock().tick(300);
  };

  beforeEach(() => {
    withholdingCatalog = jasmine.createSpyObj<InvoiceWithholdingCatalogService>(
      'InvoiceWithholdingCatalogService',
      ['load'],
    );
    customers = jasmine.createSpyObj<CustomersService>('CustomersService', [
      'getCustomers',
      'getCustomer',
      'lookupByDocument',
      'lookupExternalByDocument',
    ]);
    customers.getCustomers.and.returnValue(of({ data: [ana] }) as never);
    customers.getCustomer.and.returnValue(NEVER);
    customers.lookupByDocument.and.returnValue(of(null));
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: CustomersService, useValue: customers },
        {
          provide: Store,
          useValue: { select: () => of([]), selectSignal: () => signal(null), dispatch: () => undefined },
        },
        { provide: Actions, useValue: NEVER },
        { provide: Router, useValue: {} },
        { provide: ActivatedRoute, useValue: {} },
        { provide: InvoicingService, useValue: {} },
        { provide: DialogService, useValue: {} },
        { provide: ToastService, useValue: toast },
        { provide: CurrencyFormatService, useValue: { loadCurrency: () => undefined } },
        { provide: InvoiceTaxCatalogService, useValue: { catalogState: signal(null) } },
        { provide: InvoiceAiuSettingsService, useValue: {} },
        { provide: InvoiceWithholdingCatalogService, useValue: withholdingCatalog },
        { provide: ExchangeRateService, useValue: {} },
        { provide: InvoiceEmitReadinessService, useValue: {} },
        { provide: InvoiceProfileService, useValue: {} },
        { provide: PrintGatewayClientService, useValue: {} },
        { provide: StoreSettingsFacade, useValue: { timezone: () => 'America/Bogota', settings: signal(null) } },
      ],
    });
    page = TestBed.runInInjectionContext(() => new InvoiceCreatePageComponent());
    jasmine.clock().install();
    jasmine.clock().mockDate(new Date(2026, 11, 17));
  });

  afterEach(() => jasmine.clock().uninstall());

  it('elegir, «Cambiar cliente» y repetir el número consulta otra vez', () => {
    search('10203040');
    page.selectCustomer(page.customerResults()[0]);
    page.changeCustomer();
    expect(page.customerResults()).toEqual([]);

    search('10203040');
    expect(customers.getCustomers).toHaveBeenCalledTimes(2);
    expect(page.customerResults()).toEqual([ana]);
  });

  it('cambiar el número y dejarlo igual corta la consulta externa vieja: no pisa la identidad hallada', () => {
    const first = new Subject<ExternalCustomerLookupResult>();
    const second = new Subject<ExternalCustomerLookupResult>();
    const found = { found: true } as ExternalCustomerLookupResult;
    customers.getCustomers.and.returnValue(of({ data: [] }) as never);
    customers.lookupExternalByDocument.and.returnValues(first, second);

    search('900123456');
    expect(first.observed).toBeTrue();
    page.onCustomerQuery({ target: { value: '9001234567' } } as unknown as Event);
    expect(first.observed).toBeFalse();
    search('900123456');

    second.next(found);
    first.next({ found: false, unavailable: true });
    expect(page.externalResult()).toBe(found);
    expect(page.externalLoading()).toBeFalse();
  });

  it('elegir un cliente corta la consulta por documento en vuelo', () => {
    const lookup = new Subject<Customer | null>();
    customers.getCustomers.and.returnValue(of({ data: [] }) as never);
    customers.lookupByDocument.and.returnValue(lookup);
    search('900123456');
    expect(page.externalLoading()).toBeTrue();

    page.selectCustomer(ana);
    expect(lookup.observed).toBeFalse();
    expect(page.externalLoading()).toBeFalse();
  });

  /** QUI-1208 — 2,5 % hasta el 31-dic-2026 y 3 % desde el 1-ene-2027. */
  describe('retención que sigue la tabla oficial', () => {
    const conceptsOn = (date?: string) =>
      of([
        {
          id: 5,
          code: 'RTE',
          name: 'Compras',
          ratePercent: (date ?? '') >= '2027-01-01' ? 3 : 2.5,
          withholdingType: 'retefuente',
        },
      ]);
    const rate = (index: number) => page.withholdingsArray.at(index).get('rate')?.value;
    const pickConcept = () => {
      page.addWithholding();
      const index = page.withholdingsArray.length - 1;
      page.withholdingsArray.at(index).get('concept_id')?.setValue(5);
      page.onWithholdingConceptChange(index);
      return index;
    };

    beforeEach(() => {
      withholdingCatalog.load.and.callFake(conceptsOn);
      page.invoiceForm.get('issue_date')?.setValue('2026-12-23');
      (page as unknown as { loadWithholdingConcepts(): void }).loadWithholdingConcepts();
    });

    it('cambiar la fecha de la factura trae la tarifa de esa fecha a la fila ya puesta', () => {
      const index = pickConcept();
      expect(rate(index)).toBe(2.5);

      page.invoiceForm.get('issue_date')?.setValue('2027-01-01');

      expect(withholdingCatalog.load.calls.allArgs()).toEqual([['2026-12-23'], ['2027-01-01']]);
      expect(rate(index)).toBe(3);
    });

    it('si falla la recarga conserva los conceptos y avisa; al volver a cargar actualiza', () => {
      toast.warning.calls.reset();
      const index = pickConcept();
      withholdingCatalog.load.and.returnValue(of([]));

      page.invoiceForm.get('issue_date')?.setValue('2027-01-01');

      expect(page.withholdingConcepts().length).toBe(1);
      expect(rate(index)).toBe(2.5);
      expect(toast.warning).toHaveBeenCalledTimes(1);

      withholdingCatalog.load.and.callFake(conceptsOn);
      page.invoiceForm.get('issue_date')?.setValue('2027-01-02');
      expect(rate(index)).toBe(3);
      expect(toast.warning).toHaveBeenCalledTimes(1);
    });

    it('la tarifa escrita a mano y la de un perfil no se tocan al cambiar la fecha', () => {
      const typed = pickConcept();
      page.withholdingsArray.at(typed).get('rate')?.setValue(1);
      page.addWithholding();
      const from_profile = page.withholdingsArray.length - 1;
      page.withholdingsArray.at(from_profile).patchValue({ concept_id: 5, rate: 2.5 });

      page.invoiceForm.get('issue_date')?.setValue('2027-01-01');

      expect(rate(typed)).toBe(1);
      expect(rate(from_profile)).toBe(2.5);
    });

    it('no crea la factura mientras llegan las tarifas de la nueva fecha', () => {
      const index = pickConcept();
      const pending = new Subject<WithholdingConceptOption[]>();
      const blockers = spyOn(
        page as unknown as { collectBlockers: () => unknown[] },
        'collectBlockers',
      ).and.returnValue([{}]);
      spyOn(page as unknown as { presentBlockers: () => void }, 'presentBlockers');
      withholdingCatalog.load.and.returnValue(pending);
      page.invoiceForm.get('issue_date')?.setValue('2027-01-01');

      expect(page.withholdingRatesPending()).toBeTrue();
      page.onSubmit();
      expect(blockers).not.toHaveBeenCalled();

      conceptsOn('2027-01-01').subscribe((rows) => pending.next(rows));
      expect(rate(index)).toBe(3);
      expect(page.withholdingRatesPending()).toBeFalse();
      page.onSubmit();
      expect(blockers).toHaveBeenCalled();
    });

    it('sin retenciones, o si la carga falla, se puede crear', () => {
      withholdingCatalog.load.and.returnValue(new Subject<WithholdingConceptOption[]>());
      page.invoiceForm.get('issue_date')?.setValue('2027-01-01');
      expect(page.withholdingRatesPending()).toBeFalse();

      pickConcept();
      expect(page.withholdingRatesPending()).toBeTrue();
      withholdingCatalog.load.and.returnValue(of([]));
      page.invoiceForm.get('issue_date')?.setValue('2027-01-02');
      expect(page.withholdingRatesPending()).toBeFalse();
    });

    it('entrega la tarifa de la fecha para contrastar la que trajo un perfil', () => {
      page.addWithholding();
      expect(page.catalogRateForBound(0)).toBeNull();
      page.withholdingsArray.at(0).patchValue({ concept_id: 5, rate: 2.5 });
      page.invoiceForm.get('issue_date')?.setValue('2027-01-01');
      expect(page.catalogRateForBound(0)).toBe('3');
      expect(rate(0)).toBe(2.5);
    });

    it('el documento leído se cruza con los conceptos de su fecha', () => {
      const apply = spyOn(
        page as unknown as { applyScannedDraft: (...args: unknown[]) => void },
        'applyScannedDraft',
      );
      const scanned = {
        invoice: { issue_date: { value: '2027-01-02' } },
        withholdings: [{}],
      } as unknown as Parameters<typeof page.onDraftScanned>[0];

      page.onDraftScanned(scanned);

      expect(withholdingCatalog.load).toHaveBeenCalledWith('2027-01-02');
      expect(page.withholdingConcepts()[0].ratePercent).toBe(3);
      expect(apply).toHaveBeenCalledTimes(1);
    });
  });
});
