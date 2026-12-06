import { Component, DestroyRef, inject, model, output, signal } from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { FormControl, FormGroup, ReactiveFormsModule, Validators } from '@angular/forms';
import { startWith } from 'rxjs/operators';
import {
  ButtonComponent,
  InputComponent,
  ModalComponent,
  SelectorComponent,
} from '../../../../shared/components/index';
import type { SelectorOption } from '../../../../shared/components/selector/selector.component';
import { PartnerMerchantsService } from '../services/partner-merchants.service';
import type { CreatedMerchant, MerchantTaxRegime } from '../interfaces/partner.interface';

/** Same message as the backend (I1, I2): the NIT is already with another partner. */
export const OTHER_PARTNER_MESSAGE =
  'Este comercio ya está con otro aliado. El cambio lo hace soporte de Vendix.';

const TAX_REGIMES: SelectorOption[] = [
  { value: 'COMUN', label: 'Responsable de IVA (régimen común)' },
  { value: 'SIMPLIFICADO', label: 'No responsable de IVA (simplificado)' },
  { value: 'GRAN_CONTRIBUYENTE', label: 'Gran contribuyente' },
];

interface MerchantFormControls {
  nit: FormControl<string>;
  legal_name: FormControl<string>;
  tax_regime: FormControl<MerchantTaxRegime | ''>;
  email: FormControl<string>;
  phone: FormControl<string>;
}

/**
 * «Agregar comercio» (S4, B1): NIT, razón social, régimen, correo y celular.
 * Creates a store of the partner organization, without trial (H8).
 */
@Component({
  selector: 'app-add-merchant-modal',
  standalone: true,
  imports: [ReactiveFormsModule, ModalComponent, InputComponent, SelectorComponent, ButtonComponent],
  template: `
    <app-modal
      [(isOpen)]="isOpen"
      title="Agregar comercio"
      subtitle="Los datos fiscales del comercio al que le vas a facturar."
      size="md"
      (cancel)="close()"
    >
      <form [formGroup]="form" class="space-y-4 p-1" (ngSubmit)="submit()">
        <app-input formControlName="nit" label="NIT" placeholder="900123456-7" [required]="true" />
        <app-input formControlName="legal_name" label="Razón social" [required]="true" />
        <app-selector
          formControlName="tax_regime"
          label="Régimen"
          placeholder="Elige el régimen"
          [options]="regimes"
          [required]="true"
        />
        <app-input formControlName="email" type="email" label="Correo" [required]="true" />
        <app-input formControlName="phone" type="tel" label="Celular" [required]="true" />

        @if (error(); as message) {
          <p
            class="rounded-xl border border-border bg-error/10 px-3 py-2 text-sm text-error"
            role="alert"
            data-testid="add-merchant-error"
          >
            {{ message }}
          </p>
        }
      </form>

      <div slot="footer" class="flex justify-end gap-2">
        <app-button variant="outline" (clicked)="close()">Cancelar</app-button>
        <app-button
          variant="primary"
          [loading]="saving()"
          [disabled]="formStatus() !== 'VALID' || saving()"
          (clicked)="submit()"
        >
          Agregar comercio
        </app-button>
      </div>
    </app-modal>
  `,
})
export class AddMerchantModalComponent {
  private readonly merchants = inject(PartnerMerchantsService);
  private readonly destroyRef = inject(DestroyRef);

  readonly isOpen = model(false);
  readonly created = output<CreatedMerchant>();

  readonly regimes = TAX_REGIMES;
  readonly saving = signal(false);
  readonly error = signal<string | null>(null);

  readonly form = new FormGroup<MerchantFormControls>({
    nit: new FormControl('', { nonNullable: true, validators: [Validators.required, Validators.pattern(/\d/)] }),
    legal_name: new FormControl('', { nonNullable: true, validators: [Validators.required] }),
    tax_regime: new FormControl<MerchantTaxRegime | ''>('', { nonNullable: true, validators: [Validators.required] }),
    email: new FormControl('', { nonNullable: true, validators: [Validators.required, Validators.email] }),
    phone: new FormControl('', { nonNullable: true, validators: [Validators.required] }),
  });

  readonly formStatus = toSignal(this.form.statusChanges.pipe(startWith(this.form.status)), {
    initialValue: this.form.status,
  });

  close(): void {
    this.isOpen.set(false);
    this.error.set(null);
    this.form.reset();
  }

  submit(): void {
    if (this.form.invalid || this.saving()) {
      this.form.markAllAsTouched();
      return;
    }
    const v = this.form.getRawValue();
    this.saving.set(true);
    this.error.set(null);
    this.merchants
      .create({
        nit: v.nit.trim(),
        legal_name: v.legal_name.trim(),
        tax_regime: v.tax_regime as MerchantTaxRegime,
        email: v.email.trim(),
        phone: v.phone.trim(),
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.saving.set(false);
          this.created.emit(res.data);
          this.close();
        },
        error: (err) => {
          this.saving.set(false);
          this.error.set(merchantErrorMessage(err));
        },
      });
  }
}

/** Backend error → message shown in the form (409 keeps its literal text). */
export function merchantErrorMessage(err: any): string {
  const code = err?.error?.error_code ?? err?.error?.code ?? err?.error?.error?.code;
  if (code === 'API_PARTNER_MERCHANT_OTHER_PARTNER') return OTHER_PARTNER_MESSAGE;
  const message = err?.error?.message;
  if (typeof message === 'string' && message.trim()) return message;
  if (Array.isArray(message) && message.length) return String(message[0]);
  return 'No se pudo agregar el comercio. Inténtalo de nuevo.';
}
