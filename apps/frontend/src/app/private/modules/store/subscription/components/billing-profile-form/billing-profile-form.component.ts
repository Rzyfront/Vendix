import { Component, DestroyRef, OnInit, computed, inject, input, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';

import {
  AddressFormFieldsComponent,
  AddressPayload,
} from '../../../../../../shared/components/address-form-fields/address-form-fields.component';
import { ButtonComponent } from '../../../../../../shared/components/index';
import { computeNitDv } from '../../../../../../shared/utils/nit.util';
import { BillingProfile, StoreSubscriptionService } from '../../services/store-subscription.service';
import {
  BILLING_DOCUMENT_TYPE_CC,
  BILLING_DOCUMENT_TYPE_NIT,
  BILLING_PERSON_COMPANY,
  BILLING_PERSON_NATURAL,
  billingDocumentNumber,
  billingEmailProblem,
  billingLegalNameProblem,
  billingTaxIdProblem,
} from '../../utils/billing-identity.rules';

type Problems = Record<'legalName' | 'taxId' | 'email' | 'address', string | null>;
type SavedAddress = {
  [K in keyof BillingProfile['address']]?: BillingProfile['address'][K] | null;
};
type SavedProfile = Partial<Omit<BillingProfile, 'address'>> & { address?: SavedAddress | null };

let nextFormId = 0;

/**
 * QUI-1502 — the billing data a purchase needs for its invoice, starting from
 * what is on file. Whoever mounts it calls `submit()` when the person pays: it
 * answers the data, or marks what is missing. Nothing is saved from here.
 */
@Component({
  selector: 'app-billing-profile-form',
  standalone: true,
  imports: [AddressFormFieldsComponent, ButtonComponent, RouterLink],
  template: `
    @if (loading()) {
      <p class="py-6 text-center text-sm text-text-secondary" role="status">
        Cargando tus datos de facturación…
      </p>
    } @else if (loadFailed()) {
      <div class="flex flex-col items-center gap-3 py-4 text-center">
        <p class="text-sm text-text-secondary" role="alert">
          No pudimos cargar tus datos de facturación.
        </p>
        <app-button variant="outline" size="sm" (clicked)="load()">Reintentar</app-button>
      </div>
    } @else if (locked()) {
      <p class="text-sm text-text-primary">
        Tus datos fiscales se administran en el módulo Fiscal y les falta información.
        Complétalos allí y vuelve a recargar.
        <a routerLink="/admin/fiscal" class="font-medium text-primary hover:underline">
          Ir a Fiscal
        </a>
      </p>
    } @else {
      <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label class="flex flex-col gap-1 sm:col-span-2">
          <span class="text-xs font-medium text-text-secondary">Tipo de persona</span>
          <select [value]="personType()" (change)="changePerson($event)" [class]="fieldClass(false)">
            <option value="1">Persona Jurídica (Empresa)</option>
            <option value="2">Persona Natural</option>
          </select>
        </label>

        <div class="flex flex-col gap-1 sm:col-span-2">
          <label class="flex flex-col gap-1">
            <span class="text-xs font-medium text-text-secondary">
              {{ isCompany() ? 'Razón social' : 'Nombre completo' }} *
            </span>
            <input
              type="text"
              name="legal_name"
              [value]="legalName()"
              (input)="legalName.set(valueOf($event))"
              aria-required="true"
              [attr.aria-invalid]="errors().legalName ? 'true' : null"
              [attr.aria-describedby]="errors().legalName ? id + '-name' : null"
              [class]="fieldClass(!!errors().legalName)"
            />
          </label>
          @if (errors().legalName; as error) {
            <p [id]="id + '-name'" class="text-xs font-medium text-[var(--color-destructive)]">{{ error }}</p>
          }
        </div>

        @if (!isCompany()) {
          <label class="flex flex-col gap-1">
            <span class="text-xs font-medium text-text-secondary">Tipo de documento</span>
            <select
              [value]="documentType()"
              (change)="documentType.set(valueOf($event))"
              [class]="fieldClass(false)"
            >
              <option value="13">Cédula de ciudadanía</option>
              <option value="22">Cédula de extranjería</option>
              <option value="41">Pasaporte</option>
              <option value="31">NIT</option>
            </select>
          </label>
        }

        <div class="flex flex-col gap-1">
          <label class="flex flex-col gap-1">
            <span class="text-xs font-medium text-text-secondary">
              {{ isNit() ? 'NIT' : 'Número de documento' }} *
            </span>
            <input
              type="text"
              name="tax_id"
              [value]="taxId()"
              (input)="setTaxId($event)"
              aria-required="true"
              [attr.aria-invalid]="errors().taxId ? 'true' : null"
              [attr.aria-describedby]="errors().taxId ? id + '-tax' : null"
              [class]="fieldClass(!!errors().taxId)"
            />
          </label>
          @if (errors().taxId; as error) {
            <p [id]="id + '-tax'" class="text-xs font-medium text-[var(--color-destructive)]">{{ error }}</p>
          }
        </div>

        @if (isNit()) {
          <label class="flex flex-col gap-1" [class.sm:col-span-2]="!isCompany()">
            <span class="text-xs font-medium text-text-secondary">Dígito de verificación</span>
            <input
              type="text"
              [value]="verificationDigit()"
              disabled
              class="w-full cursor-not-allowed rounded-lg border border-border bg-gray-50 px-3 py-2 text-sm text-text-secondary"
            />
          </label>
        }

        <div class="flex flex-col gap-1 sm:col-span-2">
          <label class="flex flex-col gap-1">
            <span class="text-xs font-medium text-text-secondary">Correo de facturación *</span>
            <input
              type="email"
              name="email"
              [value]="email()"
              (input)="email.set(valueOf($event))"
              placeholder="facturacion@empresa.com"
              aria-required="true"
              [attr.aria-invalid]="errors().email ? 'true' : null"
              [attr.aria-describedby]="errors().email ? id + '-email' : null"
              [class]="fieldClass(!!errors().email)"
            />
          </label>
          @if (errors().email; as error) {
            <p [id]="id + '-email'" class="text-xs font-medium text-[var(--color-destructive)]">{{ error }}</p>
          }
        </div>
      </div>

      <div class="flex flex-col gap-2 pt-3">
        <p class="text-xs font-medium text-text-secondary">Dirección fiscal</p>
        <app-address-form-fields
          [initialAddress]="initialAddress()"
          [showErrors]="errorsShown()"
          [showPhone]="false"
          (addressChange)="address.set($event)"
        ></app-address-form-fields>
        @if (errors().address; as error) {
          <p class="text-xs font-medium text-[var(--color-destructive)]" role="alert">{{ error }}</p>
        }
      </div>
    }
  `,
  styles: [':host { display: block; }'],
})
export class BillingProfileFormComponent implements OnInit {
  private readonly subscriptions = inject(StoreSubscriptionService);
  private readonly destroyRef = inject(DestroyRef);

  /** What the person already typed, when the form is shown again. */
  readonly draft = input<BillingProfile | null>(null);

  readonly loading = signal(false);
  readonly loadFailed = signal(false);
  /** The store invoices by itself: its fiscal module owns this data. */
  readonly locked = signal(false);
  readonly ready = computed(() => !this.loading() && !this.loadFailed() && !this.locked());

  readonly personType = signal<string>(BILLING_PERSON_COMPANY);
  readonly documentType = signal<string>(BILLING_DOCUMENT_TYPE_NIT);
  readonly legalName = signal('');
  readonly email = signal('');
  /** Each one keeps its number: a NIT never turns into an ID card. */
  private readonly nit = signal('');
  private readonly personalId = signal('');
  /** Not asked here: what is on file stays. '49': not responsible for VAT. */
  private taxRegime = '49';
  readonly address = signal<AddressPayload | null>(null);
  readonly initialAddress = signal<AddressPayload | null>(null);
  readonly errorsShown = signal(false);
  readonly id = `billing-profile-${++nextFormId}`;

  readonly isCompany = computed(() => this.personType() === BILLING_PERSON_COMPANY);
  readonly isNit = computed(() => this.documentType() === BILLING_DOCUMENT_TYPE_NIT);
  readonly taxId = computed(() => (this.isNit() ? this.nit() : this.personalId()));
  readonly verificationDigit = computed(
    () => computeNitDv(billingDocumentNumber(this.documentType(), this.taxId())) ?? '—',
  );

  private readonly problems = computed<Problems>(() => {
    const address = this.address();
    const located =
      (address?.city ?? '').trim().length >= 2 &&
      /^\d{5}$/.test((address?.municipality_code ?? '').trim());
    return {
      legalName: billingLegalNameProblem(this.isCompany(), this.legalName()),
      taxId: billingTaxIdProblem(this.documentType(), this.isCompany(), this.taxId()),
      email: this.email().trim()
        ? billingEmailProblem(this.email())
        : 'El correo es obligatorio: ahí te llega la factura',
      address:
        (address?.address_line1 ?? '').trim().length < 3 || !located
          ? 'Completa la dirección, el departamento y el municipio'
          : null,
    };
  });
  /** Nothing starts in red: it shows after trying to pay. */
  readonly errors = computed<Partial<Problems>>(() =>
    this.errorsShown() ? this.problems() : {},
  );

  ngOnInit(): void {
    const draft = this.draft();
    if (draft) this.fill(draft);
    else this.load();
  }

  load(): void {
    this.loading.set(true);
    this.loadFailed.set(false);
    this.subscriptions
      .getBillingProfile()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ profile, locked }) => {
          this.locked.set(locked);
          this.fill(profile);
          this.loading.set(false);
        },
        error: () => {
          this.loading.set(false);
          this.loadFailed.set(true);
        },
      });
  }

  /** The data to send, or `null` after marking what is missing. */
  submit(): BillingProfile | null {
    if (!this.ready()) return null;
    this.errorsShown.set(true);
    const address = this.address();
    if (!address || Object.values(this.problems()).some(Boolean)) return null;
    return {
      legal_name: this.legalName().trim(),
      tax_id: billingDocumentNumber(this.documentType(), this.taxId()),
      document_type: this.documentType(),
      person_type: this.personType(),
      tax_regime: this.taxRegime,
      email: this.email().trim(),
      address: {
        address_line1: (address.address_line1 ?? '').trim(),
        address_line2: address.address_line2?.trim() || undefined,
        city: (address.city ?? '').trim(),
        state_province: address.state_province?.trim() || undefined,
        municipality_code: (address.municipality_code ?? '').trim(),
        country_code: address.country_code?.trim().toUpperCase() || 'CO',
        postal_code: address.postal_code?.trim() || undefined,
      },
    };
  }

  changePerson(event: Event): void {
    const next = this.valueOf(event);
    this.personType.set(next);
    // A company only has a NIT; a person keeps the NIT already typed, if any.
    if (next === BILLING_PERSON_COMPANY) this.documentType.set(BILLING_DOCUMENT_TYPE_NIT);
    else if (this.personalId().trim() || !this.nit().trim()) {
      this.documentType.set(BILLING_DOCUMENT_TYPE_CC);
    }
    this.errorsShown.set(false);
  }

  setTaxId(event: Event): void {
    (this.isNit() ? this.nit : this.personalId).set(this.valueOf(event));
  }

  valueOf(event: Event): string {
    return (event.target as HTMLInputElement | HTMLSelectElement).value;
  }

  fieldClass(invalid: boolean): string {
    const base =
      'w-full px-3 py-2 text-sm rounded-lg border bg-background text-text-primary focus:ring-1';
    return invalid
      ? `${base} border-[var(--color-destructive)] focus:ring-[var(--color-destructive)]`
      : `${base} border-border focus:ring-primary focus:border-primary`;
  }

  private fill(profile: SavedProfile | null): void {
    const documentType = profile?.document_type || BILLING_DOCUMENT_TYPE_NIT;
    const isNit = documentType === BILLING_DOCUMENT_TYPE_NIT;
    this.documentType.set(documentType);
    // Same rule as the server: a NIT without person type is a company.
    this.personType.set(
      !isNit || profile?.person_type === BILLING_PERSON_NATURAL
        ? BILLING_PERSON_NATURAL
        : BILLING_PERSON_COMPANY,
    );
    this.nit.set(isNit ? (profile?.tax_id ?? '') : '');
    this.personalId.set(isNit ? '' : (profile?.tax_id ?? ''));
    // Fiscal may keep it in other words, which the server does not take here.
    this.taxRegime = profile?.tax_regime === '48' ? '48' : '49';
    this.legalName.set(profile?.legal_name ?? '');
    this.email.set(profile?.email ?? '');
    const saved = profile?.address;
    const address: AddressPayload | null = saved
      ? {
          address_line1: saved.address_line1 ?? null,
          address_line2: saved.address_line2 ?? null,
          city: saved.city ?? null,
          state_province: saved.state_province ?? null,
          country_code: saved.country_code ?? 'CO',
          postal_code: saved.postal_code ?? null,
          municipality_code: saved.municipality_code ?? null,
          phone_number: null,
          latitude: null,
          longitude: null,
        }
      : null;
    this.address.set(address);
    this.initialAddress.set(address);
  }
}
