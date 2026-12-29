import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  OnInit,
  afterNextRender,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { Router, RouterLink } from '@angular/router';
import {
  AbstractControl,
  FormArray,
  FormBuilder,
  FormControl,
  FormGroup,
  ReactiveFormsModule,
  ValidatorFn,
  Validators,
} from '@angular/forms';
import { takeUntilDestroyed, toObservable, toSignal } from '@angular/core/rxjs-interop';
import { Observable, Subscription, firstValueFrom, of } from 'rxjs';
import { HttpClient, HttpErrorResponse, HttpParams } from '@angular/common/http';
import {
  catchError,
  debounceTime,
  distinctUntilChanged,
  filter,
  map,
  startWith,
  switchMap,
  take,
  tap,
} from 'rxjs/operators';

import { absorbInclusiveLine, dianLineExtension } from '@money-kernel/dian-money';
import { environment } from '../../../../../../../../environments/environment';
import {
  ApiBlocker,
  parseApiError,
  readApiBlockers,
} from '../../../../../../../core/utils/parse-api-error';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import {
  AlertBannerComponent,
  ButtonComponent,
  DianMunicipalitySelectComponent,
  IconComponent,
  InputComponent,
  ModalComponent,
  SelectorComponent,
} from '../../../../../../../shared/components';
import {
  DianMunicipalityLookupService,
  type DianMunicipalityOption,
} from '../../../../../../../shared/services/dian-municipality-lookup.service';
import type { SelectorOption } from '../../../../../../../shared/components/selector/selector.component';
import { CurrencyPipe as VendixCurrencyPipe } from '../../../../../../../shared/pipes/currency';
import { AccountCodeSelectComponent } from '../../../../../store/products/components/account-code-select.component';
import type { InvoiceResolution } from '../../../../../store/invoicing/interfaces/invoice.interface';
// Reutilizados TAL CUAL de la tienda (Tandas A/B): tarjeta RUES, escáner IA y
// su mapeo puro. Mismo criterio que `AccountCodeSelectComponent` arriba.
import {
  RuesIdentityCardComponent,
  ruesIdentityToPrefill,
} from '../../../../../store/customers/components/rues-identity-card/rues-identity-card.component';
import type { ExternalCustomerLookupResult } from '../../../../../store/customers/models/customer.model';
import { InvoiceDraftScanModalComponent } from '../../../../../store/invoicing/components/invoice-create/invoice-draft-scan-modal.component';
// Ayuda en popover (ícono help-circle) de la «Nueva factura» de la tienda,
// reutilizada tal cual para explicar el perfil sin un párrafo fijo.
import { InvoiceHelpPopoverComponent } from '../../../../../store/invoicing/components/invoice-create/invoice-help-popover.component';
import { INVOICE_DRAFT_SCAN_PLATFORM_PATH } from '../../../../../store/invoicing/services/invoice-draft-scanner.service';
import type { InvoiceDraftScanResult } from '../../../../../store/invoicing/interfaces/invoice-draft-scan.interface';
import {
  DRAFT_LOW_CONFIDENCE,
  countDraftFilledFields,
  draftDocumentDigits,
  facturiaFilledHeadline,
} from '../../../../../store/invoicing/utils/invoice-draft-mapping';
import { CONFIG_LIMITS } from '../../../../../../../core/utils/invoice-profile-config.contract';
import {
  FISCAL_RESPONSIBILITIES,
  FISCAL_RESPONSIBILITY_LABELS,
} from '../../../../../../../shared/constants/fiscal-responsibilities.constants';
import { getDianSchemeIdForDocumentType } from '../../../../../../../shared/constants/dian-document-types.constants';

// Secciones Compartidas
import { PlatformSectionWrapperComponent } from '../../components/platform-section-wrapper/platform-section-wrapper.component';
import {
  DivisaSectionPaths,
  DocumentoSectionErrors,
  DocumentoSectionPaths,
  InvoiceSectionDivisaComponent,
  InvoiceSectionDocumentoComponent,
  InvoiceSectionImpuestosComponent,
  InvoiceSectionLineasComponent,
  InvoiceSectionNotasComponent,
  InvoiceSectionRetencionesComponent,
  LineasRowErrors,
  LineasRowPaths,
  NotasSectionPaths,
  RetencionesRowErrors,
  RetencionesRowPaths,
  TaxBreakdownRow,
  DEFAULT_UNIT_CODE,
  InvoiceFieldMark,
  InvoiceFieldMarks,
  LineasRowMark,
  invoiceFieldMarkClass,
  PLATFORM_FOREIGN_CURRENCY_OPTIONS,
  PLATFORM_TAX_CATALOG,
  UNIT_CODE_OPTIONS,
} from '../../../../../../../shared/components/invoice-sections';

import {
  TenantPickerComponent,
  acquirerKindLabel,
} from '../../components/tenant-picker/tenant-picker.component';
import { PlatformInvoicingStore } from '../../platform-invoicing.store';
import {
  DOCUMENT_TYPE_OPTIONS,
  PERSON_TYPE_OPTIONS,
  TAX_REGIME_OPTIONS,
} from '../../platform-invoicing.constants';
import { FiscalBillingAdminService } from '../../../../subscriptions/services/fiscal-billing-admin.service';
import type {
  PlatformResolution,
} from '../../../../subscriptions/interfaces/fiscal-billing.interface';
import { PlatformAcquirer } from '../../state';
import { toLocalDateString } from '../../../../../../../shared/utils/date.util';
import {
  PlatformAcquirerMissingField,
  PlatformInvoiceDraftNotice,
  PlatformInvoiceDraftPlan,
  PLATFORM_DOCUMENT_TYPE_CODES,
  dropPlatformRowMarkField,
  isCapturedPlatformLine,
  isWeakDraftField,
  planPlatformInvoiceDraft,
  platformAcquirerEmailValidator,
  platformAcquirerMissing,
  platformMissingHint,
  platformTaxRegimeFromResponsibilities,
} from '../../utils/platform-invoice-draft-mapping';

/**
 * Validadores del correo del adquiriente (`external_email`): OBLIGATORIO y con
 * formato. La plataforma no factura a consumidor final (siempre exige número
 * de documento), así que no hay excepción por el genérico 222222222222. El
 * formato es la MISMA regla que usa `platformAcquirerMissing` (la que bloquea
 * «Emitir» y pinta «Requerido para emitir»): ver `isValidPlatformAcquirerEmail`.
 */
export const PLATFORM_EXTERNAL_EMAIL_VALIDATORS: ValidatorFn[] = [
  Validators.required,
  platformAcquirerEmailValidator,
];

/**
 * Primer ancestro que desplaza verticalmente (el <main> del layout privado),
 * o null si desplaza la ventana. Mismo criterio que la «Nueva factura» de la
 * tienda para el resumen lateral pegajoso.
 */
function findScrollContainer(node: HTMLElement): HTMLElement | null {
  let current = node.parentElement;
  while (current && current !== document.body) {
    const overflowY = getComputedStyle(current).overflowY;
    if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') {
      return current;
    }
    current = current.parentElement;
  }
  return null;
}

/**
 * Cálculo estándar DIAN del Dígito de Verificación (Módulo 11).
 */
export function calculateDianDv(nit: string): string {
  const cleanNit = (nit || '').replace(/\D/g, '');
  if (!cleanNit) return '';
  const primes = [3, 7, 13, 17, 19, 23, 29, 37, 41, 43, 47, 53, 59, 67, 71];
  let sum = 0;
  for (let i = 0; i < cleanNit.length; i++) {
    const digit = parseInt(cleanNit.charAt(cleanNit.length - 1 - i), 10);
    sum += digit * primes[i];
  }
  const mod = sum % 11;
  if (mod === 0 || mod === 1) return mod.toString();
  return (11 - mod).toString();
}

/**
 * Un impuesto tal como lo guarda `vendix-invoice-line-taxes` DENTRO de la fila.
 *
 * `rate` viene en PORCENTAJE (19), que es la unidad de `TaxOption`. El DTO
 * espera la fracción 0–1: la conversión ocurre en un ÚNICO sitio,
 * `buildPayload`, y nunca en los cómputos de pantalla.
 */
interface LineTaxSelection {
  tax_rate_id: number;
  rate: number;
  tax_type?: string;
  name?: string;
  is_inclusive?: boolean;
}

/** Concepto de retención tal como lo publica el backend de la plataforma. */
interface PlatformWithholdingConcept {
  id: number;
  code?: string;
  name: string;
  rate?: number;
}

/** Desglose financiero de UNA línea, con su base y sus impuestos resueltos. */
interface LineFinancials {
  gross: number;
  discount: number;
  net: number;
  base: number;
  taxes: {
    key: string;
    name: string;
    ratePercent: number;
    isInclusive: boolean;
    base: number;
    amount: number;
  }[];
  taxAmount: number;
  total: number;
}

/**
 * Semilla de una línea nueva: sólo lo que `buildLineGroup` necesita para
 * sembrar el `FormGroup`.
 *
 * NO lleva impuesto. Sustituye al borrador que alimentaba el modal «Nueva línea
 * de factura»: aquél cargaba `tax_rate_id` e `is_inclusive` porque ese modal era
 * el único sitio donde se podía marcar el impuesto como incluido. Ahora el
 * impuesto y su inclusión se declaran en la propia fila de la rejilla
 * (`vendix-invoice-line-taxes`), así que la semilla no tiene por qué conocerlos.
 */
interface LineSeed {
  description: string;
  quantity: number;
  unit_price: number;
  discount_amount: number;
  unit_code: string;
}

/** Redondeo a 2 decimales: el DTO exige `@IsNumber({ maxDecimalPlaces: 2 })`. */
function roundMoney(value: number): number {
  return Math.round((Number(value) || 0) * 100) / 100;
}

/**
 * Sólo deja viajar fechas `YYYY-MM-DD`: cualquier otra cosa falla
 * `@IsISO8601()` con 400, y sin ella el backend usa su default.
 */
function isoDateOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value) ? value : undefined;
}

/**
 * Respuesta de `POST superadmin/subscriptions/fiscal/sales-invoices/preview`:
 * totales calculados por el MISMO motor con que se firma (fuente de verdad).
 * Los importes viajan como cadenas DIAN ("1234.56").
 */
interface PlatformInvoiceTotalsPreview {
  lines: Array<{
    position: number;
    description: string;
    quantity: string;
    unit_price: string;
    discount_amount: string;
    base: string;
    tax_amount: string;
    total: string;
  }>;
  subtotal: string;
  discount_total: string;
  tax_total: string;
  tax_breakdown: Array<{ tax_type: string; rate: number; base: string; amount: string }>;
  withholdings_total: string;
  total: string;
  payable: string;
  net_after_withholdings: string;
}

/** Tope de líneas del `FormArray` `items` (el mismo de la tienda). */
const PLATFORM_INVOICE_MAX_LINES = 100;

/** Campos del adquiriente que viven plegados en «Más datos». */
const ACQUIRER_MORE_FIELDS: ReadonlySet<string> = new Set([
  'external_phone',
  'external_department_code',
  'external_fiscal_responsibilities',
]);

/**
 * Algo que impide emitir, con dónde está: la sección a desplegar y el id del
 * nodo al que se lleva el foco.
 */
export interface PlatformEmitMissingItem {
  key: string;
  label: string;
  reason: string;
  section: string;
  target: string;
  /** Control `external_*` cuando es un dato del adquiriente. */
  field?: string;
}

/** Respuesta del buscador de destinatarios (sobre anidado o arreglo directo). */
function unwrapAcquirerRows(res: unknown): PlatformAcquirer[] {
  const payload = (res as { data?: unknown } | null)?.data ?? res;
  if (Array.isArray(payload)) return payload as PlatformAcquirer[];
  const nested = (payload as { data?: unknown } | null)?.data;
  return Array.isArray(nested) ? (nested as PlatformAcquirer[]) : [];
}

@Component({
  selector: 'app-platform-invoice-create',
  standalone: true,
  imports: [
    // `FormsModule` salió con el modal «Nueva línea de factura»: era el único
    // sitio de la plantilla con `ngModel`. El resto del formulario es reactivo.
    CommonModule,
    ReactiveFormsModule,
    RouterLink,
    AlertBannerComponent,
    ButtonComponent,
    DianMunicipalitySelectComponent,
    IconComponent,
    InputComponent,
    ModalComponent,
    SelectorComponent,
    TenantPickerComponent,
    RuesIdentityCardComponent,
    InvoiceDraftScanModalComponent,
    InvoiceHelpPopoverComponent,
    VendixCurrencyPipe,
    AccountCodeSelectComponent,
    PlatformSectionWrapperComponent,
    InvoiceSectionDocumentoComponent,
    InvoiceSectionLineasComponent,
    InvoiceSectionImpuestosComponent,
    InvoiceSectionRetencionesComponent,
    InvoiceSectionDivisaComponent,
    InvoiceSectionNotasComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './platform-invoice-create.component.html',
})
export class PlatformInvoiceCreateComponent implements OnInit {
  private readonly fb = inject(FormBuilder);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);
  readonly store = inject(PlatformInvoicingStore);
  private readonly http = inject(HttpClient);
  private readonly fiscal = inject(FiscalBillingAdminService);
  private readonly dianLookup = inject(DianMunicipalityLookupService);

  /**
   * LA PLATAFORMA SÓLO EMITE FACTURA DE VENTA ESTÁNDAR.
   *
   * `operation_type` se queda fijo en `'10'` y no hay selector: AIU (`'09'`),
   * mandato (`'11'`) y consorcio (`'12'`) son contratos que esta consola no
   * factura. El control sigue existiendo porque el DTO lo exige, pero es un
   * valor constante, no una decisión del operador.
   */
  static readonly OPERATION_TYPE_STANDARD = '10';

  // ── Modo de Adquiriente ─────────────────────────────────────────
  readonly acquirerMode = signal<'system' | 'external'>('system');

  /**
   * Tenant elegido en el picker. Existe como signal aparte del control del
   * formulario porque el template lo lee para decidir si muestra el bloque de
   * datos fiscales, y `invoiceForm.value` no es reactivo bajo zoneless.
   */
  readonly selectedTenant = signal<PlatformAcquirer | null>(null);

  // ── Formulario Principal ────────────────────────────────────────
  readonly invoiceForm = this.fb.group({
    profile_id: [null as number | null],

    // Documento
    resolution_id: [null as number | null, Validators.required],
    invoice_type: ['sales_invoice', Validators.required],
    operation_type: [
      PlatformInvoiceCreateComponent.OPERATION_TYPE_STANDARD,
      Validators.required,
    ],
    payment_form: ['1', Validators.required],
    payment_means_code: ['10'],
    issue_date: [toLocalDateString()],
    due_date: [''],
    notes: [''],

    // Adquiriente del Sistema (picker)
    customer_tenant: [null as PlatformAcquirer | null],

    // Adquiriente Externo Manual
    external_legal_name: [''],
    external_tax_id: [''],
    external_tax_id_dv: [''],
    external_document_type: ['31'], // 31 = NIT, 13 = CC, 22 = CE
    external_person_type: ['1'], // 1 = Jurídica, 2 = Natural
    // 48 = Resp IVA, 49 = No resp. Vacío hasta que el operador o la ficha lo
    // digan: un '48' por omisión declaraba responsable de IVA a cualquiera.
    external_tax_regime_code: [''],
    // Obligatorio y con formato (ver PLATFORM_EXTERNAL_EMAIL_VALIDATORS). Quien
    // bloquea y nombra el faltante es `platformAcquirerMissing`; esto sólo deja
    // el control `invalid`, con la misma regla.
    external_email: ['', PLATFORM_EXTERNAL_EMAIL_VALIDATORS],
    external_phone: [''],
    external_address_line: [''],
    // Sin municipio por omisión: Bogotá «de fábrica» pasaba por dato real.
    external_city: [''],
    external_city_code: [''],
    external_department_code: [''],
    // Códigos del RUT (casilla 53). Viajan como `fiscal_responsibilities`.
    external_fiscal_responsibilities: [[] as string[]],

    // Contabilidad
    counterpart_account_code: [null as string | null],

    // Divisa (declarativa: el documento se emite SIEMPRE en COP)
    declare_foreign: [false],
    foreign_currency_code: ['USD'],
    exchange_rate: [null as number | null],
    exchange_rate_date: [toLocalDateString()],

    // Guardar como perfil
    save_as_profile_enabled: [false],
    save_as_profile_name: [''],

    // Líneas y retenciones
    items: this.fb.array([], Validators.required),
    withholdings: this.fb.array([]),
  });

  get itemsArray(): FormArray {
    return this.invoiceForm.get('items') as FormArray;
  }

  get withholdingsArray(): FormArray {
    return this.invoiceForm.get('withholdings') as FormArray;
  }

  // Señales derivadas del Formulario
  private readonly formValue = toSignal(
    this.invoiceForm.valueChanges.pipe(startWith(this.invoiceForm.value)),
    { initialValue: this.invoiceForm.value as Record<string, any> },
  );

  private readonly itemsValue = toSignal(
    this.itemsArray.valueChanges as Observable<any[]>,
    { initialValue: [] },
  );

  private readonly withholdingsValue = toSignal(
    this.withholdingsArray.valueChanges as Observable<any[]>,
    { initialValue: [] },
  );

  readonly itemControls = computed<FormGroup[]>(() => {
    this.itemsValue();
    return [...this.itemsArray.controls] as FormGroup[];
  });

  readonly withholdingControls = computed<FormGroup[]>(() => {
    this.withholdingsValue();
    return [...this.withholdingsArray.controls] as FormGroup[];
  });

  readonly rawValue = computed<Record<string, any>>(() => {
    this.formValue();
    return this.invoiceForm.getRawValue();
  });

  readonly isCredit = computed(() => this.rawValue()['payment_form'] === '2');
  readonly usesForeignCurrency = computed(
    () => this.rawValue()['declare_foreign'] === true,
  );

  // ── Catálogos ───────────────────────────────────────────────────
  readonly unitCodeOptions = UNIT_CODE_OPTIONS;
  readonly availableTaxes = PLATFORM_TAX_CATALOG;
  readonly currencyOptions = PLATFORM_FOREIGN_CURRENCY_OPTIONS;

  /**
   * Conceptos de retención de la organización de plataforma.
   *
   * Se leen del backend y no se inventan: `concept_id` viaja al DTO como
   * ENTERO (`@IsInt()`), así que una lista escrita a mano con códigos de texto
   * («RCO01») produce un 400 en la emisión, no un aviso en pantalla.
   */
  readonly withholdingConcepts = signal<PlatformWithholdingConcept[]>([]);
  /** Tarifa (%) que el catálogo puso en cada fila de retención. */
  private readonly proposedWithholdingRates = new WeakMap<
    AbstractControl,
    { conceptId: number; ratePercent: number }
  >();

  /** Se están pidiendo las tarifas de la fecha del documento. */
  private readonly withholdingRatesLoading = signal(false);
  /**
   * QUI-1208 — con retenciones puestas, no se crea la factura hasta tener las
   * tarifas de su fecha: saldría con la de la fecha anterior.
   */
  readonly withholdingRatesPending = computed(
    () => this.withholdingRatesLoading() && this.withholdingsValue().length > 0,
  );

  readonly withholdingConceptOptions = computed<SelectorOption[]>(() =>
    this.withholdingConcepts().map((c) => ({
      value: c.id,
      label: c.code ? `${c.code} — ${c.name}` : c.name,
    })),
  );

  readonly withholdingRoleOptions: SelectorOption[] = [
    { value: 'suffered', label: 'Sufrida (la retiene el cliente)' },
    { value: 'practiced', label: 'Practicada (la practicamos nosotros)' },
    { value: 'self', label: 'Autorretención' },
  ];

  // ── Cálculo Reactivo de Totales ──────────────────────────────────

  /**
   * Desglose de UNA línea.
   *
   * ## Base gravable e impuesto incluido
   *
   * La base sale del NETO de descuento, nunca del bruto. Cuando la línea
   * declara impuestos INCLUIDOS en el precio, el neto ya los contiene, así que
   * la base es `neto / (1 + Σ tarifas incluidas)` y cada impuesto se liquida
   * sobre esa base. Los impuestos AGREGADOS se liquidan sobre la misma base y
   * se suman encima. Una línea puede llevar ambos (IVA incluido + INC
   * agregado) y el reparto sigue siendo correcto.
   */
  private lineFinancials(item: any): LineFinancials {
    const qty = Number(item?.quantity) || 0;
    const price = Number(item?.unit_price) || 0;
    const discount = Number(item?.discount_amount) || 0;
    const taxes = (item?.taxes || []) as LineTaxSelection[];

    const gross = qty * price;
    // El mismo núcleo que firma el servidor: truncado a centavos y con el
    // centavo suelto en la cuota, para que la pantalla no enseñe otra cifra.
    const {
      gross: netAmount,
      base: baseAmount,
      quotas,
    } = absorbInclusiveLine({
      gross: dianLineExtension({
        quantity: qty,
        unit_price: price,
        discount_amount: discount,
      }),
      rates: taxes.map((t) => ({
        rate: Number(t?.rate) || 0,
        rate_basis: 'percent',
        tax_type: (t?.tax_type || 'IVA').toLowerCase(),
        is_inclusive: t?.is_inclusive === true,
      })),
    });
    const net = netAmount.toNumber();
    const base = baseAmount.toNumber();

    const resolved = taxes.map((t, index) => {
      const ratePercent = Number(t?.rate) || 0;
      const type = (t?.tax_type || 'IVA').toUpperCase();
      const isInclusive = Boolean(t?.is_inclusive);
      return {
        key: `${type}|${ratePercent}|${isInclusive ? 'inc' : 'add'}`,
        name: t?.name || `${type} ${ratePercent}%`,
        ratePercent,
        isInclusive,
        base,
        amount: quotas[index].quota.toNumber(),
      };
    });

    const taxAmount = roundMoney(resolved.reduce((acc, t) => acc + t.amount, 0));

    return {
      gross,
      discount,
      net,
      base,
      taxes: resolved,
      taxAmount,
      total: roundMoney(base + taxAmount),
    };
  }

  readonly totals = computed(() => {
    const items = this.itemsValue() || [];

    let grossSubtotal = 0;
    let totalDiscount = 0;
    let taxableBase = 0;
    let totalTax = 0;

    for (const item of items) {
      const line = this.lineFinancials(item);
      grossSubtotal += line.gross;
      totalDiscount += line.discount;
      taxableBase += line.base;
      // El impuesto de cabecera es la SUMA de los impuestos de línea, nunca
      // `base × tarifa` recalculado sobre el total: recalcular produce
      // diferencias de céntimos que la DIAN rechaza (FAS02).
      totalTax += line.taxAmount;
    }

    // El backend es la fuente de verdad: si su cálculo (mismo motor que firma)
    // difiere del local, se muestra el del backend.
    const server = this.backendPreview();
    if (server) {
      const serverBase = Number(server.subtotal);
      const serverTax = Number(server.tax_total);
      const serverTotal = Number(server.total);
      const serverWithheld = Number(server.withholdings_total);
      return {
        grossSubtotal,
        totalDiscount,
        taxableBase: serverBase,
        totalIva: serverTax,
        total: serverTotal,
        totalWithheld: serverWithheld,
        netPayable: serverTotal - serverWithheld,
      };
    }

    const total = taxableBase + totalTax;

    return {
      grossSubtotal,
      totalDiscount,
      taxableBase,
      totalIva: totalTax,
      total,
      totalWithheld: this.totalWithheld(),
      netPayable: total - this.totalWithheld(),
    };
  });

  /**
   * Desglose agregado por tarifa. Cada grupo suma las BASES y los IMPORTES de
   * las líneas que lo declaran; dos tarifas distintas del mismo tributo son
   * dos filas, y una misma tarifa incluida y agregada también, porque el
   * operador necesita ver por qué el total no cuadra con su intuición.
   */
  readonly taxBreakdown = computed<TaxBreakdownRow[]>(() => {
    const items = this.itemsValue() || [];
    const groups = new Map<string, TaxBreakdownRow>();

    for (const item of items) {
      for (const tax of this.lineFinancials(item).taxes) {
        const existing = groups.get(tax.key);
        if (existing) {
          groups.set(tax.key, {
            ...existing,
            base: existing.base + tax.base,
            amount: existing.amount + tax.amount,
          });
        } else {
          groups.set(tax.key, {
            key: tax.key,
            name: tax.name,
            rate: tax.ratePercent,
            isInclusive: tax.isInclusive,
            base: tax.base,
            amount: tax.amount,
          });
        }
      }
    }

    return [...groups.values()].sort((a, b) => b.rate - a.rate);
  });

  /** Importe retenido de cada fila. */
  readonly withholdingAmounts = computed<number[]>(() =>
    (this.withholdingsValue() || []).map((row: any) => {
      const base = Number(row?.base) || 0;
      const rate = Number(row?.rate) || 0;
      return base * (rate / 100);
    }),
  );

  readonly totalWithheld = computed(() =>
    this.withholdingAmounts().reduce((acc, amount) => acc + amount, 0),
  );

  /**
   * Mantiene la base de cada retención alineada con la base gravable.
   *
   * Un perfil aplica sus retenciones antes (o en el mismo tick) que sus líneas
   * modelo: la fila nacía con base 0 y la retención calculaba 0. Cuando la base
   * gravable cambia se reescribe la base de las filas que siguen en 0 o que
   * todavía llevan el último valor automático; una base editada a mano se
   * respeta.
   */
  private lastAutoWithholdingBase = 0;
  private readonly syncWithholdingBase = effect(() => {
    const base = roundMoney(this.totals().taxableBase);
    untracked(() => {
      const prev = this.lastAutoWithholdingBase;
      if (base === prev) return;
      for (const row of this.withholdingsArray.controls) {
        const ctrl = row.get('base');
        if (!ctrl) continue;
        const current = Number(ctrl.value) || 0;
        if (current === 0 || roundMoney(current) === prev) ctrl.setValue(base);
      }
      this.lastAutoWithholdingBase = base;
    });
  });

  // ── Paths para las secciones compartidas ────────────────────────
  readonly documentoSectionPaths: DocumentoSectionPaths = {
    invoice_type: 'invoice_type',
    payment_form: 'payment_form',
    payment_means_code: 'payment_means_code',
    issue_date: 'issue_date',
    due_date: 'due_date',
    notes: 'notes',
    header_notes: null,
  };

  readonly lineasRowPaths: LineasRowPaths = {
    description: 'description',
    quantity: 'quantity',
    unit_code: 'unit_code',
    unit_price: 'unit_price',
    discount_amount: 'discount_amount',
    taxes: 'taxes',
    // Inerte: la superficie es sólo estándar, ninguna línea entra a una base
    // AIU. El control existe porque el mapa de rutas lo exige.
    aiu_field: 'aiu_field',
  };

  readonly retencionesRowPaths: RetencionesRowPaths = {
    concept_id: 'concept_id',
    role: 'role',
    rate: 'rate',
    base: 'base',
  };

  readonly divisaSectionPaths: DivisaSectionPaths = {
    declare_foreign: 'declare_foreign',
    currency_code: 'foreign_currency_code',
    exchange_rate: 'exchange_rate',
    exchange_rate_date: 'exchange_rate_date',
  };

  readonly notasSectionPaths: NotasSectionPaths = {
    description: null,
    internal_note: null,
  };

  // ── Opciones de Selectores ──────────────────────────────────────

  /**
   * UN solo tipo de documento.
   *
   * «Documento soporte» estaba en la lista y era un botón cuyo único desenlace
   * era emitir una factura de venta igual: el `submit` siempre publica en
   * `POST /sales-invoices`, y el documento soporte exige un proveedor que este
   * formulario no captura. Ofrecerlo era ofrecer una mentira.
   */
  readonly invoiceTypeOptions: SelectorOption[] = [
    { value: 'sales_invoice', label: 'Factura de Venta' },
  ];
  readonly paymentFormOptions: SelectorOption[] = [
    { value: '1', label: 'Contado' },
    { value: '2', label: 'Crédito' },
  ];
  readonly paymentMeansOptions: SelectorOption[] = [
    { value: '10', label: 'Efectivo' },
    { value: '42', label: 'Transferencia Bancaria' },
    { value: '48', label: 'Tarjeta de Crédito' },
    { value: '49', label: 'Tarjeta de Débito' },
    { value: '1', label: 'Instrumento no definido' },
  ];

  readonly documentTypeOptions: SelectorOption[] = DOCUMENT_TYPE_OPTIONS;
  readonly personTypeOptions: SelectorOption[] = PERSON_TYPE_OPTIONS;
  readonly taxRegimeOptions: SelectorOption[] = TAX_REGIME_OPTIONS;

  /**
   * Departamentos DIVIPOLA. La dirección del adquiriente externo viaja al
   * snapshot fiscal, y el código de departamento es obligatorio allí: sin este
   * control el formulario capturaba ciudad pero mandaba el departamento por
   * defecto de Bogotá para cualquier municipio del país.
   */
  readonly departmentOptions: SelectorOption[] = [
    { value: '05', label: 'Antioquia' },
    { value: '08', label: 'Atlántico' },
    { value: '11', label: 'Bogotá, D.C.' },
    { value: '13', label: 'Bolívar' },
    { value: '15', label: 'Boyacá' },
    { value: '17', label: 'Caldas' },
    { value: '18', label: 'Caquetá' },
    { value: '19', label: 'Cauca' },
    { value: '20', label: 'Cesar' },
    { value: '23', label: 'Córdoba' },
    { value: '25', label: 'Cundinamarca' },
    { value: '27', label: 'Chocó' },
    { value: '41', label: 'Huila' },
    { value: '44', label: 'La Guajira' },
    { value: '47', label: 'Magdalena' },
    { value: '50', label: 'Meta' },
    { value: '52', label: 'Nariño' },
    { value: '54', label: 'Norte de Santander' },
    { value: '63', label: 'Quindío' },
    { value: '66', label: 'Risaralda' },
    { value: '68', label: 'Santander' },
    { value: '70', label: 'Sucre' },
    { value: '73', label: 'Tolima' },
    { value: '76', label: 'Valle del Cauca' },
    { value: '81', label: 'Arauca' },
    { value: '85', label: 'Casanare' },
    { value: '86', label: 'Putumayo' },
    { value: '88', label: 'San Andrés y Providencia' },
    { value: '91', label: 'Amazonas' },
    { value: '94', label: 'Guainía' },
    { value: '95', label: 'Guaviare' },
    { value: '97', label: 'Vaupés' },
    { value: '99', label: 'Vichada' },
  ];

  // ── Estado de UI ────────────────────────────────────────────────
  readonly sectionExpanded = signal<Record<string, boolean>>({
    // El perfil es un chip OPCIONAL sobre el resumen: plegado por omisión.
    perfil: false,
    documento: true,
    adquiriente: true,
    lineas: true,
    impuestos: true,
    retenciones: false,
    contabilidad: false,
    divisa: false,
    notas: false,
  });

  readonly submitting = signal(false);
  readonly errorMessage = signal('');

  /**
   * LOS BLOQUEADORES DE LA PUERTA DE EMISIÓN, UNO POR FILA.
   *
   * La prevalidación fiscal calcula exactamente qué le falta al documento y lo
   * devuelve en `details.blockers[]` con `problem` («qué está mal ante la
   * DIAN») y `fix` («dónde se corrige») ya redactados. La pantalla pintaba en
   * su lugar un único párrafo genérico, que es justo lo que no deja actuar al
   * operador. Se guardan aparte de `errorMessage` porque son una LISTA por
   * campo: aplastarlos en una frase pierde todas las filas menos la primera.
   */
  readonly issueBlockers = signal<ApiBlocker[]>([]);

  /** Lo mismo, para la previsualización: es otra respuesta y otro momento. */
  readonly previewBlockers = signal<ApiBlocker[]>([]);


  // ── Adquiriente: resumen, faltantes y búsqueda por NIT ──────────

  /** Catálogo del RUT (casilla 53), el mismo que usa la tienda. */
  readonly fiscalResponsibilities = FISCAL_RESPONSIBILITIES;
  readonly responsibilityLabels: Record<string, string> = FISCAL_RESPONSIBILITY_LABELS;
  readonly kindLabel = acquirerKindLabel;

  /**
   * El operador pidió ver los campos de un destinatario completo («Editar» del
   * resumen). Un destinatario con faltantes abre la edición solo.
   */
  readonly acquirerEditing = signal(false);
  /** «Más datos» (teléfono, departamento, responsabilidades) desplegado. */
  readonly acquirerMoreOpen = signal(false);

  /** Cliente nuevo, paso 1: documento a buscar. */
  readonly externalQuery = signal('');
  /** Documento (sólo dígitos) de la última búsqueda lanzada. */
  readonly externalSearchedDoc = signal('');
  readonly externalSearching = signal(false);
  /** Destinatario ya registrado en la plataforma con ese documento. */
  readonly externalMatch = signal<PlatformAcquirer | null>(null);
  /** Consulta a RUES / fuentes públicas del documento buscado. */
  readonly externalLookup = signal<ExternalCustomerLookupResult | null>(null);
  /** Cliente nuevo, paso 2: el formulario de datos fiscales a la vista. */
  readonly externalFormOpen = signal(false);

  /**
   * Lo que le falta al adquiriente PARA EMITIR, ahora mismo. Misma función pura
   * para el borde rojo, el «Requerido para emitir» de cada campo, la lista
   * junto al botón y el bloqueo de «Emitir».
   */
  readonly acquirerMissing = computed<PlatformAcquirerMissingField[]>(() => {
    if (this.acquirerMode() === 'system' && !this.selectedTenant()) return [];
    return platformAcquirerMissing(this.rawValue());
  });

  /** «correo para el envío, municipio (dane)» para la línea bajo el título. */
  readonly acquirerMissingLabels = computed<string>(() =>
    this.acquirerMissing()
      .map((missing) => missing.label.charAt(0).toLowerCase() + missing.label.slice(1))
      .join(', '),
  );

  private readonly acquirerMissingByField = computed<Map<string, PlatformAcquirerMissingField>>(
    () => new Map(this.acquirerMissing().map((missing) => [missing.field, missing])),
  );

  /** Borde rojo del contenedor de un campo que falta para emitir. */
  private static readonly MISSING_FIELD_CLASS =
    '[&_input]:!border-[var(--color-destructive)] [&_select]:!border-[var(--color-destructive)] [&_textarea]:!border-[var(--color-destructive)] [&_[role=button]]:!border-[var(--color-destructive)]';

  /** «Requerido para emitir» (o el motivo) junto al campo; vacío si no falta. */
  missingHint(field: string): string {
    return platformMissingHint(this.acquirerMissingByField().get(field));
  }

  /**
   * Borde del campo del adquiriente: el rojo de «falta para emitir» manda
   * sobre la marca del borrador IA; sin faltante, la marca «IA»/«Revisar».
   */
  acquirerFieldClass(field: string): string {
    if (this.acquirerMissingByField().has(field)) {
      return PlatformInvoiceCreateComponent.MISSING_FIELD_CLASS;
    }
    return invoiceFieldMarkClass(this.draftHeaderMarks()[field]);
  }

  /** Clases del segmento activo/inactivo del conmutador de adquiriente (las de la tienda). */
  acquirerModeClass(mode: 'system' | 'external'): string {
    return this.acquirerMode() === mode
      ? 'bg-primary text-[var(--color-text-on-primary)] shadow-sm'
      : 'text-text-secondary hover:bg-[var(--color-surface-secondary)] hover:text-text-primary';
  }

  /** ¿El documento del adquiriente es NIT? Sólo entonces hay DV y se pregunta la persona. */
  readonly isNitAcquirer = computed(() => this.rawValue()['external_document_type'] === '31');

  /**
   * Resumen compacto de solo lectura: destinatario elegido, completo y sin
   * «Editar» pulsado.
   */
  readonly showAcquirerSummary = computed<boolean>(
    () =>
      this.acquirerMode() === 'system' &&
      !!this.selectedTenant() &&
      !this.acquirerEditing() &&
      this.acquirerMissing().length === 0,
  );

  /** Lo que pinta el resumen compacto del adquiriente. */
  readonly acquirerCard = computed(() => {
    const raw = this.rawValue();
    const value = (key: string): string => String(raw[key] ?? '').trim();
    const docLabel =
      this.documentTypeOptions
        .find((o) => String(o.value) === value('external_document_type'))
        ?.label.replace(/\s*\(.*\)$/, '') ?? '';
    const dv = value('external_tax_id_dv');
    const taxId = value('external_tax_id');
    const document = taxId
      ? `${docLabel ? docLabel + ' ' : ''}${taxId}${this.isNitAcquirer() && dv ? '-' + dv : ''}`
      : 'Sin documento';
    const person = value('external_person_type') === '2' ? 'Persona natural' : 'Persona jurídica';
    const regime =
      this.taxRegimeOptions.find((o) => String(o.value) === value('external_tax_regime_code'))
        ?.label ?? 'Régimen sin declarar';
    const code = value('external_city_code');
    const city = value('external_city');
    const responsibilities = Array.isArray(raw['external_fiscal_responsibilities'])
      ? (raw['external_fiscal_responsibilities'] as string[])
      : [];
    const rows: Array<{ label: string; value: string }> = [
      { label: 'Régimen', value: `${regime} · ${person}` },
      { label: 'Correo', value: value('external_email') || '—' },
      { label: 'Teléfono', value: value('external_phone') || '—' },
      { label: 'Dirección', value: value('external_address_line') || '—' },
      { label: 'Municipio', value: city ? `${city}${code ? ' (' + code + ')' : ''}` : code || '—' },
      { label: 'Responsabilidades', value: responsibilities.join(', ') || '—' },
    ];
    return { name: value('external_legal_name'), document, rows };
  });

  hasResponsibility(code: string): boolean {
    const current = this.rawValue()['external_fiscal_responsibilities'];
    return Array.isArray(current) && current.includes(code);
  }

  toggleResponsibility(code: string): void {
    const control = this.invoiceForm.get('external_fiscal_responsibilities');
    if (!control) return;
    const current: string[] = Array.isArray(control.value) ? [...control.value] : [];
    const next = current.includes(code)
      ? current.filter((entry) => entry !== code)
      : [...current, code];
    control.setValue(next);
    control.markAsDirty();
  }

  // ── Lo que impide emitir ────────────────────────────────────────

  /**
   * TODO lo que falta para emitir, con su sección y su nodo. Se pinta como
   * lista junto a «Emitir» y es lo que el botón revisa antes del POST: lo que
   * se marca en rojo y lo que bloquea son la misma lista.
   */
  readonly emitMissing = computed<PlatformEmitMissingItem[]>(() => {
    const raw = this.rawValue();
    const out: PlatformEmitMissingItem[] = [];
    if (!raw['resolution_id']) {
      out.push({
        key: 'resolution_id',
        label: 'Resolución DIAN',
        reason: 'Elige la resolución con la que se numera la factura.',
        section: 'documento',
        target: 'platform-invoice-documento',
      });
    }
    if (this.acquirerMode() === 'system' && !this.selectedTenant()) {
      out.push({
        key: 'acquirer',
        label: 'Destinatario',
        reason: 'Elige una tienda, organización, usuario o cliente, o pasa a «Cliente nuevo».',
        section: 'adquiriente',
        target: 'platform-invoice-acquirer',
      });
    } else {
      for (const missing of this.acquirerMissing()) {
        out.push({
          key: missing.field,
          label: missing.label,
          reason: missing.reason,
          section: 'adquiriente',
          target: `pf-${missing.field}`,
          field: missing.field,
        });
      }
    }
    const items = (raw['items'] || []) as any[];
    if (items.length === 0) {
      out.push({
        key: 'items',
        label: 'Al menos una línea',
        reason: 'La factura necesita al menos una línea.',
        section: 'lineas',
        target: 'platform-invoice-lineas',
      });
    }
    items.forEach((item, i) => {
      if (!String(item?.description ?? '').trim()) {
        out.push({
          key: `items.${i}.description`,
          label: `Línea ${i + 1}: descripción`,
          reason: 'La descripción es obligatoria.',
          section: 'lineas',
          target: 'platform-invoice-lineas',
        });
      }
      if (!(Number(item?.quantity) > 0)) {
        out.push({
          key: `items.${i}.quantity`,
          label: `Línea ${i + 1}: cantidad`,
          reason: 'La cantidad debe ser mayor que cero.',
          section: 'lineas',
          target: 'platform-invoice-lineas',
        });
      }
    });
    for (const issue of this.blockingIssues()) {
      const isLine = issue.startsWith('Línea');
      out.push({
        key: issue,
        label: issue,
        reason: issue,
        section: isLine ? 'lineas' : 'documento',
        target: isLine ? 'platform-invoice-lineas' : 'platform-invoice-documento',
      });
    }
    return out;
  });

  /**
   * Lleva al operador al faltante: despliega su sección (y la edición del
   * adquiriente o «Más datos» si hace falta), desplaza y enfoca el control.
   */
  focusMissing(item: PlatformEmitMissingItem): void {
    this.toggleSection(item.section, true);
    if (item.section === 'adquiriente' && item.field) {
      if (this.acquirerMode() === 'external') this.externalFormOpen.set(true);
      else this.acquirerEditing.set(true);
      if (ACQUIRER_MORE_FIELDS.has(item.field)) this.acquirerMoreOpen.set(true);
    }
    if (typeof document === 'undefined') return;
    setTimeout(() => {
      const node = document.getElementById(item.target);
      if (!node) return;
      node.scrollIntoView({ behavior: 'smooth', block: 'center' });
      const focusable = node.matches('input, select, textarea, button')
        ? node
        : node.querySelector<HTMLElement>(
            'input:not([disabled]):not([readonly]), select, textarea, [role=button], button',
          );
      focusable?.focus({ preventScroll: true });
    }, 80);
  }

  // ── Perfil (chip opcional del panel lateral) ─────────────────────

  /** `true` si el perfil lo aplicó la pantalla sola (predeterminado / único). */
  readonly profileAutoSelected = signal(false);

  readonly selectedProfile = computed(() => {
    const id = Number(this.rawValue()['profile_id']);
    return this.profilesForOperationType().find((p) => p.id === id) ?? null;
  });

  readonly profileSummary = computed(() => {
    if (this.store.loadingProfiles() && this.profilesForOperationType().length === 0) {
      return 'Cargando…';
    }
    if (this.profilesForOperationType().length === 0) return 'Sin perfiles';
    return this.selectedProfile()?.name ?? 'Ninguno';
  });

  /**
   * Si el operador no toca el chip, se aplica el perfil PREDETERMINADO (o el
   * único activo), igual que en la tienda. Una sola vez, y sin pisar lo que
   * el operador ya haya escrito (ver `applyProfileConfig`).
   */
  private profileAutoApplyDone = false;
  private readonly autoApplyDefaultProfile = effect(() => {
    const profiles = this.profilesForOperationType();
    if (this.profileAutoApplyDone || profiles.length === 0) return;
    untracked(() => {
      this.profileAutoApplyDone = true;
      if (this.invoiceForm.get('profile_id')?.value) return;
      const pick =
        profiles.find((p) => p.is_default) ?? (profiles.length === 1 ? profiles[0] : null);
      if (pick) this.applyProfile(pick.id, { auto: true });
    });
  });

  // ── Borrador IA («Cargar documentos») ────────────────────────────

  readonly draftScanEndpoint = INVOICE_DRAFT_SCAN_PLATFORM_PATH;
  readonly draftScanOpen = signal(false);
  /** Aviso tras aplicar un borrador; `null` = cerrado o sin borrador. */
  readonly draftNotice = signal<PlatformInvoiceDraftNotice | null>(null);
  /** Titular del aviso: «FacturIA completó N campos · revisa los marcados». */
  readonly draftNoticeHeadline = computed(() => {
    const notice = this.draftNotice();
    return notice ? facturiaFilledHeadline(notice.filled) : '';
  });
  /** `true` mientras se resuelve el adquiriente del borrador. */
  readonly draftAcquirerResolving = signal(false);
  /** Marcas «IA»/«Revisar» de cabecera y adquiriente, por nombre de control. */
  readonly draftHeaderMarks = signal<InvoiceFieldMarks>({});
  /** Marcas de fila por `row_uid`: borrar una línea no corre la marca a la vecina. */
  private readonly draftRowMarks = signal<ReadonlyMap<string, LineasRowMark>>(new Map());
  readonly lineasRowMarks = computed<readonly (LineasRowMark | null)[]>(() => {
    const marks = this.draftRowMarks();
    if (marks.size === 0) return [];
    return this.itemControls().map((row) => marks.get(String(row.get('row_uid')?.value)) ?? null);
  });
  /** Suscripciones que sueltan una marca cuando el operador edita el campo. */
  private draftMarkSubs = new Subscription();
  /** Turno del último borrador: una respuesta asíncrona vieja se descarta. */
  private draftApplyToken = 0;

  ngOnInit() {
    this.store.loadResolutions();
    this.store.loadProfiles();
    this.loadWithholdingConcepts();

    this.destroyRef.onDestroy(() => this.draftMarkSubs.unsubscribe());

    // El DV NUNCA se digita: se deriva del número con el módulo 11 de la DIAN
    // mientras se teclea, y sólo existe cuando el documento es NIT.
    this.invoiceForm
      .get('external_tax_id')
      ?.valueChanges.pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => this.syncDv());

    // Cambiar el tipo de documento recalcula (o vacía) el DV, y un documento
    // que no es NIT es SIEMPRE persona natural.
    this.invoiceForm
      .get('external_document_type')
      ?.valueChanges.pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((type) => {
        this.syncDv();
        if (type && type !== '31' && this.invoiceForm.get('external_person_type')?.value !== '2') {
          this.invoiceForm.get('external_person_type')?.setValue('2');
        }
      });

    // La fecha de vencimiento sólo es obligatoria a crédito. Se sincroniza el
    // validador en vez de dejar que el backend conteste 400 con la forma de
    // pago que el propio formulario eligió.
    this.invoiceForm
      .get('payment_form')
      ?.valueChanges.pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((form) => {
        const dueDate = this.invoiceForm.get('due_date');
        if (!dueDate) return;
        if (form === '2') {
          dueDate.addValidators(Validators.required);
        } else {
          dueDate.removeValidators(Validators.required);
        }
        dueDate.updateValueAndValidity({ emitEvent: false });
      });
  }

  private loadWithholdingConcepts(): void {
    const issueDate = this.invoiceForm.get('issue_date') as AbstractControl;
    issueDate.valueChanges
      .pipe(
        startWith(issueDate.value),
        map((value) => String(value ?? '')),
        filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date)),
        distinctUntilChanged(),
        tap(() => this.withholdingRatesLoading.set(true)),
        switchMap((date) => this.fetchWithholdingConcepts(date)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((concepts) => this.applyWithholdingConcepts(concepts));
  }

  /** Conceptos con la tarifa que rige en `onDate` ('YYYY-MM-DD'). */
  private fetchWithholdingConcepts(onDate: string): Observable<PlatformWithholdingConcept[]> {
    return this.http
      .get<any>(
        `${environment.apiUrl}/superadmin/subscriptions/fiscal/withholding-concepts`,
        { params: { on_date: onDate } },
      )
      .pipe(
        map((res) => {
          const payload = res?.data ?? res;
          const rows = Array.isArray(payload) ? payload : (payload?.data ?? []);
          return rows as PlatformWithholdingConcept[];
        }),
        // La sección de retenciones es OPCIONAL: si el catálogo no está
        // disponible el formulario debe seguir emitiendo sin ella, no romperse.
        catchError(() => of([] as PlatformWithholdingConcept[])),
      );
  }

  /**
   * QUI-1208 — la tarifa oficial depende de la fecha de la factura: al
   * cambiarla, las filas que siguen con la tarifa que propuso el catálogo toman
   * la nueva. La que la persona escribió, o la que trajo un perfil, no se toca.
   * Mismo comportamiento que la factura manual de la tienda.
   */
  private applyWithholdingConcepts(concepts: PlatformWithholdingConcept[]): void {
    this.withholdingRatesLoading.set(false);
    // La fecha solo cambia las tarifas, no qué conceptos hay: si ya había, una
    // lista vacía es una recarga fallida.
    if (concepts.length === 0 && this.withholdingConcepts().length > 0) {
      this.toast.warning(
        'No se pudieron actualizar las retenciones para la nueva fecha. Revisa la tarifa antes de emitir.',
      );
      return;
    }
    this.withholdingConcepts.set(concepts);
    for (const row of this.withholdingsArray.controls) {
      const proposed = this.proposedWithholdingRates.get(row);
      const concept = concepts.find((c) => c.id === Number(row.get('concept_id')?.value));
      if (!proposed || !concept || proposed.conceptId !== concept.id) continue;
      if (Number(row.get('rate')?.value) !== proposed.ratePercent) continue;
      this.proposeWithholdingRate(row, concept);
    }
  }

  private proposeWithholdingRate(
    row: AbstractControl,
    concept: PlatformWithholdingConcept,
  ): void {
    if (concept.rate == null) return;
    const ratePercent = Number((concept.rate * 100).toFixed(4));
    this.proposedWithholdingRates.set(row, { conceptId: concept.id, ratePercent });
    row.get('rate')?.setValue(ratePercent);
  }

  get resolutionControl(): FormControl<number | null> {
    return this.invoiceForm.get('resolution_id') as FormControl<number | null>;
  }

  get counterpartControl(): FormControl<string | null> {
    return this.invoiceForm.get(
      'counterpart_account_code',
    ) as FormControl<string | null>;
  }

  accountControl(row: FormGroup): FormControl<string | null> {
    return row.get('account_code') as FormControl<string | null>;
  }

  /**
   * Errores por fila, ya resueltos.
   *
   * Es un `computed` y no un getter: un getter devuelve un ARREGLO NUEVO en
   * cada detección de cambios, y como es la entrada de un componente `OnPush`
   * la referencia distinta lo repinta en cada ciclo.
   */
  readonly lineasRowErrors = computed<LineasRowErrors[]>(() =>
    this.itemControls().map((row) => {
      const errors: LineasRowErrors = {};
      const description = row.get('description');
      const quantity = row.get('quantity');
      const unitPrice = row.get('unit_price');
      if (description?.invalid && description.touched) {
        errors.description = 'La descripción es obligatoria.';
      }
      if (quantity?.invalid && quantity.touched) {
        errors.quantity = 'La cantidad debe ser mayor que cero.';
      }
      if (unitPrice?.invalid && unitPrice.touched) {
        errors.unit_price = 'El precio no puede ser negativo.';
      }
      // Sin `touched`: el descuento mayor al bruto es un error de negocio que
      // debe verse al instante y que además bloquea el envío.
      if (this.discountExceedsGross(row.getRawValue())) {
        errors.discount_amount =
          'El descuento no puede ser mayor que el valor bruto de la línea (cantidad × precio).';
      }
      return errors;
    }),
  );

  private discountExceedsGross(item: any): boolean {
    const gross = (Number(item?.quantity) || 0) * (Number(item?.unit_price) || 0);
    const discount = Number(item?.discount_amount) || 0;
    return discount > 0 && roundMoney(discount) > roundMoney(gross);
  }

  /**
   * Errores de fechas/forma de pago de la sección Documento. Las fechas son
   * cadenas `YYYY-MM-DD`: se comparan como texto, sin pasar por `Date`, para no
   * correr el día por la zona horaria.
   */
  readonly documentoErrors = computed<DocumentoSectionErrors>(() => {
    const val = this.rawValue();
    const errors: DocumentoSectionErrors = {};
    if (val['payment_form'] === '2') {
      const due = isoDateOrUndefined(val['due_date'])?.slice(0, 10);
      const issue = isoDateOrUndefined(val['issue_date'])?.slice(0, 10);
      if (!due) {
        errors.due_date = 'La fecha de vencimiento es obligatoria a crédito.';
      } else if (issue && due < issue) {
        errors.due_date =
          'El vencimiento no puede ser anterior a la fecha de emisión.';
      }
    }
    return errors;
  });

  /** Motivos que impiden emitir, independientes de si el campo fue tocado. */
  readonly blockingIssues = computed<string[]>(() => {
    const issues: string[] = [];
    const val = this.rawValue();
    const items = (val['items'] || []) as any[];
    items.forEach((item, i) => {
      if (this.discountExceedsGross(item)) {
        issues.push(`Línea ${i + 1}: el descuento supera el valor bruto de la línea.`);
      }
    });
    if (val['payment_form'] === '2') {
      const due = isoDateOrUndefined(val['due_date'])?.slice(0, 10);
      const issue = isoDateOrUndefined(val['issue_date'])?.slice(0, 10);
      if (!due) {
        issues.push('A crédito debes indicar la fecha de vencimiento.');
      } else if (issue && due < issue) {
        issues.push('El vencimiento no puede ser anterior a la fecha de emisión.');
      }
    }
    return issues;
  });

  /** Resumen por fila que pinta la sección compartida bajo cada renglón. */
  readonly lineasRowSummaries = computed<string[]>(() =>
    (this.itemsValue() || []).map((item: any) => {
      const line = this.lineFinancials(item);
      if (line.taxes.length === 0) {
        return `Sin impuestos · Total ${this.formatCurrencyValue(line.total)}`;
      }
      const detail = line.taxes
        .map(
          (t) =>
            `${t.name}${t.isInclusive ? ' (incl.)' : ''} ${this.formatCurrencyValue(t.amount)}`,
        )
        .join(' · ');
      return `Base ${this.formatCurrencyValue(line.base)} · ${detail} · Total ${this.formatCurrencyValue(line.total)}`;
    }),
  );

  readonly retencionesRowErrors = computed<RetencionesRowErrors[]>(() =>
    this.withholdingControls().map((row) => {
      const errors: RetencionesRowErrors = {};
      const concept = row.get('concept_id');
      const rate = row.get('rate');
      if (concept?.invalid && concept.touched) {
        errors.concept_id = 'Selecciona un concepto de retención.';
      }
      if (rate?.invalid && rate.touched) {
        errors.rate = 'La tarifa debe estar entre 0 y 100.';
      }
      return errors;
    }),
  );

  /** Tarifa (%) del concepto en la fecha de la factura, para contrastarla. */
  readonly catalogRateForBound = (index: number): string | null => {
    if (this.withholdingRatesLoading()) return null;
    const row = this.withholdingControls()[index];
    if (!row) return null;
    const conceptId = Number(row.get('concept_id')?.value);
    const concept = this.withholdingConcepts().find((c) => c.id === conceptId);
    if (!concept || concept.rate == null) return null;
    return String(Number((concept.rate * 100).toFixed(4)));
  };

  /**
   * Inertes: la superficie es sólo estándar y ninguna línea entra a una base
   * AIU. Siguen existiendo porque `vendix-invoice-section-lineas` los declara
   * `input.required` para el riel de tienda, que sí factura contratos AIU.
   */
  readonly carriesAiu = (_row: unknown, _index: number): boolean => false;
  readonly toggleAiu = (
    _row: unknown,
    _index: number,
    _on: boolean,
  ): void => undefined;

  readonly formatCurrencyBound = (value: number): string =>
    this.formatCurrencyValue(value);

  private formatCurrencyValue(value: number): string {
    return new Intl.NumberFormat('es-CO', {
      style: 'currency',
      currency: 'COP',
      maximumFractionDigits: 2,
    }).format(Number.isFinite(value) ? value : 0);
  }

  toggleSection(section: string, expanded: boolean): void {
    this.sectionExpanded.update((s) => ({ ...s, [section]: expanded }));
  }

  /**
   * Las FILAS CRUDAS que este riel puede consumir: factura de venta y activas.
   *
   * Sale del mismo signal que ya publica el store (`resolutions()`), así que no
   * añade ninguna petición: el store carga la lista una vez en `ngOnInit` y las
   * dos vistas —el desplegable y el banner— cuelgan de ella. Un rango de
   * documento soporte o uno desactivado deja emitir contra una resolución que
   * la DIAN rechaza, y el error aparece recién en la transmisión.
   */
  private readonly activeSalesResolutions = computed<PlatformResolution[]>(() =>
    this.store
      .resolutions()
      .filter((r) => r.document_type === 'sales_invoice' && r.is_active),
  );

  /**
   * El desplegable se deriva de la MISMA colección que el banner. Antes cada
   * uno habría filtrado por su cuenta, y dos filtros separados divergen: el
   * banner acabaría describiendo una fila que el desplegable no ofrece.
   */
  readonly resolutionOptions = computed<SelectorOption[]>(() =>
    this.activeSalesResolutions().map((r) => ({
      value: r.id,
      label: r.prefix
        ? `${r.prefix} (Resolución ${r.resolution_number})`
        : `Resolución ${r.resolution_number}`,
    })),
  );

  /**
   * LA FILA QUE EL BANNER TIENE QUE DESCRIBIR.
   *
   * El riel plataforma nunca pasaba `[activeResolution]`, así que el input
   * quedaba en `null` y el banner pintaba SIEMPRE en rojo «No hay resolución
   * activa para Factura de venta» aunque hubiera una vigente y seleccionada
   * (caso real en producción: VNDS, resolución 18764114165962, rango 1-5000,
   * vigente 18/8/2026-18/8/2028). El rojo es una compuerta: si miente cuando
   * todo está bien, deja de significar nada cuando de verdad falta la fila.
   *
   * El rojo `missing` queda reservado a las tres situaciones en que emitir va a
   * fallar de verdad:
   *   - no hay ninguna resolución activa de factura de venta;
   *   - el operador vació el selector a mano;
   *   - la resolución elegida ya no está en la lista (la borraron o la
   *     desactivaron después de elegirla).
   */
  readonly activeResolution = computed<InvoiceResolution | null>(() => {
    const rows = this.activeSalesResolutions();
    if (rows.length === 0) return null;

    const selected = this.rawValue()['resolution_id'];

    // Opción vacía del selector: el operador dijo explícitamente «ninguna».
    if (selected === '' || selected === 0) return null;

    if (selected == null) {
      // Todavía no ha elegido. El generador de consecutivos del backend busca
      // la resolución activa POR TIPO DE DOCUMENTO, así que la primera de la
      // lista es la que numeraría el documento hoy: es la que hay que enseñar.
      // El formulario sigue exigiendo la elección (`Validators.required`), de
      // modo que esto informa, no decide.
      return this.toBannerResolution(rows[0]);
    }

    const id = Number(selected);
    const row = rows.find((r) => r.id === id);
    return row ? this.toBannerResolution(row) : null;
  });

  /**
   * `PlatformResolution` → `InvoiceResolution`, el tipo que espera el banner.
   *
   * Los dos rieles describen la misma fila de base pero con contratos
   * distintos: el de plataforma declara anulables `resolution_number`,
   * `resolution_date`, `valid_from`, `valid_to` y las marcas de tiempo, y no
   * tiene `store_id` —una resolución de plataforma cuelga de la entidad
   * contable de la organización, no de una tienda—. Se mapea aquí, en el borde,
   * en vez de ensanchar `InvoiceResolution`, que consumen media docena de
   * pantallas del riel de tienda.
   *
   * Las cadenas vacías son deliberadas y no pierden información: el banner ya
   * trata un `valid_to` vacío como «sin vigencia declarada» y su comprobación
   * de vencimiento devuelve `false` ante una fecha no parseable, así que una
   * fila sin vigencia no se pinta como vencida.
   */
  private toBannerResolution(row: PlatformResolution): InvoiceResolution {
    return {
      id: row.id,
      organization_id: row.organization_id,
      // Sin tienda detrás; el banner no lo lee.
      store_id: 0,
      resolution_number: row.resolution_number ?? '',
      resolution_date: row.resolution_date ?? '',
      prefix: row.prefix ?? '',
      range_from: row.range_from,
      range_to: row.range_to,
      current_number: row.current_number,
      valid_from: row.valid_from ?? '',
      valid_to: row.valid_to ?? '',
      is_active: row.is_active,
      document_type: row.document_type,
      technical_key_set: row.technical_key_set,
      technical_key_length: row.technical_key_length,
      created_at: row.created_at ?? '',
      updated_at: row.updated_at ?? '',
    };
  }

  /**
   * DV derivado del número (módulo 11) cuando el documento es NIT; vacío si
   * no lo es. Se escribe sin eventos para no volver a disparar el cálculo.
   */
  private syncDv(): void {
    const type = this.invoiceForm.get('external_document_type')?.value;
    const taxId = String(this.invoiceForm.get('external_tax_id')?.value ?? '');
    const dv = type === '31' && taxId.trim() ? calculateDianDv(taxId) : '';
    if ((this.invoiceForm.get('external_tax_id_dv')?.value ?? '') !== dv) {
      // Con eventos: `rawValue` deriva de `valueChanges`.
      this.invoiceForm.get('external_tax_id_dv')?.setValue(dv);
    }
  }

  // ── Conmutador de Modo de Adquiriente ────────────────────────────
  setAcquirerMode(mode: 'system' | 'external'): void {
    this.acquirerMode.set(mode);
    this.invoiceForm.patchValue({ customer_tenant: null });
    this.selectedTenant.set(null);
    this.acquirerEditing.set(false);
    this.acquirerMoreOpen.set(false);
    this.resetExternalSearch();
    // Cambiar de pestaña limpia los campos fiscales en los dos sentidos: los
    // datos del tenant anterior no pueden quedar colgados como si fueran los
    // que tecleó el operador para un cliente externo, ni al revés.
    this.resetAcquirerFiscalFields();
  }

  private resetExternalSearch(): void {
    this.externalQuery.set('');
    this.externalSearchedDoc.set('');
    this.externalSearching.set(false);
    this.externalMatch.set(null);
    this.externalLookup.set(null);
    this.externalFormOpen.set(false);
  }

  // ── Adquiriente del Sistema ──────────────────────────────────────
  onTenantPicked(tenant: PlatformAcquirer | null): void {
    this.invoiceForm.patchValue({ customer_tenant: tenant });
    this.selectedTenant.set(tenant);

    if (!tenant) {
      this.resetAcquirerFiscalFields();
      return;
    }

    // Los datos fiscales del tenant se vuelcan sobre los MISMOS controles que
    // usa el cliente externo. Antes el picker sólo guardaba el objeto y no
    // mostraba nada: si a la tienda le faltaba el NIT o el DV, la emisión
    // moria en el backend con «Captura los campos faltantes en el formulario
    // antes de emitir» y en el formulario no habia ningun campo que capturar.
    // Ahora se ven, se pueden completar y se mandan como override.
    const documentType = this.normalizeDocumentType(tenant.document_type);
    const personType =
      tenant.person_type === '2' || documentType !== '31' ? '2' : '1';
    const cityCode = tenant.address?.city_code || '';
    const responsibilities = Array.isArray(tenant.fiscal_responsibilities)
      ? [...tenant.fiscal_responsibilities]
      : [];
    this.invoiceForm.patchValue({
      external_legal_name: tenant.legal_name || tenant.name || '',
      external_tax_id: tenant.tax_id ?? '',
      external_tax_id_dv: tenant.tax_id_dv ?? '',
      external_document_type: documentType,
      external_person_type: personType,
      // Sin régimen en la ficha se deduce del RUT (O-48 / R-99-PN); si
      // tampoco, queda vacío y se marca como faltante en vez de inventarlo.
      external_tax_regime_code:
        tenant.tax_regime_code ||
        platformTaxRegimeFromResponsibilities(responsibilities) ||
        '',
      external_email: tenant.email ?? '',
      external_phone: tenant.phone ?? '',
      external_address_line: tenant.address?.line ?? '',
      external_city: tenant.address?.city ?? '',
      external_city_code: cityCode,
      external_department_code:
        tenant.address?.department_code || (cityCode ? cityCode.slice(0, 2) : ''),
      external_fiscal_responsibilities: responsibilities,
    });
    this.syncDv();

    // Resumen compacto si está completo; si falta algo para emitir, la
    // edición se abre sola con los faltantes en rojo.
    this.acquirerMoreOpen.set(false);
    this.acquirerEditing.set(
      platformAcquirerMissing(this.invoiceForm.getRawValue() as Record<string, unknown>)
        .length > 0,
    );

    if (!cityCode && tenant.address?.city && tenant.address?.department_code) {
      this.dianLookup
        .resolveByName(tenant.address.city, tenant.address.department_code)
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe((match) => {
          if (match?.code) {
            this.invoiceForm.patchValue({
              external_city_code: match.code,
              external_city: match.name,
              external_department_code: match.department_code,
            });
          }
        });
    }
  }

  onCustomerMunicipality(municipality: DianMunicipalityOption | null): void {
    if (municipality) {
      this.invoiceForm.patchValue({
        external_city: municipality.name,
        external_city_code: municipality.code,
        external_department_code: municipality.department_code,
      });
    } else {
      this.invoiceForm.patchValue({
        external_city: '',
        external_city_code: '',
      });
    }
  }

  // ── Cliente nuevo: búsqueda por NIT → plataforma → RUES ─────────

  onExternalQuery(event: Event): void {
    this.externalQuery.set((event.target as HTMLInputElement | null)?.value ?? '');
  }

  /**
   * Paso 1 del cliente nuevo. Primero los destinatarios YA registrados en la
   * plataforma (tiendas, organizaciones, usuarios y clientes de facturas
   * anteriores) con coincidencia EXACTA de documento; si no hay, RUES y
   * fuentes públicas. Sin nada, el formulario se abre con el documento.
   */
  searchExternalDocument(): void {
    const digits = draftDocumentDigits(this.externalQuery());
    if (digits.length < 5) {
      this.toast.warning('Escribe el NIT o documento del cliente (mínimo 5 dígitos).');
      return;
    }
    this.externalSearchedDoc.set(digits);
    this.externalSearching.set(true);
    this.externalMatch.set(null);
    this.externalLookup.set(null);

    this.findPlatformAcquirerByDocument(digits)
      .pipe(
        switchMap((match) =>
          match
            ? of({ match, lookup: null as ExternalCustomerLookupResult | null })
            : this.lookupExternalIdentity(digits).pipe(map((lookup) => ({ match: null, lookup }))),
        ),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(({ match, lookup }) => {
        // Respuesta rancia: el operador lanzó otra búsqueda.
        if (this.externalSearchedDoc() !== digits) return;
        this.externalSearching.set(false);
        this.externalMatch.set(match);
        this.externalLookup.set(lookup);
        if (!match && !(lookup?.found && lookup.identity)) {
          this.openExternalForm(digits);
        }
      });
  }

  /**
   * Destinatario de la plataforma con ESE documento (sólo dígitos, sin DV).
   * `null` si no hay o si el buscador falla: la búsqueda sigue hacia RUES.
   */
  private findPlatformAcquirerByDocument(
    digits: string,
    kind?: string,
  ): Observable<PlatformAcquirer | null> {
    let params = new HttpParams().set('q', digits);
    if (kind) params = params.set('kind', kind);
    return this.http
      .get<unknown>(`${environment.apiUrl}/superadmin/subscriptions/fiscal/customers/search`, {
        params,
      })
      .pipe(
        map(
          (res) =>
            unwrapAcquirerRows(res).find(
              (row) => draftDocumentDigits(row.tax_id) === digits,
            ) ?? null,
        ),
        catchError(() => of(null)),
      );
  }

  /**
   * RUES / fuentes públicas por documento. Misma forma que
   * `CustomersService.lookupExternalByDocument` de la tienda y, como aquel,
   * nunca lanza: un fallo es `{ found: false, unavailable: true }`.
   */
  private lookupExternalIdentity(digits: string): Observable<ExternalCustomerLookupResult> {
    const params = new HttpParams().set('document_number', digits);
    return this.http
      .get<any>(
        `${environment.apiUrl}/superadmin/subscriptions/fiscal/customers/lookup/external`,
        { params },
      )
      .pipe(
        map((response): ExternalCustomerLookupResult => {
          const data = response?.data ?? response;
          if (!data || typeof data.found !== 'boolean') {
            return { found: false, unavailable: true };
          }
          return data as ExternalCustomerLookupResult;
        }),
        catchError(() => of<ExternalCustomerLookupResult>({ found: false, unavailable: true })),
      );
  }

  /** «Usar este»: el documento ya es de un destinatario de la plataforma. */
  useExternalMatch(): void {
    const match = this.externalMatch();
    if (!match) return;
    this.setAcquirerMode('system');
    this.onTenantPicked(match);
  }

  /** «Es otro»: se ignora la coincidencia y se consulta RUES. */
  dismissExternalMatch(): void {
    const digits = this.externalSearchedDoc();
    this.externalMatch.set(null);
    if (!digits) return;
    this.externalSearching.set(true);
    this.lookupExternalIdentity(digits)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((lookup) => {
        if (this.externalSearchedDoc() !== digits) return;
        this.externalSearching.set(false);
        this.externalLookup.set(lookup);
        if (!(lookup.found && lookup.identity)) this.openExternalForm(digits);
      });
  }

  /**
   * «Crear con estos datos» de la tarjeta RUES: rellena la identidad AQUÍ y
   * abre el formulario para lo que la DIAN exige y RUES no trae (régimen,
   * correo, dirección y municipio), que queda marcado en rojo.
   */
  onUseRuesIdentity(): void {
    const identity = this.externalLookup()?.identity;
    if (!identity) return;
    const prefill = ruesIdentityToPrefill(identity);
    const name =
      prefill.legal_name ||
      [prefill.first_name, prefill.last_name].filter(Boolean).join(' ');
    const code = getDianSchemeIdForDocumentType(identity.document_type);
    this.invoiceForm.patchValue({
      external_document_type: PLATFORM_DOCUMENT_TYPE_CODES.includes(code) ? code : '31',
      external_tax_id: draftDocumentDigits(identity.document_number) || this.externalSearchedDoc(),
      external_person_type: identity.person_type === 'NATURAL' ? '2' : '1',
      external_legal_name: name ?? '',
    });
    this.syncDv();
    this.externalLookup.set(null);
    this.externalFormOpen.set(true);
  }

  /** «Crear manualmente» / sin coincidencias: formulario con el documento. */
  openExternalForm(digits?: string): void {
    const doc = digits ?? draftDocumentDigits(this.externalQuery());
    if (doc && !String(this.invoiceForm.get('external_tax_id')?.value ?? '').trim()) {
      this.invoiceForm.patchValue({ external_tax_id: doc });
      this.syncDv();
    }
    this.externalLookup.set(null);
    this.externalFormOpen.set(true);
  }

  /** «Buscar otro documento»: vuelve al paso 1 con los campos vacíos. */
  restartExternalSearch(): void {
    this.resetExternalSearch();
    this.acquirerMoreOpen.set(false);
    this.resetAcquirerFiscalFields();
  }

  /**
   * `document_type` llega de la base como codigo DIAN ('31') o como etiqueta
   * ('NIT', 'CC'). El selector del formulario trabaja con codigos, asi que una
   * etiqueta cruda dejaba el campo en blanco y el operador creia que el dato
   * no existia.
   */
  private normalizeDocumentType(raw: string | null | undefined): string {
    const value = (raw ?? '').trim().toUpperCase();
    if (!value) return '31';
    const byLabel: Record<string, string> = {
      NIT: '31',
      CC: '13',
      CE: '22',
      PASAPORTE: '41',
      PA: '41',
    };
    if (byLabel[value]) return byLabel[value];
    return this.documentTypeOptions.some((o) => String(o.value) === value)
      ? value
      : '31';
  }

  private resetAcquirerFiscalFields(): void {
    this.invoiceForm.patchValue({
      external_legal_name: '',
      external_tax_id: '',
      external_tax_id_dv: '',
      external_document_type: '31',
      external_person_type: '1',
      external_tax_regime_code: '',
      external_email: '',
      external_phone: '',
      external_address_line: '',
      external_city: '',
      external_city_code: '',
      external_department_code: '',
      external_fiscal_responsibilities: [],
    });
  }

  // ── Líneas ───────────────────────────────────────────────────────
  private buildLineGroup(draft: Partial<LineSeed>, taxes: LineTaxSelection[]): FormGroup {
    return this.fb.group({
      row_uid: [`row-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`],
      description: [draft.description ?? '', Validators.required],
      quantity: [
        draft.quantity ?? 1,
        [Validators.required, Validators.min(0.0001)],
      ],
      unit_price: [draft.unit_price ?? 0, [Validators.required, Validators.min(0)]],
      unit_code: [draft.unit_code || DEFAULT_UNIT_CODE],
      discount_amount: [draft.discount_amount ?? 0, Validators.min(0)],
      taxes: [taxes],
      account_code: [null as string | null],
      // Inerte en una superficie sólo-estándar; ver `lineasRowPaths`.
      aiu_field: [''],
    });
  }

  /**
   * Línea nueva, ya con IVA 19% declarado.
   *
   * Nacía SIN ningún impuesto, y sin impuesto no hay chip en la fila: el
   * conmutador «impuesto incluido en el precio» vive dentro del chip, así que
   * una línea recién creada no ofrecía ningún sitio donde declarar que el
   * precio ya trae el impuesto dentro. Es el mismo valor por defecto que traía
   * el borrador del modal de línea rápida que esta pantalla ya no necesita.
   */
  addBlankLine(): void {
    this.itemsArray.push(this.buildLineGroup({}, this.defaultLineTaxes()));
  }

  /**
   * El primer impuesto del catálogo de plataforma (hoy IVA 19%). Se lee del
   * catálogo y no se escribe a mano para que añadir o reordenar tarifas allí no
   * deje aquí un `tax_rate_id` fantasma.
   */
  private defaultLineTaxes(): LineTaxSelection[] {
    const [first] = PLATFORM_TAX_CATALOG;
    if (!first || first.rate <= 0) return [];
    return [
      {
        tax_rate_id: first.id,
        rate: first.rate,
        tax_type: first.tax_type,
        name: first.name,
        is_inclusive: first.default_is_inclusive ?? false,
      },
    ];
  }

  removeLine(index: number): void {
    this.itemsArray.removeAt(index);
  }

  // ── Retenciones ──────────────────────────────────────────────────
  addWithholding(): void {
    this.withholdingsArray.push(
      this.fb.group({
        concept_id: [null as number | null, Validators.required],
        role: ['suffered', Validators.required],
        rate: [
          0,
          [Validators.required, Validators.min(0), Validators.max(100)],
        ],
        base: [Math.round(this.totals().taxableBase * 100) / 100, Validators.min(0)],
      }),
    );
  }

  removeWithholding(index: number): void {
    this.withholdingsArray.removeAt(index);
  }

  /**
   * Al elegir concepto se propone su tarifa de catálogo. Se PROPONE, no se
   * impone: la tarifa efectiva puede diferir por acuerdo o por base especial,
   * y el operador debe poder corregirla.
   */
  onWithholdingConceptChange(index: number): void {
    const row = this.withholdingControls()[index];
    if (!row) return;
    const conceptId = Number(row.get('concept_id')?.value);
    const concept = this.withholdingConcepts().find((c) => c.id === conceptId);
    if (concept) this.proposeWithholdingRate(row, concept);
  }

  // ── Contabilidad ─────────────────────────────────────────────────

  /** Aplica la cuenta de la primera línea a todas las demás. */
  applyAccountToAllLines(): void {
    const rows = this.itemControls();
    const first = rows[0]?.get('account_code')?.value ?? null;
    for (const row of rows.slice(1)) {
      row.get('account_code')?.setValue(first);
    }
    this.toast.success('Cuenta de ingreso aplicada a todas las líneas.');
  }

  // ── Perfiles ────────────────────────────────────────────────────

  /**
   * Sólo perfiles de operación estándar: es lo único que esta consola emite.
   */
  readonly profilesForOperationType = computed(() =>
    this.store
      .profiles()
      .filter(
        (p) =>
          p.operation_type ===
            PlatformInvoiceCreateComponent.OPERATION_TYPE_STANDARD &&
          p.state !== 'inactive',
      ),
  );

  /**
   * El listado de perfiles (`GET /profiles`) responde con `PROFILE_SELECT`, que
   * NO incluye `current_config`: ese snapshot vive en la version vigente y solo
   * lo resuelve el detalle (`GET /profiles/:id` -> `PlatformInvoiceProfileDetail`).
   * Por eso el perfil se aplica en dos tiempos: `profile_id` de inmediato desde
   * la fila del listado, y el resto del snapshot cuando llega el detalle.
   */
  applyProfile(profileId: number, opts: { auto?: boolean } = {}): void {
    const p = this.store.profiles().find((x) => x.id === profileId);
    if (!p) return;
    const auto = opts.auto === true;
    this.profileAutoSelected.set(auto);

    this.invoiceForm.patchValue({ profile_id: p.id });

    this.fiscal
      .getProfile(p.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (detail) => {
          // Si el operador eligió otro perfil mientras llegaba éste, manda él.
          if (Number(this.invoiceForm.get('profile_id')?.value) !== p.id) return;
          const cfg = detail.current_config as Record<string, any> | null;
          if (cfg) this.applyProfileConfig(cfg, auto);
          if (!auto) this.toast.success(`Perfil «${p.name}» aplicado correctamente.`);
        },
        error: () => {
          this.toast.error(
            `No se pudo cargar la configuración del perfil «${p.name}».`,
            'Error',
          );
        },
      });
  }

  /**
   * Vuelca la configuración del perfil sobre el formulario de la factura.
   *
   * El perfil guarda la config ANIDADA (`dian.*`, `general.*`, `currency.*`,
   * `withholdings[]`, `model_lines[]`) — es la misma forma que arma
   * `buildConfig()` en el editor. Este método leía `cfg['resolution_id']`,
   * `cfg['payment_form']` y `cfg['notes']` a nivel RAÍZ, claves que la config
   * no tiene nunca. El resultado era una aplicación de perfil silenciosamente
   * vacía: el toast decía «Perfil aplicado correctamente» y no se movía ni un
   * campo, incluida la resolución DIAN, que es justamente lo que se fija en el
   * perfil para no tener que elegirla en cada emisión.
   */
  private applyProfileConfig(cfg: Record<string, any>, auto = false): void {
    const dian = (cfg['dian'] ?? {}) as Record<string, any>;
    const general = (cfg['general'] ?? {}) as Record<string, any>;
    const currency = (cfg['currency'] ?? {}) as Record<string, any>;

    const patch: Record<string, unknown> = {};
    if (dian['resolution_id']) patch['resolution_id'] = dian['resolution_id'];
    if (dian['payment_method_code']) patch['payment_form'] = dian['payment_method_code'];
    if (dian['payment_means_code']) patch['payment_means_code'] = dian['payment_means_code'];

    // Las notas del documento salen de `dian.header_notes` (arreglo, tal cual
    // van al XML) y, si no hay, de la descripción libre del perfil.
    const headerNotes = Array.isArray(dian['header_notes']) ? dian['header_notes'] : [];
    const notes = headerNotes.filter((n: unknown) => !!String(n ?? '').trim()).join('\n')
      || String(general['description'] ?? '').trim();
    if (notes) patch['notes'] = notes;

    if (currency['declare_foreign'] && currency['code']) {
      patch['declare_foreign'] = true;
      patch['foreign_currency_code'] = currency['code'];
    }

    // Aplicado SOLO (perfil predeterminado al cargar): no pisa lo que el
    // operador ya escribió. Un control tocado a mano queda `dirty`.
    if (auto) {
      for (const key of Object.keys(patch)) {
        if (this.invoiceForm.get(key)?.dirty) delete patch[key];
      }
    }

    if (Object.keys(patch).length > 0) this.invoiceForm.patchValue(patch);

    // `taxes` y `withholdings` viajan como `{ rules: [...] }` — es la forma
    // canónica de `invoice-profile-config.contract`. Se acepta también el
    // arreglo suelto por snapshots viejos.
    if (!(auto && this.withholdingsArray.length > 0)) {
      this.applyProfileWithholdings(this.configRules(cfg['withholdings']));
    }
    this.applyProfileModelLines(cfg['model_lines'], this.configRules(cfg['taxes']));
  }

  private configRules(raw: unknown): Record<string, any>[] {
    if (Array.isArray(raw)) return raw as Record<string, any>[];
    const nested = (raw as Record<string, any> | null)?.['rules'];
    return Array.isArray(nested) ? (nested as Record<string, any>[]) : [];
  }

  /**
   * Retenciones del perfil. Se reemplaza el arreglo entero en vez de sumar:
   * aplicar dos perfiles seguidos duplicaba cada concepto.
   */
  private applyProfileWithholdings(raw: unknown): void {
    if (!Array.isArray(raw) || raw.length === 0) return;
    this.withholdingsArray.clear();
    for (const w of raw as Record<string, any>[]) {
      const conceptId = Number(w['concept_id']);
      if (!Number.isFinite(conceptId) || conceptId <= 0) continue;
      this.withholdingsArray.push(
        this.fb.group({
          concept_id: [conceptId, Validators.required],
          // Los perfiles guardados con la etiqueta vieja («practicada = la
          // retiene el cliente») significaban `suffered` en una venta.
          role: [
            w['role'] === 'self' ? 'self' : 'suffered',
            Validators.required,
          ],
          rate: [
            Number(w['rate']) || 0,
            [Validators.required, Validators.min(0), Validators.max(100)],
          ],
          base: [
            Math.round(this.totals().taxableBase * 100) / 100,
            Validators.min(0),
          ],
        }),
      );
    }
    this.sectionExpanded.update((s) => ({ ...s, retenciones: true }));
  }

  /**
   * Líneas modelo del perfil. Sólo siembran una factura VACÍA: si el operador
   * ya cargó líneas, aplicar un perfil no puede borrárselas.
   *
   * Las tarifas del perfil vienen en `taxes[]` como porcentaje en texto
   * ('19.00'); se resuelven contra el catálogo para conservar el nombre y el
   * `tax_type` que después arman el desglose y el total de impuestos.
   */
  private applyProfileModelLines(rawLines: unknown, rawTaxes: unknown): void {
    if (!Array.isArray(rawLines) || rawLines.length === 0) return;
    if (this.itemsArray.length > 0) return;

    const taxes: LineTaxSelection[] = (Array.isArray(rawTaxes) ? rawTaxes : [])
      .filter((t: any) => t?.taxable !== false)
      .map((t: any) => {
        const rate = Number(t?.rate) || 0;
        // `tax_code` es el código de tributo del anexo (13.2.2): '01' IVA,
        // '04' INC. Se busca primero por código+tarifa y sólo se cae a la
        // tarifa sola cuando el perfil no lo trae, porque dos tributos pueden
        // compartir porcentaje y quedarían intercambiados en el XML.
        const type = t?.tax_code === '04' ? 'INC' : t?.tax_code === '01' ? 'IVA' : null;
        const catalog =
          (type && this.availableTaxes.find((c) => c.tax_type === type && c.rate === rate)) ||
          this.availableTaxes.find((c) => c.rate === rate);
        return {
          tax_rate_id: catalog?.id ?? 0,
          name: catalog?.name ?? `Impuesto ${rate}%`,
          rate,
          tax_type: catalog?.tax_type ?? 'IVA',
          is_inclusive: false,
        } as LineTaxSelection;
      })
      .filter((t) => t.rate > 0);

    for (const l of rawLines as Record<string, any>[]) {
      this.itemsArray.push(
        this.buildLineGroup(
          {
            description: String(l['description'] ?? ''),
            quantity: Number(l['quantity']) || 1,
            unit_price: Number(l['unit_price']) || 0,
            unit_code: String(l['unit_code'] || DEFAULT_UNIT_CODE),
            discount_amount: 0,
          },
          taxes,
        ),
      );
    }
    this.sectionExpanded.update((s) => ({ ...s, lineas: true }));
  }

  clearProfile(): void {
    this.invoiceForm.patchValue({ profile_id: null });
    this.profileAutoSelected.set(false);
  }

  // ── Borrador IA («Cargar documentos») ───────────────────────────

  /**
   * Vuelca el borrador del escáner al formulario. NADA se emite ni se crea:
   * el cliente nuevo viaja como `kind: 'external'` al emitir y la factura
   * sale por el botón de siempre.
   *
   * Orden fijo: cabecera (forma de pago → vencimiento, porque la forma de
   * pago reescribe el validador del vencimiento), líneas, marcas, aviso y, al
   * final, el adquiriente, que es asíncrono y se descarta si entretanto llega
   * otro borrador.
   */
  onDraftScanned(result: InvoiceDraftScanResult): void {
    this.clearDraftMarks();
    this.draftApplyToken += 1;
    const token = this.draftApplyToken;
    const issued = String(result.invoice?.issue_date?.value ?? '');
    if (
      !result.withholdings?.length ||
      !/^\d{4}-\d{2}-\d{2}$/.test(issued) ||
      issued === this.invoiceForm.get('issue_date')?.value
    ) {
      this.applyScannedDraft(result, token);
      return;
    }
    // Las retenciones leídas se cruzan por tarifa: hace falta la que regía en
    // la fecha del documento, no la de hoy (QUI-1208).
    this.fetchWithholdingConcepts(issued)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((concepts) => {
        if (token !== this.draftApplyToken) return;
        if (concepts.length > 0) this.withholdingConcepts.set(concepts);
        this.applyScannedDraft(result, token);
      });
  }

  private applyScannedDraft(result: InvoiceDraftScanResult, token: number): void {
    const raw = this.invoiceForm.getRawValue() as Record<string, unknown>;
    const plan = planPlatformInvoiceDraft(result, {
      today: toLocalDateString(),
      currentNotes: String(raw['notes'] ?? ''),
      notesLimit: CONFIG_LIMITS.header_note,
      foreignCurrencies: this.currencyOptions.map((option) => String(option.value)),
      taxes: PLATFORM_TAX_CATALOG,
      currentItems: (Array.isArray(raw['items']) ? raw['items'] : []) as {
        description?: unknown;
        unit_price?: unknown;
      }[],
      maxLines: PLATFORM_INVOICE_MAX_LINES,
      descriptionLimit: CONFIG_LIMITS.line_description,
      withholdingConcepts: this.withholdingConcepts().map((concept) => ({
        id: concept.id,
        label: concept.code ? `${concept.code} · ${concept.name}` : concept.name,
        name: concept.name,
        // El catálogo trae la tarifa en FRACCIÓN; la fila la pinta en %.
        ratePercent:
          concept.rate != null ? Number((Number(concept.rate) * 100).toFixed(4)) : null,
        type: null,
      })),
      currentWithholdings: this.withholdingsArray.length,
    });

    // Cabecera y pago.
    if (Object.keys(plan.invoice.patch).length > 0) {
      this.invoiceForm.patchValue(plan.invoice.patch);
    }
    if (plan.invoice.dueDate) {
      this.invoiceForm.get('due_date')?.setValue(plan.invoice.dueDate);
    }
    if (plan.invoice.patch['declare_foreign'] === true) {
      this.toggleSection('divisa', true);
    }

    // Líneas y retenciones (sufridas: las practica el adquiriente).
    const rowMarks = this.applyDraftLines(plan);
    if (plan.withholdings.length > 0) {
      for (const row of plan.withholdings) {
        this.addWithholding();
        this.withholdingsArray
          .at(this.withholdingsArray.length - 1)
          .patchValue({ concept_id: row.concept_id, role: row.role, rate: row.rate });
      }
      this.toggleSection('retenciones', true);
    }

    // Marcas. Las del adquiriente esperan a saber si es un destinatario ya
    // registrado (sus datos vienen de la ficha, no de la IA) o uno nuevo.
    const documentMarks: Record<string, InvoiceFieldMark> = {};
    for (const [path, mark] of Object.entries(plan.headerMarks)) {
      if (!path.startsWith('external_')) documentMarks[path] = mark;
    }
    this.addDraftHeaderMarks(documentMarks);
    this.setDraftRowMarks(rowMarks);

    this.toggleSection('documento', true);
    if (plan.lines.length > 0) this.toggleSection('lineas', true);
    if (plan.hasAcquirer) this.toggleSection('adquiriente', true);

    this.draftNotice.set(plan.notice);

    if (plan.existingAcquirer) {
      this.resolveExistingDraftAcquirer(result, plan, token);
    } else if (plan.hasAcquirer) {
      this.applyDraftExternalAcquirer(result, plan, token);
    }
  }

  /**
   * Escribe las líneas del plan y devuelve sus marcas por `row_uid`. Al
   * AGREGAR se descartan antes las filas en blanco.
   */
  private applyDraftLines(plan: PlatformInvoiceDraftPlan): Map<string, LineasRowMark> {
    const marks = new Map<string, LineasRowMark>();
    if (plan.lines.length === 0) return marks;
    if (plan.replaceLines) {
      this.itemsArray.clear();
    } else {
      for (let i = this.itemsArray.length - 1; i >= 0; i--) {
        if (!isCapturedPlatformLine(this.itemsArray.at(i).getRawValue())) {
          this.itemsArray.removeAt(i);
        }
      }
    }
    for (const line of plan.lines) {
      if (this.itemsArray.length >= PLATFORM_INVOICE_MAX_LINES) break;
      const group = this.buildLineGroup(
        {
          description: line.value.description,
          quantity: line.value.quantity,
          unit_price: line.value.unit_price,
          discount_amount: line.value.discount_amount,
          unit_code: line.value.unit_code || DEFAULT_UNIT_CODE,
        },
        line.value.taxes.map((tax) => ({
          tax_rate_id: tax.tax_rate_id,
          rate: Number(tax.rate) || 0,
          tax_type: tax.tax_type,
          name: tax.name,
          is_inclusive: Boolean(tax.is_inclusive),
        })),
      );
      this.itemsArray.push(group);
      marks.set(String(group.get('row_uid')?.value), line.mark);
    }
    return marks;
  }

  /**
   * El backend ya reconoció al destinatario (`acquirer.existing_acquirer`):
   * se lee su ficha (`GET customers/:kind/:tenant_id`) y se elige como si el
   * operador lo hubiera hecho. Sin marcas IA: los datos son los de su ficha.
   * Si no aparece (404, error), se sigue con lo leído como cliente nuevo.
   */
  private resolveExistingDraftAcquirer(
    result: InvoiceDraftScanResult,
    plan: PlatformInvoiceDraftPlan,
    token: number,
  ): void {
    const existing = plan.existingAcquirer;
    if (!existing) return;
    this.draftAcquirerResolving.set(true);
    this.http
      .get<unknown>(
        `${environment.apiUrl}/superadmin/subscriptions/fiscal/customers/${encodeURIComponent(existing.kind)}/${Number(existing.tenant_id)}`,
      )
      .pipe(
        map((res) => {
          const payload = ((res as { data?: unknown } | null)?.data ?? res) as
            | PlatformAcquirer
            | null;
          return payload && typeof payload === 'object' && 'tenant_id' in payload
            ? payload
            : null;
        }),
        catchError(() => of(null)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((found) => {
        if (token !== this.draftApplyToken) return;
        this.draftAcquirerResolving.set(false);
        if (!found) {
          if (plan.acquirer.documentDigits || plan.acquirer.patch['external_legal_name']) {
            this.applyDraftExternalAcquirer(result, plan, token);
          }
          return;
        }
        const tenant: PlatformAcquirer = {
          ...found,
          id: found.id || existing.id,
          kind: found.kind || existing.kind,
          tenant_id: Number(found.tenant_id) || existing.tenant_id,
          address: found.address ?? { line: null, city: null, department_code: null },
          organization: found.organization ?? { id: null, name: null },
          fiscal_responsibilities: found.fiscal_responsibilities ?? [],
        };
        this.setAcquirerMode('system');
        this.onTenantPicked(tenant);
        this.setDraftAcquirerNotice(
          `Adquiriente: ${tenant.legal_name || tenant.name} (${acquirerKindLabel(tenant.kind).toLowerCase()} ya registrado). Se usaron sus datos guardados.`,
        );
        // Datos de la ficha, no de la IA: no cuentan en «FacturIA completó N».
        const filled = countDraftFilledFields(plan, { includeAcquirer: false }).filled;
        this.draftNotice.update((notice) => (notice ? { ...notice, filled } : notice));
      });
  }

  /**
   * Cliente NUEVO con lo leído: los controles `external_*` y sus marcas. Con
   * documento, RUES completa después lo que falte.
   */
  private applyDraftExternalAcquirer(
    result: InvoiceDraftScanResult,
    plan: PlatformInvoiceDraftPlan,
    token: number,
  ): void {
    this.setAcquirerMode('external');
    this.invoiceForm.patchValue(plan.acquirer.patch);
    this.syncDv();
    this.externalFormOpen.set(true);
    if (plan.acquirer.documentDigits) {
      this.externalQuery.set(plan.acquirer.documentDigits);
      this.externalSearchedDoc.set(plan.acquirer.documentDigits);
    }

    const acquirerMarks: Record<string, InvoiceFieldMark> = {};
    for (const [path, mark] of Object.entries(plan.headerMarks)) {
      if (path.startsWith('external_')) acquirerMarks[path] = mark;
    }
    // Una marca plegada en «Más datos» es una marca que nadie ve.
    if (Object.keys(acquirerMarks).some((path) => ACQUIRER_MORE_FIELDS.has(path))) {
      this.acquirerMoreOpen.set(true);
    }
    this.addDraftHeaderMarks(acquirerMarks);

    const name = String(plan.acquirer.patch['external_legal_name'] ?? '').trim();
    this.setDraftAcquirerNotice(
      `Adquiriente nuevo: ${name || 'sin nombre'}. Al emitir quedará registrado como cliente de la plataforma.`,
    );

    if (plan.acquirer.documentDigits) {
      this.completeDraftAcquirerFromRues(result, plan, token);
    }
  }

  /**
   * RUES completa el adquiriente nuevo SIN pisar lo que la IA leyó con buena
   * confianza: nombre y tipo de persona sólo si la IA no los trajo o los trajo
   * con confianza baja. Lo que RUES escribe suelta su marca (dato oficial).
   */
  private completeDraftAcquirerFromRues(
    result: InvoiceDraftScanResult,
    plan: PlatformInvoiceDraftPlan,
    token: number,
  ): void {
    const digits = plan.acquirer.documentDigits;
    this.draftAcquirerResolving.set(true);
    this.lookupExternalIdentity(digits)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((response) => {
        if (token !== this.draftApplyToken) return;
        this.draftAcquirerResolving.set(false);
        const identity = response.found ? response.identity : null;
        if (!identity) return;
        // Se descarta si el operador cambió de adquiriente entretanto.
        if (this.acquirerMode() !== 'external') return;
        if (draftDocumentDigits(this.invoiceForm.get('external_tax_id')?.value) !== digits) {
          return;
        }

        const acquirer = result.acquirer;
        const prefill = ruesIdentityToPrefill(identity);
        const ruesName = (
          prefill.legal_name ||
          [prefill.first_name, prefill.last_name].filter(Boolean).join(' ')
        ).trim();
        const current = this.invoiceForm.getRawValue() as Record<string, unknown>;
        const patch: Record<string, unknown> = {};
        if (
          ruesName &&
          (!String(current['external_legal_name'] ?? '').trim() ||
            isWeakDraftField(acquirer.name, DRAFT_LOW_CONFIDENCE))
        ) {
          patch['external_legal_name'] = ruesName;
        }
        if (
          identity.person_type &&
          current['external_document_type'] === '31' &&
          isWeakDraftField(acquirer.person_type, DRAFT_LOW_CONFIDENCE)
        ) {
          patch['external_person_type'] = identity.person_type === 'NATURAL' ? '2' : '1';
        }
        if (Object.keys(patch).length === 0) return;
        this.invoiceForm.patchValue(patch);
        const name = String(this.invoiceForm.get('external_legal_name')?.value ?? '').trim();
        this.setDraftAcquirerNotice(
          `Adquiriente nuevo: ${name || 'sin nombre'}. Completado con RUES; al emitir quedará registrado como cliente de la plataforma.`,
        );
      });
  }

  private setDraftAcquirerNotice(text: string): void {
    this.draftNotice.update((notice) => (notice ? { ...notice, acquirer: text } : notice));
  }

  /**
   * Agrega marcas de cabecera/adquiriente y suelta cada una la PRIMERA vez
   * que su control cambia. Se suscribe DESPUÉS de escribir el borrador, así
   * que el propio patch no la suelta.
   */
  private addDraftHeaderMarks(marks: Record<string, InvoiceFieldMark>): void {
    const paths = Object.keys(marks);
    if (paths.length === 0) return;
    this.draftHeaderMarks.update((current) => ({ ...current, ...marks }));
    for (const path of paths) {
      const control = this.invoiceForm.get(path);
      if (!control) continue;
      this.draftMarkSubs.add(
        control.valueChanges.pipe(take(1)).subscribe(() => this.dropDraftHeaderMark(path)),
      );
    }
  }

  private dropDraftHeaderMark(path: string): void {
    this.draftHeaderMarks.update((current) => {
      if (!(path in current)) return current;
      const next: Record<string, InvoiceFieldMark> = { ...current };
      delete next[path];
      return next;
    });
  }

  /** Marcas de fila + el mismo «se suelta al editar» por campo de la fila. */
  private setDraftRowMarks(marks: Map<string, LineasRowMark>): void {
    this.draftRowMarks.set(marks);
    for (const [uid, mark] of marks) {
      const row = this.itemsArray.controls.find(
        (control) => String(control.get('row_uid')?.value) === uid,
      );
      if (!row) continue;
      for (const field of new Set([...mark.ai, ...mark.pending])) {
        const control = row.get(field);
        if (!control) continue;
        this.draftMarkSubs.add(
          control.valueChanges.pipe(take(1)).subscribe(() => this.dropDraftRowMark(uid, field)),
        );
      }
    }
  }

  private dropDraftRowMark(uid: string, field: string): void {
    this.draftRowMarks.update((current) => {
      const mark = current.get(uid);
      if (!mark) return current;
      const next = new Map(current);
      const updated = dropPlatformRowMarkField(mark, field);
      if (updated) next.set(uid, updated);
      else next.delete(uid);
      return next;
    });
  }

  private clearDraftMarks(): void {
    this.draftMarkSubs.unsubscribe();
    this.draftMarkSubs = new Subscription();
    this.draftHeaderMarks.set({});
    this.draftRowMarks.set(new Map());
  }

  // ── Previsualizar & Emitir ──────────────────────────────────────
  readonly printPreviewOpen = signal(false);
  readonly printPreviewLoading = signal(false);
  readonly printPreviewError = signal('');

  /** Último cálculo del backend para lo capturado en el formulario. */
  readonly backendPreview = signal<PlatformInvoiceTotalsPreview | null>(null);
  /** Error (400) del cálculo en vivo; vacío si el último cálculo fue válido. */
  readonly backendPreviewError = signal('');

  private readonly previewUrl = `${environment.apiUrl}/superadmin/subscriptions/fiscal/sales-invoices/preview`;

  /**
   * Payload de la previsualización: lo CAPTURADO (líneas, descuentos,
   * impuestos, retenciones, fechas, moneda). Es el mismo DTO de la emisión,
   * sin cliente ni perfil: el cálculo de totales no los necesita y el
   * formulario puede estar a medias. No muestra toasts.
   */
  private buildPreviewPayload(): any | null {
    const val = this.rawValue();
    if (!val['items'] || val['items'].length === 0) return null;

    const dto: any = {
      items: this.buildItemsPayload(val),
      operation_type: PlatformInvoiceCreateComponent.OPERATION_TYPE_STANDARD,
      payment_form: val['payment_form'] || '1',
      issue_date: isoDateOrUndefined(val['issue_date']),
    };
    if (val['payment_form'] === '2' && isoDateOrUndefined(val['due_date'])) {
      dto.due_date = isoDateOrUndefined(val['due_date']);
    }
    const withholdings = this.buildWithholdingsPayload(val);
    if (withholdings.length > 0) dto.withholdings = withholdings;
    if (val['declare_foreign'] && val['foreign_currency_code']) {
      dto.currency = {
        iso_4217: val['foreign_currency_code'],
        exchange_rate: val['exchange_rate'] ? Number(val['exchange_rate']) : undefined,
        exchange_rate_date: isoDateOrUndefined(val['exchange_rate_date']),
      };
    }
    return dto;
  }

  private requestPreview(payload: any): Observable<PlatformInvoiceTotalsPreview> {
    return this.http
      .post<{ data: PlatformInvoiceTotalsPreview }>(this.previewUrl, payload)
      .pipe(map((res) => res.data));
  }

  /**
   * Recalculo en vivo con debounce: cada cambio del formulario cancela la
   * petición anterior (`switchMap`) y se limpia con el ciclo de vida.
   */
  private readonly livePreviewSub = toObservable(
    computed(() => JSON.stringify(this.buildPreviewPayload())),
  )
    .pipe(
      debounceTime(500),
      distinctUntilChanged(),
      switchMap((json) => {
        if (!json || json === 'null') return of({ ok: true as const, data: null });
        return this.requestPreview(JSON.parse(json)).pipe(
          map((data) => ({ ok: true as const, data })),
          catchError((error: unknown) =>
            of({ ok: false as const, message: this.describeError(error, 'calcular') }),
          ),
        );
      }),
      takeUntilDestroyed(this.destroyRef),
    )
    .subscribe((r) => {
      if (r.ok) {
        this.backendPreview.set(r.data);
        this.backendPreviewError.set('');
      } else {
        this.backendPreview.set(null);
        this.backendPreviewError.set(r.message);
      }
    });

  openPrintPreview(): void {
    const payload = this.buildPreviewPayload();
    this.printPreviewOpen.set(true);
    this.previewBlockers.set([]);
    if (!payload) {
      this.printPreviewError.set('Agrega al menos una línea para previsualizar los totales.');
      return;
    }

    this.printPreviewLoading.set(true);
    this.printPreviewError.set('');

    this.requestPreview(payload)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.backendPreview.set(res);
          this.backendPreviewError.set('');
          this.printPreviewLoading.set(false);
        },
        error: (error: unknown) => {
          this.printPreviewLoading.set(false);
          this.previewBlockers.set(this.readBlockers(error));
          this.printPreviewError.set(this.describeError(error, 'previsualizar'));
        },
      });
  }

  closePrintPreview(open: boolean): void {
    this.printPreviewOpen.set(open);
    if (!open) {
      this.printPreviewError.set('');
      this.previewBlockers.set([]);
    }
  }

  /**
   * Los bloqueadores de un error de API, si los trae.
   *
   * Se apoya en `readApiBlockers` (`core/utils/parse-api-error`), que ya es el
   * punto único de lectura de `details.blockers[]` y es tolerante a propósito:
   * un cuerpo sin bloqueadores devuelve lista vacía en vez de lanzar. Escribir
   * aquí un segundo lector sería un segundo contrato que se desactualiza solo.
   */
  private readBlockers(error: unknown): ApiBlocker[] {
    return readApiBlockers(parseApiError(error).details);
  }

  private describeError(error: unknown, action: string): string {
    if (error instanceof HttpErrorResponse) {
      const body = error.error;
      // «Validation failed» a secas oculta la causa: el filtro global deja los
      // textos de class-validator en `details.validationErrors`.
      // `parseApiError` los excluye a propósito, así que se leen aquí.
      const validationErrors = (parseApiError(error).details as any)?.validationErrors;
      if (Array.isArray(validationErrors)) {
        const texts = validationErrors.filter(
          (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0,
        );
        if (texts.length) return texts.join(' · ');
      }
      const message = body?.message ?? body?.error ?? error.message;
      if (Array.isArray(message)) return message.join(' · ');
      if (typeof message === 'string' && message.trim()) return message;
    }
    if (error instanceof Error && error.message) return error.message;
    return `No se pudo ${action} el documento.`;
  }

  private buildItemsPayload(val: Record<string, any>): any[] {
    return (val['items'] as any[]).map((i) => {
      const financials = this.lineFinancials(i);
      return {
        description: i.description,
        quantity: +i.quantity,
        unit_price: +i.unit_price,
        unit_code: i.unit_code || DEFAULT_UNIT_CODE,
        discount_amount: roundMoney(+i.discount_amount || 0),
        account_code: i.account_code?.trim() || undefined,
        // ÚNICO punto de conversión porcentaje → fracción 0–1, que es lo que
        // valida `MvpV1InvoiceLineTaxDto` (`@Min(0) @Max(1)`).
        taxes: ((i.taxes || []) as LineTaxSelection[]).map((t, taxIndex) => ({
          tax_type: (t.tax_type || 'IVA').toUpperCase(),
          rate: (Number(t.rate) || 0) / 100,
          is_inclusive: Boolean(t.is_inclusive),
          taxable_amount: roundMoney(financials.base),
          tax_amount: roundMoney(financials.taxes[taxIndex]?.amount ?? 0),
        })),
      };
    });
  }

  private buildWithholdingsPayload(val: Record<string, any>): any[] {
    return (val['withholdings'] as any[])
      .filter((w) => w?.concept_id)
      .map((w, index) => ({
        role: w.role || 'suffered',
        concept_id: Number(w.concept_id),
        base_amount: roundMoney(Number(w.base) || 0),
        rate: (Number(w.rate) || 0) / 100,
        amount: roundMoney(this.withholdingAmounts()[index] ?? 0),
      }));
  }

  buildPayload(): any | null {
    const val = this.rawValue();

    if (!val['items'] || val['items'].length === 0) {
      this.toast.error('Debes agregar al menos una línea a la factura.');
      return null;
    }

    let customerPayload: any;
    const tenant = val['customer_tenant'] as PlatformAcquirer | null;
    if (this.acquirerMode() === 'system' && !tenant) {
      this.toast.error('Selecciona una tienda, organización, usuario o cliente como destinatario.');
      return null;
    }
    // Un cliente de PLATAFORMA guardado (`customer`) no es un tenant con ficha
    // propia: se emite como externo con todos sus datos, y el backend lo
    // actualiza como cliente de la plataforma.
    if (this.acquirerMode() === 'external' || tenant?.kind === 'customer') {
      if (!val['external_legal_name']?.trim() || !val['external_tax_id']?.trim()) {
        this.toast.error('Completa el nombre o razón social y el NIT/documento del cliente.');
        return null;
      }
      customerPayload = this.buildExternalCustomerPayload(val);
    } else {
      const current = tenant as PlatformAcquirer;
      // Se manda el tenant_id Y los datos fiscales que quedaron en pantalla.
      // El backend resuelve la ficha por `tenant_id` y aplica encima lo que
      // venga en estos campos, que es lo que permite emitirle a una tienda a
      // la que le falta el NIT o el DV en la base sin tener que editarle la
      // ficha primero. Si un campo va vacío no se envía: `undefined` significa
      // «no lo toques», no «bórralo».
      const trimmed = (key: string): string | undefined => {
        const raw = String(val[key] ?? '').trim();
        return raw ? raw : undefined;
      };
      const addressLine = trimmed('external_address_line');
      const addressCity = trimmed('external_city');
      const addressCityCode = trimmed('external_city_code');
      const addressDepartment = trimmed('external_department_code');
      const responsibilities = this.selectedResponsibilities(val);
      customerPayload = {
        kind: current.kind,
        tenant_id: current.tenant_id,
        legal_name: trimmed('external_legal_name'),
        tax_id: trimmed('external_tax_id'),
        tax_id_dv: trimmed('external_tax_id_dv'),
        // El tipo de documento tiene que viajar: la guarda de DV del backend
        // sólo exige digito de verificacion cuando el documento es NIT ('31'),
        // asi que sin este campo una tienda con cedula quedaba imposible de
        // facturar. Va siempre con el valor que se ve en pantalla, que es el
        // que `onTenantPicked` normalizo desde la ficha.
        document_type: trimmed('external_document_type'),
        person_type: val['external_person_type'] === '2' ? '2' : '1',
        tax_regime_code: trimmed('external_tax_regime_code'),
        fiscal_responsibilities: responsibilities.length > 0 ? responsibilities : undefined,
        email: trimmed('external_email'),
        phone: trimmed('external_phone'),
        address:
          addressLine || addressCity || addressDepartment || addressCityCode
            ? {
                line: addressLine,
                city: addressCity,
                city_code: addressCityCode,
                department_code: addressDepartment,
              }
            : undefined,
      };
    }

    const items = this.buildItemsPayload(val);
    const withholdings = this.buildWithholdingsPayload(val);

    const dto: any = {
      profile_id: val['profile_id'] || undefined,
      resolution_id: val['resolution_id'] || undefined,
      customer: customerPayload,
      items,
      operation_type: PlatformInvoiceCreateComponent.OPERATION_TYPE_STANDARD,
      payment_form: val['payment_form'] || '1',
      payment_means_code: val['payment_means_code'] || '10',
      issue_date: isoDateOrUndefined(val['issue_date']),
      notes: val['notes']?.trim() || undefined,
      counterpart_account_code: val['counterpart_account_code']?.trim() || undefined,
    };

    // `due_date` sólo viaja si de verdad hay una fecha: la cadena vacía falla
    // `@IsISO8601()` y devolvía un 400 en toda factura a crédito.
    if (val['payment_form'] === '2' && isoDateOrUndefined(val['due_date'])) {
      dto.due_date = isoDateOrUndefined(val['due_date']);
    }

    if (withholdings.length > 0) {
      dto.withholdings = withholdings;
    }

    if (val['declare_foreign'] && val['foreign_currency_code']) {
      dto.currency = {
        iso_4217: val['foreign_currency_code'],
        exchange_rate: val['exchange_rate'] ? Number(val['exchange_rate']) : undefined,
        exchange_rate_date: isoDateOrUndefined(val['exchange_rate_date']),
      };
    }

    if (val['save_as_profile_enabled'] && val['save_as_profile_name']?.trim()) {
      dto.save_as_profile = {
        name: val['save_as_profile_name'].trim(),
        is_default: false,
      };
    }

    return dto;
  }

  /** Responsabilidades marcadas, sin vacíos ni duplicados. */
  private selectedResponsibilities(val: Record<string, any>): string[] {
    const raw = val['external_fiscal_responsibilities'];
    if (!Array.isArray(raw)) return [];
    return Array.from(
      new Set(raw.map((code) => String(code ?? '').trim()).filter(Boolean)),
    );
  }

  /**
   * Adquiriente externo (cliente nuevo o cliente de plataforma guardado) con
   * TODO lo que muestra la pantalla. Al emitir, el backend lo registra o
   * actualiza como cliente de la plataforma.
   */
  private buildExternalCustomerPayload(val: Record<string, any>): any {
    const personType = val['external_person_type'] === '2' ? '2' : '1';
    const responsibilities = this.selectedResponsibilities(val);
    return {
      kind: 'external',
      legal_name: String(val['external_legal_name'] ?? '').trim(),
      tax_id: String(val['external_tax_id'] ?? '').trim(),
      tax_id_dv: val['external_tax_id_dv'] || undefined,
      document_type: val['external_document_type'] || '31',
      person_type: personType,
      tax_regime_code: val['external_tax_regime_code'] || undefined,
      // Lo que el operador marcó (RUT). Sin nada marcado va R-99-PN («No
      // aplica»): el antiguo O-13 para jurídicas declaraba «gran contribuyente»
      // sin que nadie lo afirmara, y ahora además quedaría guardado en la ficha
      // del cliente de plataforma.
      fiscal_responsibilities:
        responsibilities.length > 0 ? responsibilities : ['R-99-PN'],
      email: String(val['external_email'] ?? '').trim() || undefined,
      phone: String(val['external_phone'] ?? '').trim() || undefined,
      address: {
        line: String(val['external_address_line'] ?? '').trim() || undefined,
        city: String(val['external_city'] ?? '').trim() || undefined,
        city_code: String(val['external_city_code'] ?? '').trim() || undefined,
        department_code: String(val['external_department_code'] ?? '').trim() || undefined,
      },
    };
  }

  async submit(): Promise<void> {
    // Guarda de doble clic: el botón se deshabilita con `submitting`, pero un
    // segundo clic puede entrar antes de que la plantilla se repinte.
    if (this.submitting() || this.withholdingRatesPending()) return;
    // Faltantes en pantalla ANTES de ir al backend: se lleva al operador al
    // primero en vez de dejar que la DIAN lo rechace.
    const missing = this.emitMissing();
    if (missing.length > 0) {
      this.invoiceForm.markAllAsTouched();
      this.issueBlockers.set([]);
      this.errorMessage.set('');
      this.toast.error(
        missing.length === 1
          ? `Falta para emitir: ${missing[0].label}.`
          : `Faltan ${missing.length} datos para emitir. Empieza por: ${missing[0].label}.`,
      );
      this.focusMissing(missing[0]);
      return;
    }
    // Antes se emitía sin mirar la validez: el selector de resolución era
    // `Validators.required` y aun así se podía disparar el POST sin ninguna.
    this.invoiceForm.markAllAsTouched();
    if (this.invoiceForm.invalid) {
      this.issueBlockers.set([]);
      this.errorMessage.set(
        'Revisa los campos marcados: hay datos obligatorios sin completar.',
      );
      this.toast.error('El formulario tiene campos obligatorios sin completar.');
      return;
    }

    const blocking = this.blockingIssues();
    if (blocking.length > 0) {
      this.issueBlockers.set([]);
      this.errorMessage.set(blocking.join(' '));
      this.toast.error(blocking[0]);
      return;
    }

    // Se marca ANTES de armar el payload y de disparar el POST.
    this.submitting.set(true);
    const dto = this.buildPayload();
    if (!dto) {
      this.submitting.set(false);
      return;
    }
    this.errorMessage.set('');
    this.issueBlockers.set([]);

    const url = `${environment.apiUrl}/superadmin/subscriptions/fiscal/sales-invoices`;

    try {
      const res = await firstValueFrom(
        this.http.post<{
          success: boolean;
          data: {
            invoice_id: number;
            fiscal_number: string;
            transmission_status?: string;
            dian_status?: string;
            error_message?: string | null;
          };
        }>(url, dto),
      );
      if (res.success && res.data?.invoice_id) {
        const number = res.data.fiscal_number || '';
        const status = res.data.transmission_status;
        const dianStatus = res.data.dian_status;
        // El motivo viaja literal: sin él el operador solo sabe «rechazada».
        const reason = res.data.error_message?.trim();
        const reasonSuffix = reason ? ` Motivo: ${reason}` : '';
        if (status === 'rejected' || dianStatus === 'rejected') {
          this.toast.error(
            `La factura ${number} fue rechazada por la DIAN.${reasonSuffix} Revisa el detalle.`,
            'Factura rechazada',
          );
        } else if (status === 'error' || dianStatus === 'error') {
          this.toast.error(
            `La factura ${number} se creó pero la transmisión falló.${reasonSuffix} Revisa el detalle.`,
            'Error de transmisión',
          );
        } else if (status === 'accepted') {
          this.toast.success(`Factura ${number} emitida y aceptada por la DIAN.`);
        } else {
          this.toast.warning(
            `Factura ${number} creada; la DIAN aún no la ha aceptado (estado: ${status ?? 'pendiente'}). Redirigiendo al detalle...`,
            'Pendiente de aceptación',
            6000,
          );
        }
        // `invoice_id` es un `fiscal_transmissions.id`, NO un
        // `subscription_invoices.id`: la ruta `invoices/:id` resuelve la
        // secuencia de suscripciones y mostraba el documento equivocado.
        this.router.navigate([
          '/super-admin/fiscal/invoicing/platform-invoices',
          res.data.invoice_id,
        ]);
      } else {
        this.errorMessage.set('La API no devolvió la confirmación esperada.');
      }
    } catch (error: unknown) {
      // Los bloqueadores primero: el mensaje genérico queda de encabezado del
      // bloque y la lista debajo dice, campo por campo, qué falta y dónde se
      // arregla.
      this.issueBlockers.set(this.readBlockers(error));
      const msg = this.describeError(error, 'emitir');
      this.errorMessage.set(msg);
      this.toast.error(msg);
    } finally {
      this.submitting.set(false);
    }
  }

  onCancel(): void {
    this.router.navigate(['/super-admin/fiscal/invoicing/invoices']);
  }

  // ── Resumen lateral pegajoso ────────────────────────────────────

  /**
   * La cabecera de esta página NO es suya: el `app-sticky-header` lo pinta
   * `ModuleTabsShellComponent` (título, volver y pestañas) por encima del
   * `<router-outlet>`. Por eso no hay `viewChild` posible y se busca en el DOM
   * del shell que contiene a la página.
   */
  private readonly hostEl = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly asideTopPx = signal<number | null>(null);
  private readonly asideMaxHeightPx = signal<number | null>(null);
  readonly asideStickyTop = computed(() => {
    const top = this.asideTopPx();
    return top === null ? null : top + 'px';
  });
  readonly asideStickyMaxHeight = computed(() => {
    const max = this.asideMaxHeightPx();
    return max === null ? null : max + 'px';
  });

  /**
   * Mide el alto real de la cabecera del módulo y del contenedor que desplaza
   * (el <main> del layout) y lo publica como variables CSS del aside
   * (`--invoice-aside-top` / `--invoice-aside-max-h`), igual que la tienda. Se
   * re-mide con ResizeObserver: la cabecera cambia de alto con las pestañas y
   * el contenedor con el tamaño de la ventana. Sin cabecera, quedan los
   * valores de respaldo del CSS.
   */
  private readonly asideStickyMeasure = afterNextRender(() =>
    this.observeAsideStickyOffsets(),
  );

  private observeAsideStickyOffsets(): void {
    if (typeof window === 'undefined' || typeof ResizeObserver === 'undefined') {
      return;
    }
    const host = this.hostEl.nativeElement;
    const header = host
      .closest('app-module-tabs-shell')
      ?.querySelector<HTMLElement>('app-sticky-header');
    if (!header) return;
    const scroller = findScrollContainer(host);
    const GAP = 16;
    const BOTTOM = 16;
    const measure = (): void => {
      const top = Math.round(header.getBoundingClientRect().height + GAP);
      const viewport = scroller ? scroller.clientHeight : window.innerHeight;
      this.asideTopPx.set(top);
      this.asideMaxHeightPx.set(Math.max(240, Math.round(viewport - top - BOTTOM)));
    };
    measure();
    const observer = new ResizeObserver(() => measure());
    observer.observe(header);
    observer.observe(scroller ?? document.documentElement);
    this.destroyRef.onDestroy(() => observer.disconnect());
  }
}
