import { Component, DestroyRef, inject, input, model, output, signal } from '@angular/core';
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
import { PARTNER_KEY_SCOPES, PartnerKeysService } from '../services/partner-keys.service';
import type { PartnerApiKeyCreated, PartnerKeyEnvironment } from '../interfaces/partner.interface';
import { KEY_ENVIRONMENT_LABEL, TEST_KEY_NOTICE } from './key-labels.util';

const ENVIRONMENTS: SelectorOption[] = [
  { value: 'live', label: KEY_ENVIRONMENT_LABEL.live },
  { value: 'test', label: KEY_ENVIRONMENT_LABEL.test },
];

interface KeyFormControls {
  name: FormControl<string>;
  environment: FormControl<PartnerKeyEnvironment>;
}

/** «Crear llave» of one comercio (S5, I12): name and environment. */
@Component({
  selector: 'app-create-key-modal',
  standalone: true,
  imports: [ReactiveFormsModule, ModalComponent, InputComponent, SelectorComponent, ButtonComponent],
  template: `
    <app-modal
      [(isOpen)]="isOpen"
      title="Crear llave"
      [subtitle]="merchantName()"
      size="md"
      (cancel)="close()"
    >
      <form [formGroup]="form" class="space-y-4 p-1" (ngSubmit)="submit()">
        <app-input
          formControlName="name"
          label="Nombre"
          placeholder="Ej.: ERP del comercio"
          [required]="true"
        />
        <app-selector
          formControlName="environment"
          label="Ambiente"
          [options]="environments"
          [required]="true"
        />
        @if (form.controls.environment.value === 'test') {
          <p class="text-sm text-text-secondary" data-testid="create-key-test-notice">{{ testNotice }}</p>
        } @else {
          <p class="text-sm text-text-secondary">
            Emite documentos reales ante la DIAN cuando el comercio está pagado y habilitado.
          </p>
        }
        @if (error(); as message) {
          <p class="rounded-xl border border-border bg-error/10 px-3 py-2 text-sm text-error" role="alert">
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
          Crear llave
        </app-button>
      </div>
    </app-modal>
  `,
})
export class CreateKeyModalComponent {
  private readonly keys = inject(PartnerKeysService);
  private readonly destroyRef = inject(DestroyRef);

  readonly storeId = input.required<number>();
  readonly merchantName = input('');
  readonly isOpen = model(false);
  readonly created = output<PartnerApiKeyCreated>();

  readonly environments = ENVIRONMENTS;
  readonly testNotice = TEST_KEY_NOTICE;
  readonly saving = signal(false);
  readonly error = signal<string | null>(null);

  readonly form = new FormGroup<KeyFormControls>({
    name: new FormControl('', { nonNullable: true, validators: [Validators.required, Validators.maxLength(120)] }),
    environment: new FormControl<PartnerKeyEnvironment>('live', { nonNullable: true, validators: [Validators.required] }),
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
    const name = this.form.controls.name.value.trim();
    if (this.form.invalid || !name || this.saving()) {
      this.form.markAllAsTouched();
      return;
    }
    this.saving.set(true);
    this.error.set(null);
    this.keys
      .create(this.storeId(), {
        name,
        environment: this.form.controls.environment.value,
        scopes: [...PARTNER_KEY_SCOPES],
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
          const message = err?.error?.message;
          this.error.set(
            typeof message === 'string' && message.trim() ? message : 'No se pudo crear la llave.',
          );
        },
      });
  }
}
