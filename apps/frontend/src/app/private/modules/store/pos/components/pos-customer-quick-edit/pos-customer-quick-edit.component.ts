import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { FormControl, FormGroup, ReactiveFormsModule } from '@angular/forms';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { Subscription, of } from 'rxjs';
import { finalize, map, startWith, switchMap } from 'rxjs/operators';

import {
  AddressFormFieldsComponent,
  ButtonComponent,
  DocumentIdentityFieldsComponent,
  IconComponent,
  InputComponent,
  SelectorComponent,
  SpinnerComponent,
  ToggleComponent,
  type AddressPayload,
  type DocumentIdentityValue,
  type SelectorOption,
} from '../../../../../../shared/components';
import {
  TAX_REGIMES,
  getTaxRegimeLabel,
} from '../../../../../../shared/constants/tax-regime.constants';
import { CustomersService } from '../../../customers/services/customers.service';
import type {
  PersonType,
  PosCustomer,
  PosCustomerAddress,
  TaxRegime,
} from '../../models/customer.model';
import { PosCustomerService } from '../../services/pos-customer.service';
import {
  addressPayloadFrom,
  billingAddressFromSaved,
  buildQuickEditPayload,
  quickEditAddressErrorMessage,
  quickEditBillingAddressDto,
  quickEditErrorMessage,
  quickEditErrors,
  quickEditValueFrom,
  quickEditVerificationDigit,
  type CustomerQuickEditErrors,
  type CustomerQuickEditValue,
} from '../../utils/customer-quick-edit.util';

interface QuickEditFormControls {
  person_type: FormControl<PersonType | ''>;
  first_name: FormControl<string>;
  last_name: FormControl<string>;
  legal_name: FormControl<string>;
  identity: FormControl<DocumentIdentityValue>;
  email: FormControl<string>;
  phone: FormControl<string>;
  tax_regime: FormControl<TaxRegime | ''>;
  is_withholding_agent: FormControl<boolean>;
}

/**
 * QUI-1255 — Edición rápida inline del cliente dentro del checkout del POS.
 *
 * Muestra arriba los datos principales (nombre o razón social, tipo y número de
 * documento, correo, teléfono) y debajo dos desplegables opcionales plegados:
 * «Datos fiscales» (tipo de persona, régimen tributario, agente retenedor) y
 * «Dirección de facturación» (reutilizando `app-address-form-fields` con
 * `type='billing'`). Al guardar persiste vía `PATCH /store/customers/:id/quick-edit`
 * (y `/store/addresses` solo si la dirección cambió) y emite el cliente
 * actualizado para refrescar la venta en curso sin reiniciar el checkout.
 */
@Component({
  selector: 'app-pos-customer-quick-edit',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    ReactiveFormsModule,
    AddressFormFieldsComponent,
    ButtonComponent,
    DocumentIdentityFieldsComponent,
    IconComponent,
    InputComponent,
    SelectorComponent,
    SpinnerComponent,
    ToggleComponent,
  ],
  templateUrl: './pos-customer-quick-edit.component.html',
  styleUrls: ['./pos-customer-quick-edit.component.scss'],
})
export class PosCustomerQuickEditComponent {
  private static nextId = 0;
  private readonly instanceId = ++PosCustomerQuickEditComponent.nextId;
  /** Ids para `aria-labelledby`/`aria-describedby`/`aria-controls` (únicos por instancia). */
  readonly titleId = `pos-quick-edit-title-${this.instanceId}`;
  readonly subtitleId = `pos-quick-edit-subtitle-${this.instanceId}`;
  readonly fiscalPanelId = `pos-quick-edit-fiscal-${this.instanceId}`;
  readonly billingAddressPanelId = `pos-quick-edit-billing-address-${this.instanceId}`;

  private readonly posCustomerService = inject(PosCustomerService);
  private readonly customersService = inject(CustomersService);
  private readonly destroyRef = inject(DestroyRef);

  readonly customer = input.required<PosCustomer>();
  /**
   * Sin `store:addresses:create`/`update` el desplegable «Dirección de
   * facturación» no se muestra: guardar fallaría con 403 después de haber
   * escrito ya los datos principales.
   */
  readonly canEditBillingAddress = input<boolean>(true);
  /** Todo quedó guardado: el padre refresca la venta y cierra la edición. */
  readonly saved = output<PosCustomer>();
  /**
   * Los datos principales ya están en la base pero la dirección falló: el
   * padre refresca la venta (retención, titular, envío) sin cerrar la edición,
   * para que el carrito nunca quede con datos que la base ya no tiene.
   */
  readonly partiallySaved = output<PosCustomer>();
  readonly cancelled = output<void>();

  readonly personTypeOptions: SelectorOption[] = [
    { value: '', label: 'Sin especificar' },
    { value: 'NATURAL', label: 'Persona natural' },
    { value: 'JURIDICA', label: 'Persona jurídica' },
  ];

  readonly taxRegimeOptions: SelectorOption[] = [
    { value: '', label: 'Sin declarar' },
    ...TAX_REGIMES.map((opt) => ({ value: opt.value, label: opt.label })),
  ];

  readonly form = new FormGroup<QuickEditFormControls>({
    person_type: new FormControl<PersonType | ''>('', { nonNullable: true }),
    first_name: new FormControl('', { nonNullable: true }),
    last_name: new FormControl('', { nonNullable: true }),
    legal_name: new FormControl('', { nonNullable: true }),
    identity: new FormControl<DocumentIdentityValue>(
      { documentType: '', documentNumber: '' },
      { nonNullable: true },
    ),
    email: new FormControl('', { nonNullable: true }),
    phone: new FormControl('', { nonNullable: true }),
    tax_regime: new FormControl<TaxRegime | ''>('', { nonNullable: true }),
    is_withholding_agent: new FormControl(false, { nonNullable: true }),
  });

  private readonly formValue = toSignal(
    this.form.valueChanges.pipe(startWith(this.form.getRawValue())),
    { initialValue: this.form.getRawValue() },
  );

  /** Snapshot base usado para calcular el diff del PATCH y las validaciones. */
  private readonly baselineCustomer = signal<PosCustomer | null>(null);

  /** Desplegables opcionales: ambos cerrados por defecto para mantener el formulario compacto. */
  readonly fiscalOpen = signal(false);
  readonly billingAddressOpen = signal(false);
  /** Monta `app-address-form-fields` solo cuando el cajero abre el desplegable (evita llamadas DANE innecesarias). */
  readonly billingAddressMounted = signal(false);

  readonly loadingFullProfile = signal(false);
  /** Falló `GET /store/customers/:id`: no se sabe si ya hay dirección de facturación. */
  readonly profileLoadFailed = signal(false);
  private profileRequest?: Subscription;
  readonly saving = signal(false);
  readonly submitted = signal(false);
  readonly submitError = signal<string | null>(null);

  /** Dirección fiscal guardada en DB (llega desde `GET /store/customers/:id`). */
  readonly existingBillingAddress = signal<PosCustomerAddress | null>(null);
  readonly initialBillingAddress = computed<AddressPayload | null>(() =>
    addressPayloadFrom(this.existingBillingAddress()),
  );
  readonly currentBillingAddress = signal<AddressPayload | null>(null);
  /**
   * El formulario de dirección solo se ofrece cuando se sabe qué hay guardado.
   * La fila `type='billing'` llega únicamente con la ficha completa: escribir
   * una dirección mientras carga, o con la carga fallida, haría un
   * `POST /store/addresses` y dejaría dos direcciones fiscales al cliente.
   */
  readonly billingAddressReady = computed<boolean>(
    () =>
      !this.loadingFullProfile() &&
      (!this.profileLoadFailed() || !!this.existingBillingAddress()?.id),
  );
  /**
   * La dirección cuenta como editada solo si el cajero tocó sus campos. Al
   * montarse, `app-address-form-fields` emite la dirección hidratada y, en una
   * dirección antigua sin `municipality_code`, la normalizada por DANE (código,
   * ciudad y departamento oficiales): eso llega con su formulario `pristine` y
   * no debe disparar un PATCH de `/store/addresses` que nadie pidió (mismo
   * criterio que `pos-shipping-step.onAddressChange`).
   */
  readonly billingAddressEdited = signal(false);
  private readonly billingAddressFields =
    viewChild<AddressFormFieldsComponent>('billingAddressFields');
  readonly billingAddressValid = signal(false);
  readonly addressShowErrors = signal(false);

  readonly isJuridica = computed<boolean>(
    () => (this.formValue().person_type ?? '') === 'JURIDICA',
  );

  readonly computedDv = computed<string | null>(() => {
    const id = this.formValue().identity;
    return id ? quickEditVerificationDigit(id) : null;
  });

  readonly fieldErrors = computed(() => {
    const base = this.baselineCustomer() ?? this.customer();
    return quickEditErrors(base, this.currentFormValue());
  });

  /** Resumen compacto en la cabecera del desplegable «Datos fiscales». */
  readonly fiscalSummary = computed<string>(() => {
    const v = this.currentFormValue();
    const parts: string[] = [];
    if (v.person_type === 'JURIDICA') parts.push('Jurídica');
    else if (v.person_type === 'NATURAL') parts.push('Natural');
    if (v.tax_regime) parts.push(getTaxRegimeLabel(v.tax_regime));
    if (v.is_withholding_agent) parts.push('Agente retenedor');
    return parts.join(' · ') || 'Opcional';
  });

  /** Resumen compacto en la cabecera del desplegable «Dirección de facturación». */
  readonly billingAddressSummary = computed<string>(() => {
    const draft = this.billingAddressMounted()
      ? this.currentBillingAddress()
      : null;
    const addr = draft?.address_line1?.trim()
      ? draft
      : this.initialBillingAddress();
    if (!addr?.address_line1?.trim()) {
      return this.profileLoadFailed() ? 'No se pudo cargar' : 'Opcional';
    }
    return [addr.address_line1.trim(), addr.city?.trim()]
      .filter(Boolean)
      .join(', ');
  });

  readonly billingAddressChanged = computed<boolean>(() => {
    if (
      !this.canEditBillingAddress() ||
      !this.billingAddressReady() ||
      !this.billingAddressMounted() ||
      !this.billingAddressEdited()
    ) {
      return false;
    }
    return !this.billingAddressesEqual(
      this.initialBillingAddress(),
      this.currentBillingAddress(),
    );
  });

  constructor() {
    let hydratedId: number | null = null;
    effect(() => {
      const c = this.customer();
      untracked(() => {
        if (hydratedId === c.id) {
          this.adoptExternalUpdate(c);
          return;
        }
        hydratedId = c.id;
        this.resetForCustomer(c);
        this.hydrateFromServer(c);
      });
    });
  }

  toggleFiscal(): void {
    this.fiscalOpen.update((v) => !v);
  }

  toggleBillingAddress(): void {
    const next = !this.billingAddressOpen();
    this.billingAddressOpen.set(next);
    if (next) this.billingAddressMounted.set(true);
  }

  /** «Reintentar» del aviso de dirección: vuelve a pedir la ficha completa. */
  retryProfileLoad(): void {
    if (this.loadingFullProfile() || this.saving()) return;
    this.hydrateFromServer(this.customer());
  }

  onBillingAddressChange(payload: AddressPayload): void {
    this.currentBillingAddress.set(payload);
    // Sin la vista resuelta todavía solo puede ser la emisión de la hidratación.
    this.billingAddressEdited.set(
      this.billingAddressFields()?.form.dirty === true,
    );
  }

  onBillingAddressValid(valid: boolean): void {
    this.billingAddressValid.set(valid);
    if (valid) this.addressShowErrors.set(false);
  }

  visibleError(
    field: keyof CustomerQuickEditErrors,
  ): string {
    const msg = this.fieldErrors()[field];
    if (!msg) return '';
    if (this.submitted()) return msg;
    const control =
      field === 'document' ? this.form.controls.identity : this.form.controls[field];
    return control.touched || control.dirty ? msg : '';
  }

  onCancel(): void {
    if (this.saving()) return;
    this.cancelled.emit();
  }

  onSubmit(): void {
    if (this.saving()) return;
    this.submitted.set(true);
    this.submitError.set(null);

    const base = this.baselineCustomer() ?? this.customer();
    const value = this.currentFormValue();
    const errors = quickEditErrors(base, value);
    if (Object.keys(errors).length > 0) {
      this.form.markAllAsTouched();
      return;
    }

    const saveAddress = this.billingAddressChanged();
    const billingDraft = this.currentBillingAddress();
    if (saveAddress && (!this.billingAddressValid() || !billingDraft)) {
      this.addressShowErrors.set(true);
      this.billingAddressOpen.set(true);
      return;
    }

    const payload = buildQuickEditPayload(base, value);
    const existingAddress = this.existingBillingAddress();
    let savedCustomer: PosCustomer | null = null;

    this.saving.set(true);
    this.posCustomerService
      .quickEditCustomer(base.id, payload, base)
      .pipe(
        switchMap((updated) => {
          savedCustomer = {
            ...updated,
            billing_address: existingAddress ?? updated.billing_address ?? null,
          };
          if (!saveAddress || !billingDraft) {
            return of(savedCustomer);
          }
          const isNew = !existingAddress?.id;
          const dto = quickEditBillingAddressDto(billingDraft, base.id, isNew);
          const req$ = isNew
            ? this.customersService.createCustomerAddress(dto)
            : this.customersService.updateCustomerAddress(existingAddress.id, dto);
          return req$.pipe(
            map((savedAddr): PosCustomer => {
              const billing = billingAddressFromSaved(savedAddr, billingDraft);
              return {
                ...savedCustomer!,
                billing_address: billing,
              };
            }),
          );
        }),
        finalize(() => this.saving.set(false)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (finalCustomer) => {
          this.existingBillingAddress.set(finalCustomer.billing_address ?? null);
          this.baselineCustomer.set(finalCustomer);
          this.saved.emit(finalCustomer);
        },
        error: (err) => {
          if (savedCustomer) {
            // Los datos principales sí persistieron: la base local pasa a ser
            // lo guardado (reintentar solo guarda la dirección) y la venta en
            // curso se refresca ya, aunque el cajero cancele después.
            this.baselineCustomer.set(savedCustomer);
            this.partiallySaved.emit(savedCustomer);
            this.submitError.set(quickEditAddressErrorMessage(err));
            this.billingAddressOpen.set(true);
            return;
          }
          this.submitError.set(quickEditErrorMessage(err));
        },
      });
  }

  private currentFormValue(): CustomerQuickEditValue {
    const raw = this.formValue();
    return {
      person_type: raw.person_type ?? '',
      first_name: raw.first_name ?? '',
      last_name: raw.last_name ?? '',
      legal_name: raw.legal_name ?? '',
      identity: raw.identity ?? { documentType: '', documentNumber: '' },
      email: raw.email ?? '',
      phone: raw.phone ?? '',
      tax_regime: raw.tax_regime ?? '',
      is_withholding_agent: Boolean(raw.is_withholding_agent),
    };
  }

  private resetForCustomer(c: PosCustomer): void {
    this.baselineCustomer.set(c);
    this.existingBillingAddress.set(c.billing_address ?? null);
    this.currentBillingAddress.set(null);
    this.billingAddressEdited.set(false);
    this.billingAddressValid.set(false);
    this.addressShowErrors.set(false);
    this.fiscalOpen.set(false);
    this.billingAddressOpen.set(false);
    this.billingAddressMounted.set(false);
    this.submitted.set(false);
    this.submitError.set(null);

    const initial = quickEditValueFrom(c);
    this.form.reset(initial, { emitEvent: true });
  }

  private hydrateFromServer(c: PosCustomer): void {
    // Una carga anterior en vuelo no debe apagar el «Cargando…» de esta.
    this.profileRequest?.unsubscribe();
    this.profileLoadFailed.set(false);
    this.loadingFullProfile.set(true);
    this.profileRequest = this.posCustomerService
      .lookupCustomerById(c.id)
      .pipe(
        finalize(() => this.loadingFullProfile.set(false)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((lookup) => {
        if (lookup.status !== 'found') {
          this.profileLoadFailed.set(true);
          return;
        }
        const full = lookup.customer;
        const merged: PosCustomer = {
          ...full,
          addresses: full.addresses?.length ? full.addresses : c.addresses,
          preferred_address_id: c.preferred_address_id,
        };
        this.baselineCustomer.set(merged);
        this.existingBillingAddress.set(merged.billing_address ?? null);

        this.fillUntouchedControls(merged);
      });
  }

  /**
   * El mismo cliente cambió fuera de este formulario: al cerrar el checkout la
   * edición se conserva y el lápiz del carrito edita la misma ficha. Nombre y
   * apellido viajan siempre en el PATCH, así que con la base vieja se repondrían
   * al guardar cualquier otro dato. Solo cuenta una versión más nueva: ni el
   * refresco del guardado parcial propio ni una copia del carrito con menos
   * datos que la ficha completa.
   */
  private adoptExternalUpdate(c: PosCustomer): void {
    const base = this.baselineCustomer();
    const stamp = (x: PosCustomer): number => new Date(x.updated_at ?? 0).getTime() || 0;
    if (!base || stamp(c) <= stamp(base)) return;
    this.baselineCustomer.set({ ...c, billing_address: this.existingBillingAddress() });
    this.fillUntouchedControls(c);
  }

  /** Completa solo los controles que el cajero aún no tocó. */
  private fillUntouchedControls(source: PosCustomer): void {
    const fresh = quickEditValueFrom(source);
    const controls = this.form.controls;
    if (!controls.person_type.dirty) {
      controls.person_type.setValue(fresh.person_type);
    }
    if (!controls.first_name.dirty) {
      controls.first_name.setValue(fresh.first_name);
    }
    if (!controls.last_name.dirty) {
      controls.last_name.setValue(fresh.last_name);
    }
    if (!controls.legal_name.dirty) {
      controls.legal_name.setValue(fresh.legal_name);
    }
    if (!controls.identity.dirty) {
      controls.identity.setValue(fresh.identity);
    }
    if (!controls.email.dirty) {
      controls.email.setValue(fresh.email);
    }
    if (!controls.phone.dirty) {
      controls.phone.setValue(fresh.phone);
    }
    if (!controls.tax_regime.dirty) {
      controls.tax_regime.setValue(fresh.tax_regime);
    }
    if (!controls.is_withholding_agent.dirty) {
      controls.is_withholding_agent.setValue(fresh.is_withholding_agent);
    }
  }

  private billingAddressesEqual(
    a: AddressPayload | null,
    b: AddressPayload | null,
  ): boolean {
    const norm = (s: string | null | undefined) => (s ?? '').trim();
    const isEmpty = (p: AddressPayload | null) =>
      !p ||
      (!norm(p.address_line1) &&
        !norm(p.address_line2) &&
        !norm(p.city) &&
        !norm(p.state_province) &&
        !norm(p.postal_code));
    if (isEmpty(a) && isEmpty(b)) return true;
    if (!a || !b) return false;
    return (
      norm(a.address_line1) === norm(b.address_line1) &&
      norm(a.address_line2) === norm(b.address_line2) &&
      norm(a.city) === norm(b.city) &&
      norm(a.state_province) === norm(b.state_province) &&
      norm(a.country_code || 'CO') === norm(b.country_code || 'CO') &&
      norm(a.postal_code) === norm(b.postal_code) &&
      norm(a.municipality_code) === norm(b.municipality_code)
    );
  }
}
