import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  model,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import {
  FormBuilder,
  FormControl,
  ReactiveFormsModule,
  Validators,
} from '@angular/forms';
import { catchError, distinctUntilChanged, firstValueFrom, map, of } from 'rxjs';

import {
  AlertBannerComponent,
  ButtonComponent,
  DianMunicipalitySelectComponent,
  FileUploadDropzoneComponent,
  IconComponent,
  InputComponent,
  ModalComponent,
  SelectorComponent,
  SelectorOption,
  TextareaComponent,
  ToastService,
} from '../../../../../../../shared/components';
import { SupportDocumentAiPanelComponent } from '../../../../../../../shared/components/support-document-assist/support-document-ai-panel.component';
import {
  SupportDocumentGuideComponent,
  missingSummary,
  type SupportDocumentGuideStep,
} from '../../../../../../../shared/components/support-document-assist/support-document-guide.component';
import {
  SUPPORT_SCAN_PLATFORM_PATH,
  pickSupportFile,
  unsavedFilesNotice,
  type SupportDocumentScanOutcome,
} from '../../../../../../../shared/components/support-document-assist/support-document-scan.service';
import type { Decimal } from '@money-kernel/decimal';
import { toDecimal } from '@money-kernel/dian-money';
import { CurrencyPipe } from '../../../../../../../shared/pipes/currency';
import { storeToday } from '../../../../../../../shared/utils/date.util';
import { computeNitDv } from '../../../../../../../shared/utils/nit.util';
import {
  PAYMENT_FORM_CASH,
  PAYMENT_FORM_CREDIT,
  PAYMENT_FORM_OPTIONS,
  PAYMENT_MEANS_OPTIONS,
} from '../../../../../store/invoicing/components/invoice-create/invoice-dian-catalogs';
import { describeApiFailure } from '../../../../../store/invoicing/utils/invoicing-errors.util';
import {
  PlatformWithholdingConcept,
  VendorSupportDocument,
  VendorSupportDocumentItem,
  VendorSupportDocumentPayload,
} from '../../../../subscriptions/interfaces/fiscal-billing.interface';
import { FiscalBillingAdminService } from '../../../../subscriptions/services/fiscal-billing-admin.service';
import { SuperadminFiscalService } from '../../../services/superadmin-fiscal.service';
import { PERSON_TYPE_OPTIONS } from '../../platform-invoicing.constants';
import {
  COLOMBIA,
  COUNTRY_OPTIONS,
  FOREIGN_NIT,
  NIT,
  VAT_RATE_OPTIONS,
  supportLineAmount,
  vendorDocumentTypeOptions,
} from '../../vendor-support-document.constants';

const PLATFORM_TIMEZONE = 'America/Bogota';
const NIT_PATTERN = Validators.pattern(/^[\d.\s]+$/);
/** La DIAN admite letras en el documento de un no residente. */
const FOREIGN_ID_PATTERN = Validators.pattern(/^[A-Za-z\d.\s-]+$/);
const COLOMBIA_POSTAL_PATTERN = Validators.pattern(/^\s*\d{6}\s*$/);

interface WithholdingPreview {
  id: number;
  name: string;
  amount: number;
  /** Base mínima del concepto, solo si la compra no llega a ella. */
  min_base?: number;
}

/**
 * Crea, edita o corrige un documento soporte de Vendix. Los totales de la
 * pantalla son una vista previa: el servidor los vuelve a calcular al guardar.
 */
@Component({
  selector: 'app-vendor-support-document-form-modal',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    ReactiveFormsModule,
    AlertBannerComponent,
    ButtonComponent,
    CurrencyPipe,
    DianMunicipalitySelectComponent,
    FileUploadDropzoneComponent,
    IconComponent,
    InputComponent,
    ModalComponent,
    SelectorComponent,
    SupportDocumentAiPanelComponent,
    SupportDocumentGuideComponent,
    TextareaComponent,
  ],
  templateUrl: './vendor-support-document-form-modal.component.html',
})
export class VendorSupportDocumentFormModalComponent {
  private readonly fb = inject(FormBuilder);
  private readonly fiscal = inject(FiscalBillingAdminService);
  private readonly accounting = inject(SuperadminFiscalService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly isOpen = model<boolean>(false);
  /** Documento a editar o corregir; `null` = nuevo. */
  readonly document = input<VendorSupportDocument | null>(null);
  readonly saved = output<number>();

  readonly personTypeOptions = PERSON_TYPE_OPTIONS;
  readonly countryOptions = COUNTRY_OPTIONS;
  readonly vatOptions = VAT_RATE_OPTIONS;
  readonly paymentFormOptions = PAYMENT_FORM_OPTIONS;
  readonly paymentMeansOptions = PAYMENT_MEANS_OPTIONS;
  readonly today = storeToday(PLATFORM_TIMEZONE);

  readonly saving = signal(false);
  readonly errorMessage = signal<string | null>(null);
  readonly file = signal<File | null>(null);
  /** Archivo leído con IA que también queda como soporte (QUI-1548). */
  readonly scannedFile = signal<File | null>(null);
  readonly scanPath = SUPPORT_SCAN_PLATFORM_PATH;
  private readonly aiPanel = viewChild(SupportDocumentAiPanelComponent);
  /** La IA está leyendo: el formulario espera a que termine o se cancele. */
  readonly reading = computed(() => this.aiPanel()?.scanning() ?? false);
  readonly accountOptions = signal<SelectorOption[]>([]);
  readonly loadingAccounts = signal(false);
  /** `null` mientras no se conocen los vigentes en la fecha de la compra. */
  private readonly concepts = signal<PlatformWithholdingConcept[] | null>(null);
  private readonly withholdingIds = signal<number[]>([]);
  /** Elegir una retención la agrega a la lista y deja el selector vacío. */
  readonly withholdingPick = new FormControl<number | null>(null);

  readonly form = this.fb.nonNullable.group({
    vendor_document_type: [NIT, Validators.required],
    vendor_nit: ['', [Validators.required, NIT_PATTERN]],
    vendor_name: ['', Validators.required],
    vendor_person_type: ['2', Validators.required],
    vendor_country_code: [COLOMBIA, Validators.required],
    vendor_department_name: [''],
    vendor_city_code: this.fb.control<string | null>(null, Validators.required),
    vendor_city_name: [''],
    vendor_address: ['', Validators.required],
    vendor_postal_code: [
      '',
      [Validators.required, COLOMBIA_POSTAL_PATTERN],
    ],
    vendor_email: ['', Validators.email],
    invoice_number: ['', Validators.required],
    issue_date: [this.today, Validators.required],
    items: this.fb.array([this.itemGroup()]),
    tax_rate: [0],
    payment_form: [PAYMENT_FORM_CASH],
    payment_means_code: ['47', Validators.required],
    due_date: [''],
    account_code: ['', Validators.required],
    description: [''],
  });

  // `getRawValue` y no el valor emitido: al corregir hay controles bloqueados.
  private readonly value = toSignal(
    this.form.valueChanges.pipe(map(() => this.form.getRawValue())),
    { initialValue: this.form.getRawValue() },
  );

  readonly correcting = computed(() => {
    const document = this.document();
    return !!document && document.status !== 'pending';
  });
  readonly title = computed(() => {
    if (!this.document()) return 'Nuevo documento soporte';
    return this.correcting()
      ? 'Corregir documento soporte'
      : 'Editar documento soporte';
  });
  readonly isNit = computed(() => this.value().vendor_document_type === NIT);
  readonly inColombia = computed(
    () => this.value().vendor_country_code === COLOMBIA,
  );
  /** La DIAN rechaza a un residente sin código postal (DSAJ08a). */
  readonly postalCodeRequired = computed(
    () => this.isNit() && this.inColombia(),
  );
  readonly documentTypeOptions = computed(() =>
    vendorDocumentTypeOptions(this.inColombia()),
  );
  readonly documentTypeHelp = computed(() =>
    !this.value().vendor_document_type
      ? 'Elige cuál tiene el proveedor.'
      : this.isNit()
      ? 'El del RUT. A un residente la DIAN solo le acepta NIT: en una persona natural es su cédula.'
      : 'Se declara como no residente en Colombia.',
  );
  readonly numberHelp = computed(() => {
    if (!this.isNit()) return 'Letras y números, como en el documento';
    const digit = this.verificationDigit();
    return digit ? `Dígito de verificación: ${digit}` : '';
  });
  readonly onCredit = computed(
    () => this.value().payment_form === PAYMENT_FORM_CREDIT,
  );
  readonly verificationDigit = computed(
    () => computeNitDv(this.value().vendor_nit) ?? '',
  );

  private readonly amounts = computed(() => {
    const { items, tax_rate } = this.value();
    const lines = items.map(supportLineAmount);
    const zero = toDecimal(0);
    return {
      subtotal: lines.reduce((sum, line) => sum.plus(line), zero),
      tax: lines.reduce(
        (sum, line) =>
          sum.plus(line.times(tax_rate).dividedBy(100).toDecimalPlaces(2)),
        zero,
      ),
    };
  });

  /** Retenciones elegidas, con la tarifa vigente en la fecha de la compra. */
  readonly withholdings = computed<WithholdingPreview[]>(() => {
    // Al corregir ya están contabilizadas: se muestran las guardadas.
    if (this.correcting()) {
      return (this.document()?.withholdings ?? []).map((line) => ({
        id: line.concept_id,
        name: line.name ?? 'Retención',
        amount: line.amount,
      }));
    }
    const { subtotal, tax } = this.amounts();
    const concepts = this.concepts();
    return this.withholdingIds().map((id) => {
      const concept = concepts?.find((c) => c.id === id);
      if (!concept) {
        // Guardada pero ya inactiva: se muestra para poder quitarla.
        const saved = this.document()?.withholdings?.find(
          (line) => line.concept_id === id,
        );
        const name = saved?.name ?? 'Retención';
        return {
          id,
          name: concepts ? `${name} (ya no disponible, quítala)` : name,
          amount: saved?.amount ?? 0,
        };
      }
      const base: Decimal =
        concept.withholding_type === 'reteiva' ? tax : subtotal;
      return {
        id,
        name: concept.name,
        amount: base.times(concept.rate).toDecimalPlaces(2).toNumber(),
        // Solo avisa: quien registra la compra decide si la retiene.
        min_base: subtotal.lessThan(concept.min_base ?? 0)
          ? concept.min_base
          : undefined,
      };
    });
  });

  readonly withholdingOptions = computed<SelectorOption[]>(() =>
    (this.concepts() ?? [])
      .filter((concept) => !this.withholdingIds().includes(concept.id))
      .map((concept) => ({
        value: concept.id,
        label: `${concept.name} (${toDecimal(concept.rate).times(100).toDecimalPlaces(2)} %)`,
      })),
  );

  readonly totals = computed(() => {
    const { subtotal, tax } = this.amounts();
    const total = subtotal.plus(tax);
    const payable = this.withholdings().reduce(
      (rest, line) => rest.minus(line.amount),
      total,
    );
    return {
      subtotal: subtotal.toNumber(),
      tax: tax.toNumber(),
      total: total.toNumber(),
      payable: payable.toNumber(),
    };
  });

  /** Lo que falta en cada paso, en vivo (QUI-1548). */
  readonly guideSteps = computed<SupportDocumentGuideStep[]>(() => {
    const v = this.value();
    const local = v.vendor_country_code === COLOMBIA;
    const vendor: string[] = [];
    if (!v.vendor_document_type) vendor.push('el tipo de documento');
    if (!v.vendor_nit.trim()) vendor.push('el número de documento');
    if (!v.vendor_name.trim()) vendor.push('el nombre');
    if (local ? !v.vendor_city_code : !v.vendor_city_name.trim()) {
      vendor.push('la ciudad');
    }
    if (!v.vendor_address.trim()) vendor.push('la dirección');
    if (this.postalCodeRequired() && !v.vendor_postal_code.trim()) {
      vendor.push('el código postal');
    }

    const purchase: string[] = [];
    if (!v.invoice_number.trim()) purchase.push('la referencia');
    if (!v.issue_date) purchase.push('la fecha');
    if (v.items.some((item) => !item.description.trim())) {
      purchase.push('la descripción');
    }
    if (v.items.some((item) => !(Number(item.quantity) > 0))) {
      purchase.push('la cantidad');
    }
    if (v.items.some((item) => !(Number(item.unit_price) > 0))) {
      purchase.push('el valor unitario');
    }

    const payment: string[] = [];
    if (!v.account_code) payment.push('la cuenta contable');
    if (!v.payment_means_code) payment.push('el medio de pago');
    if (v.payment_form === PAYMENT_FORM_CREDIT && !v.due_date) {
      payment.push('la fecha de vencimiento');
    }
    return [
      { title: 'Proveedor', missing: vendor },
      { title: 'Compra', missing: purchase },
      { title: 'Pago y contabilidad', missing: payment },
    ];
  });
  readonly missingHint = computed(() => missingSummary(this.guideSteps()));

  get items() {
    return this.form.controls.items;
  }

  constructor() {
    const { controls } = this.form;
    controls.vendor_country_code.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((country) => this.applyCountry(country));
    controls.vendor_document_type.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((type) => {
        controls.vendor_nit.setValidators([
          Validators.required,
          type === NIT ? NIT_PATTERN : FOREIGN_ID_PATTERN,
        ]);
        controls.vendor_nit.updateValueAndValidity();
        this.applyPostalCodeRule();
      });
    controls.payment_form.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((form) => {
        controls.due_date.setValidators(
          form === PAYMENT_FORM_CREDIT ? Validators.required : null,
        );
        controls.due_date.updateValueAndValidity();
      });
    this.withholdingPick.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((id) => {
        if (id == null) return;
        this.withholdingIds.update((ids) => [...ids, Number(id)]);
        this.withholdingPick.setValue(null);
      });
    // La tarifa oficial depende de la fecha de la compra.
    controls.issue_date.valueChanges
      .pipe(distinctUntilChanged(), takeUntilDestroyed(this.destroyRef))
      .subscribe((date) => {
        if (this.isOpen()) this.loadConcepts(date);
      });

    effect(() => {
      if (!this.isOpen()) return;
      const document = this.document();
      untracked(() => this.open(document));
    });
  }

  addItem(): void {
    this.items.push(this.itemGroup());
  }

  removeWithholding(id: number): void {
    this.withholdingIds.update((ids) => ids.filter((other) => other !== id));
  }

  /** Vuelca la propuesta de la IA; se guarda pendiente, como siempre. */
  onScanned(outcome: SupportDocumentScanOutcome): void {
    const { result } = outcome;
    this.attachScannedFile(outcome);
    if (!result.readable) return;
    const { vendor, document, account, lines } = result;
    this.errorMessage.set(null);
    this.items.clear({ emitEvent: false });
    for (const line of lines.length ? lines : [null]) {
      const group = this.itemGroup();
      if (line) {
        group.patchValue({
          description: line.description ?? '',
          quantity: line.quantity,
          unit_price: line.unit_price,
        });
      }
      this.items.push(group, { emitEvent: false });
    }
    // El país primero: cambiarlo ajusta la ciudad y el tipo de documento.
    this.form.controls.vendor_country_code.setValue(COLOMBIA);
    this.form.patchValue({
      // Sin un tipo que la DIAN acepte se pide, no se supone NIT.
      vendor_document_type:
        vendor.document_type === FOREIGN_NIT
          ? ''
          : (vendor.document_type ?? (vendor.document_number ? '' : NIT)),
      vendor_nit: vendor.document_number ?? '',
      vendor_name: vendor.name ?? '',
      vendor_person_type: vendor.person_type === 'JURIDICA' ? '1' : '2',
      vendor_city_code: vendor.municipality_code,
      vendor_address: vendor.address ?? '',
      vendor_postal_code: vendor.postal_code ?? '',
      vendor_email: vendor.email ?? '',
      invoice_number: document.reference ?? '',
      issue_date: document.issue_date ?? '',
      // El servidor entrega conceptos de una sola tarifa.
      tax_rate: lines[0]?.tax_rate ?? 0,
      payment_form: document.payment_form ?? PAYMENT_FORM_CASH,
      due_date: document.due_date ?? '',
      account_code: account?.code ?? '',
    });
  }

  private attachScannedFile(outcome: SupportDocumentScanOutcome): void {
    const { files } = outcome;
    const pdf = pickSupportFile(files, (file) => file.type === 'application/pdf');
    const notice = unsavedFilesNotice(outcome, pdf);
    if (notice) this.toast.warning(notice);
    // Una lectura nueva reemplaza el archivo de la anterior, no el elegido a mano.
    if (pdf || this.scannedFile()) {
      this.scannedFile.set(pdf);
      this.file.set(pdf);
    }
    if (files.length && !pdf) {
      this.toast.warning(
        'Leímos la foto, pero aquí el soporte se adjunta en PDF. Adjúntalo abajo.',
      );
    }
  }

  removeScannedFile(): void {
    this.scannedFile.set(null);
    this.file.set(null);
  }

  onFile(file: File): void {
    if (file.type === 'application/pdf') {
      this.file.set(file);
      return;
    }
    this.file.set(null);
    this.toast.error('El adjunto debe ser un PDF.');
  }

  async submit(): Promise<void> {
    if (this.saving() || this.reading()) return;
    if (this.form.invalid) {
      this.form.markAllAsTouched();
      this.errorMessage.set(
        this.missingHint() || 'Revisa los campos marcados en rojo.',
      );
      return;
    }
    this.saving.set(true);
    this.errorMessage.set(null);
    try {
      const saved = await firstValueFrom(
        this.fiscal.saveVendorSupportDocument(
          this.payload(),
          this.document()?.id ?? null,
        ),
      );
      const file = this.file();
      if (file) {
        // El documento ya quedó guardado: un PDF que falla no lo deshace.
        try {
          await firstValueFrom(
            this.fiscal.uploadVendorSupportDocumentPdf(saved.id, file),
          );
        } catch {
          this.toast.warning(
            'El documento quedó guardado, pero el PDF no se pudo adjuntar.',
          );
        }
      }
      this.isOpen.set(false);
      this.saved.emit(saved.id);
    } catch (error) {
      this.errorMessage.set(describeApiFailure(error).message);
    } finally {
      this.saving.set(false);
    }
  }

  private itemGroup(item?: VendorSupportDocumentItem) {
    return this.fb.group({
      description: this.fb.nonNullable.control(
        item?.description ?? '',
        Validators.required,
      ),
      quantity: this.fb.control<number | null>(item?.quantity ?? 1, [
        Validators.required,
        Validators.min(0.0001),
      ]),
      unit_price: this.fb.control<number | null>(item?.unit_price ?? null, [
        Validators.required,
        Validators.min(0.01),
      ]),
    });
  }

  private open(document: VendorSupportDocument | null): void {
    this.errorMessage.set(null);
    this.file.set(null);
    this.scannedFile.set(null);
    this.items.clear({ emitEvent: false });
    for (const item of this.itemsOf(document)) {
      this.items.push(this.itemGroup(item), { emitEvent: false });
    }
    const issue_date = document?.issue_date.slice(0, 10) ?? this.today;
    this.form.enable({ emitEvent: false });
    this.form.reset({
      ...(document && {
        vendor_document_type: document.vendor_document_type ?? NIT,
        vendor_nit: document.vendor_nit,
        vendor_name: document.vendor_name,
        vendor_person_type: document.vendor_person_type ?? '2',
        vendor_country_code: document.vendor_country_code ?? COLOMBIA,
        vendor_department_name: document.vendor_department_name ?? '',
        vendor_city_code: document.vendor_city_code,
        vendor_city_name: document.vendor_city_name ?? '',
        vendor_address: document.vendor_address ?? '',
        vendor_postal_code: document.vendor_postal_code ?? '',
        vendor_email: document.vendor_email ?? '',
        invoice_number: document.invoice_number,
        tax_rate: this.taxRateOf(document),
        payment_form: document.payment_form ?? PAYMENT_FORM_CASH,
        payment_means_code: document.payment_means_code ?? '47',
        due_date: document.due_date?.slice(0, 10) ?? '',
        account_code: document.account_code,
        description: document.description ?? '',
      }),
      issue_date,
      items: this.items.getRawValue(),
    });
    this.withholdingIds.set(
      (document?.withholdings ?? []).map((line) => line.concept_id),
    );
    if (this.correcting()) this.lockPostedValues();
    this.loadAccounts();
    this.loadConcepts(issue_date);
  }

  /** Lo que ya está en la contabilidad no se corrige aquí. */
  private lockPostedValues(): void {
    for (const item of this.items.controls) {
      item.controls.quantity.disable();
      item.controls.unit_price.disable();
    }
    this.form.controls.tax_rate.disable();
    this.form.controls.account_code.disable();
  }

  private itemsOf(
    document: VendorSupportDocument | null,
  ): Array<VendorSupportDocumentItem | undefined> {
    if (document?.items?.length) return document.items;
    if (!document) return [undefined];
    // Documentos anteriores: solo tenían el valor total de la compra.
    return [
      {
        description: document.description ?? '',
        quantity: 1,
        unit_price: Number(document.subtotal ?? document.total),
      },
    ];
  }

  private taxRateOf(document: VendorSupportDocument): number {
    if (document.tax_rate != null) return Number(document.tax_rate);
    const percent =
      (Number(document.tax_amount ?? 0) /
        (Number(document.subtotal ?? document.total) || 1)) *
      100;
    return [5, 19].find((rate) => Math.abs(rate - percent) < 0.5) ?? 0;
  }

  private applyCountry(country: string): void {
    const {
      vendor_city_code: municipality,
      vendor_city_name: city,
      vendor_document_type: type,
    } = this.form.controls;
    const local = country === COLOMBIA;
    municipality.setValidators(local ? Validators.required : null);
    municipality.updateValueAndValidity();
    city.setValidators(local ? null : Validators.required);
    city.updateValueAndValidity();
    if (!local && type.value === NIT) type.setValue(FOREIGN_NIT);
    if (local && type.value === FOREIGN_NIT) type.setValue(NIT);
    this.applyPostalCodeRule();
  }

  private applyPostalCodeRule(): void {
    const {
      vendor_postal_code: postal_code,
      vendor_country_code: country,
      vendor_document_type: type,
    } = this.form.controls;
    const local = country.value === COLOMBIA;
    postal_code.setValidators([
      ...(local ? [COLOMBIA_POSTAL_PATTERN] : []),
      ...(local && type.value === NIT ? [Validators.required] : []),
    ]);
    postal_code.updateValueAndValidity();
  }

  private loadAccounts(): void {
    if (this.accountOptions().length || this.loadingAccounts()) return;
    this.loadingAccounts.set(true);
    this.accounting
      .getSupportDocumentAccounts()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (accounts) => {
          this.accountOptions.set(
            accounts.map((account) => ({
              value: account.code,
              label: `${account.code} · ${account.name}`,
            })),
          );
          this.loadingAccounts.set(false);
        },
        error: () => {
          this.loadingAccounts.set(false);
          this.errorMessage.set('No se pudieron cargar las cuentas contables.');
        },
      });
  }

  private loadConcepts(date: string): void {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
    this.fiscal
      .listWithholdingConcepts(date)
      .pipe(
        catchError(() => of(null)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((concepts) => {
        // Una respuesta vieja no pisa las tarifas de la fecha actual.
        if (concepts && this.form.controls.issue_date.value === date) {
          this.concepts.set(concepts);
        }
      });
  }

  private payload(): VendorSupportDocumentPayload {
    const v = this.form.getRawValue();
    const local = v.vendor_country_code === COLOMBIA;
    const optional = (value: string) => value.trim() || null;
    return {
      vendor_document_type: v.vendor_document_type,
      vendor_nit:
        v.vendor_document_type === NIT
          ? v.vendor_nit.replace(/\D/g, '')
          : v.vendor_nit.replace(/[^A-Za-z\d]/g, '').toUpperCase(),
      vendor_nit_dv:
        v.vendor_document_type === NIT ? this.verificationDigit() : null,
      vendor_name: v.vendor_name.trim(),
      vendor_person_type: v.vendor_person_type,
      vendor_country_code: v.vendor_country_code,
      vendor_city_code: local ? v.vendor_city_code : null,
      vendor_department_name: local ? null : optional(v.vendor_department_name),
      vendor_city_name: local ? null : optional(v.vendor_city_name),
      vendor_address: v.vendor_address.trim(),
      vendor_postal_code: optional(v.vendor_postal_code),
      vendor_email: optional(v.vendor_email),
      invoice_number: v.invoice_number.trim(),
      issue_date: v.issue_date,
      items: v.items.map((item) => ({
        description: item.description.trim(),
        quantity: Number(item.quantity),
        unit_price: Number(item.unit_price),
      })),
      tax_rate: Number(v.tax_rate),
      withholding_concept_ids: this.withholdingIds(),
      payment_form: v.payment_form,
      payment_means_code: v.payment_means_code,
      due_date: v.payment_form === PAYMENT_FORM_CREDIT ? v.due_date : null,
      account_code: v.account_code,
      description: optional(v.description),
    };
  }
}
