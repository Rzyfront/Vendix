import {
  ChangeDetectionStrategy,
  Component,
  input,
  output,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormControl, FormGroup, ReactiveFormsModule } from '@angular/forms';
import { ModalComponent } from '../../../../../shared/components/modal/modal.component';
import { InputComponent } from '../../../../../shared/components/input/input.component';
import { ButtonComponent } from '../../../../../shared/components/button/button.component';
import { ToggleComponent } from '../../../../../shared/components/toggle/toggle.component';
import { MARKETING_CONSENT_COPY } from '../../../../../shared/constants/marketing-consent.constants';
import { ConsentToggle } from '../../../../../shared/utils/consent-toggle.util';

export interface GuestCheckoutData {
  first_name?: string;
  last_name?: string;
  email?: string;
  phone?: string;
  document_type?: string;
  document_number?: string;
  /** QUI-1227: razón social (solo desde «Agregar datos de facturación»). */
  legal_name?: string;
  /** Tipo de persona elegido en «Agregar datos de facturación». */
  person_type?: 'NATURAL' | 'JURIDICA';
  contact_consent?: boolean;
  smart_ads_consent?: boolean;
}

@Component({
  selector: 'app-guest-checkout-data-modal',
  standalone: true,
  imports: [
    CommonModule,
    ReactiveFormsModule,
    ModalComponent,
    InputComponent,
    ButtonComponent,
    ToggleComponent,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="onOpenChange($event)"
      (cancel)="cancel()"
      [title]="requireName() ? 'Tus datos' : 'Datos opcionales'"
      [subtitle]="
        requireContact()
          ? 'Para reservar sin cuenta necesitamos tu nombre, correo y teléfono: así confirmamos tu cita y podemos contactarte.'
          : requireName()
            ? 'Tu nombre es obligatorio para coordinar el pedido. El resto es opcional.'
            : 'Puedes continuar sin registrarte. Estos datos solo ayudan a coordinar tu pedido o emitir factura a tu nombre.'
      "
      size="md"
    >
      <form [formGroup]="form" class="guest-data-form">
        <div class="guest-data-grid">
          <app-input
            label="Nombre"
            formControlName="first_name"
            placeholder="Tu nombre"
            [required]="requireName()"
            [error]="firstNameError()"
          />
          <app-input
            label="Apellido"
            formControlName="last_name"
            placeholder="Tu apellido"
          />
          <app-input
            label="Correo"
            type="email"
            formControlName="email"
            placeholder="correo@ejemplo.com"
            [required]="requireContact()"
            [error]="emailError()"
          />
          <app-input
            label="Teléfono"
            type="tel"
            formControlName="phone"
            placeholder="+57 300 000 0000"
            [required]="requireContact()"
            [error]="phoneError()"
          />
        </div>

        @if (invoicingEnabled()) {
          <div class="guest-data-section-title">
            Datos para factura electrónica
          </div>
          <p class="guest-data-hint">
            Opcional. Si llenas estos datos te emitiremos factura electrónica a
            tu nombre; si no, te emitiremos un POS equivalente.
          </p>
          <div class="guest-data-grid">
            <label class="guest-data-field">
              <span>Tipo de documento</span>
              <select formControlName="document_type">
                <option value="">No indicar</option>
                <option value="CC">CC</option>
                <option value="NIT">NIT</option>
                <option value="CE">CE</option>
                <option value="PP">PP</option>
                <option value="TI">TI</option>
              </select>
            </label>
            <app-input
              label="Número de documento"
              formControlName="document_number"
              placeholder="Documento"
            />
          </div>
        }
        <div class="guest-data-consents">
          <div class="guest-data-consent">
            <app-toggle
              [checked]="contactConsent.value()"
              [ariaLabel]="consentCopy.contact.label"
              (changed)="contactConsent.set($event)"
            />
            <div class="guest-data-consent-text">
              <span class="guest-data-consent-label">{{
                consentCopy.contact.label
              }}</span>
              <span class="guest-data-hint">{{
                consentCopy.contact.description
              }}</span>
            </div>
          </div>
          <div class="guest-data-consent">
            <app-toggle
              [checked]="smartAdsConsent.value()"
              [ariaLabel]="consentCopy.smartAds.label"
              (changed)="smartAdsConsent.set($event)"
            />
            <div class="guest-data-consent-text">
              <span class="guest-data-consent-label">{{
                consentCopy.smartAds.label
              }}</span>
              <span class="guest-data-hint">{{
                consentCopy.smartAds.description
              }}</span>
            </div>
          </div>
        </div>
      </form>

      <div slot="footer" class="guest-data-actions">
        @if (!requireName()) {
          <app-button variant="ghost" (clicked)="continueWithoutData()">
            Continuar sin datos
          </app-button>
        } @else {
          <app-button variant="outline-danger" (clicked)="cancel()">
            Cancelar
          </app-button>
        }
        <app-button variant="primary" (clicked)="continueWithData()">
          Guardar y continuar
        </app-button>
      </div>
    </app-modal>
  `,
  styles: [
    `
      .guest-data-form {
        display: flex;
        flex-direction: column;
        gap: 1rem;
      }

      .guest-data-hint {
        font-size: var(--fs-xs);
        color: var(--color-text-secondary);
        margin: 0 0 0.5rem;
      }

      .guest-data-consents {
        display: flex;
        flex-direction: column;
        gap: 0.75rem;
      }

      .guest-data-consent {
        display: flex;
        align-items: flex-start;
        gap: 0.75rem;
      }

      .guest-data-consent-text {
        display: flex;
        flex-direction: column;
        gap: 0.125rem;
      }

      .guest-data-consent-label {
        font-size: var(--fs-sm);
        font-weight: var(--fw-semibold);
        color: var(--color-text-primary);
      }

      .guest-data-grid {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 1rem;
      }

      .guest-data-section-title {
        margin-top: 0.5rem;
        font-size: var(--fs-sm);
        font-weight: var(--fw-semibold);
        color: var(--color-text-primary);
      }

      .guest-data-field {
        display: flex;
        flex-direction: column;
        gap: 0.375rem;
        font-size: var(--fs-sm);
        color: var(--color-text-primary);
      }

      .guest-data-field select {
        min-height: 42px;
        border: 1px solid var(--color-border);
        border-radius: var(--radius-md);
        background: var(--color-surface);
        color: var(--color-text-primary);
        padding: 0 0.75rem;
      }

      .guest-data-actions {
        display: flex;
        flex-wrap: nowrap;
        justify-content: space-between;
        align-items: center;
        gap: 0.75rem;
        width: 100%;
      }

      @media (max-width: 640px) {
        .guest-data-grid {
          grid-template-columns: 1fr;
        }
      }
    `,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class GuestCheckoutDataModalComponent {
  readonly isOpen = signal(false);
  readonly invoicingEnabled = input<boolean>(false);
  /**
   * CP-tienda-checkout-whatsapp (anotación 6): en la venta guest de la tienda
   * el nombre es lo mínimo obligatorio. El wizard de mesa lo deja en `false`
   * para conservar su flujo con fallback 'Invitado'.
   */
  readonly requireName = input<boolean>(true);
  /**
   * QUI-1121: a guest booking (cart with scheduled services) needs email and
   * phone so the booking belongs to a customer the store can contact. The
   * server rejects it otherwise (STATION_BOOKING_014).
   */
  readonly requireContact = input<boolean>(false);
  readonly completed = output<GuestCheckoutData | null>();

  readonly consentCopy = MARKETING_CONSENT_COPY;
  /** Only the toggles the guest changes are sent (QUI-1217). */
  readonly contactConsent = new ConsentToggle();
  readonly smartAdsConsent = new ConsentToggle();

  readonly form = new FormGroup({
    first_name: new FormControl('', { nonNullable: true }),
    last_name: new FormControl('', { nonNullable: true }),
    email: new FormControl('', { nonNullable: true }),
    phone: new FormControl('', { nonNullable: true }),
    document_type: new FormControl('', { nonNullable: true }),
    document_number: new FormControl('', { nonNullable: true }),
  });

  /**
   * Abre el modal. `prefill` (opcional) llena los campos con lo que ya se
   * sabe del comprador, así solo escribe lo que falta.
   */
  open(prefill?: GuestCheckoutData | null): void {
    if (prefill) {
      this.form.patchValue({
        first_name: prefill.first_name ?? '',
        last_name: prefill.last_name ?? '',
        email: prefill.email ?? '',
        phone: prefill.phone ?? '',
      });
    }
    this.contactConsent.reset();
    this.smartAdsConsent.reset();
    this.firstNameTouched.set(false);
    this.contactTouched.set(false);
    this.isOpen.set(true);
  }

  onOpenChange(isOpen: boolean): void {
    this.isOpen.set(isOpen);
  }

  /** Cierre sin datos (X o Cancelar): el llamador lo trata como aborto. */
  cancel(): void {
    this.isOpen.set(false);
    this.completed.emit(null);
  }

  private readonly firstNameTouched = signal(false);

  firstNameError(): string | undefined {
    const control = this.form.controls.first_name;
    const empty = control.value.trim().length === 0;
    if (!this.requireName() || (!this.firstNameTouched() && !control.touched)) {
      return undefined;
    }
    return empty ? 'El nombre es obligatorio' : undefined;
  }

  private readonly contactTouched = signal(false);

  emailError(): string | undefined {
    if (!this.requireContact() || !this.contactTouched()) return undefined;
    const email = this.form.controls.email.value.trim();
    if (!email) return 'El correo es obligatorio para reservar';
    return GuestCheckoutDataModalComponent.EMAIL_PATTERN.test(email)
      ? undefined
      : 'Escribe un correo válido';
  }

  phoneError(): string | undefined {
    if (!this.requireContact() || !this.contactTouched()) return undefined;
    return this.form.controls.phone.value.trim()
      ? undefined
      : 'El teléfono es obligatorio para reservar';
  }

  private static readonly EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  continueWithoutData(): void {
    this.isOpen.set(false);
    this.completed.emit(null);
  }

  continueWithData(): void {
    const firstName = this.form.controls.first_name.value.trim();
    const missingName = this.requireName() && firstName.length === 0;
    if (missingName) {
      this.firstNameTouched.set(true);
      this.form.controls.first_name.markAsTouched();
    }
    if (this.requireContact()) {
      this.contactTouched.set(true);
      if (this.emailError() || this.phoneError()) return;
    }
    if (missingName) return;
    const value = this.form.getRawValue();
    const entries = Object.entries(value).map(([key, val]) => [
      key,
      String(val || '').trim(),
    ]);
    const filtered = entries.filter(([, val]) => val.length > 0);
    const consents: Pick<GuestCheckoutData, 'contact_consent' | 'smart_ads_consent'> = {};
    const contact = this.contactConsent.payload();
    const smartAds = this.smartAdsConsent.payload();
    if (contact !== undefined) consents.contact_consent = contact;
    if (smartAds !== undefined) consents.smart_ads_consent = smartAds;
    const cleaned: GuestCheckoutData | null =
      filtered.length > 0
        ? { ...(Object.fromEntries(filtered) as GuestCheckoutData), ...consents }
        : null;

    this.isOpen.set(false);
    this.completed.emit(cleaned);
  }
}
