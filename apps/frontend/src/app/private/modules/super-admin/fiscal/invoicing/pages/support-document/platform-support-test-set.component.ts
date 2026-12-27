import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  effect,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormControl, ReactiveFormsModule, Validators } from '@angular/forms';

import {
  ButtonComponent,
  CardComponent,
  InputComponent,
  ToastService,
} from '../../../../../../../shared/components';
import { DianSupportTestSetPanelComponent } from '../../../../../../../shared/components/dian';
import {
  DIAN_API_CONTEXT,
  DianConfigApiService,
  type DianApiContext,
} from '../../../../../../../shared/services/dian';
import { dianUuidValidator } from '../../../../../../../shared/utils/dian-validators';
import { extractApiErrorMessage } from '../../../../../../../core/utils/api-error-handler';
import { FiscalBillingAdminService } from '../../../../subscriptions/services/fiscal-billing-admin.service';

/** Mismos permisos de la plataforma, apuntando a su documento soporte. */
function supportDocumentContext(): DianApiContext {
  const parent = inject(DIAN_API_CONTEXT, { skipSelf: true });
  return {
    ...parent,
    basePath: () => `${parent.basePath()}/support-document`,
  };
}

/** Set de pruebas del documento soporte de la propia plataforma. */
@Component({
  selector: 'app-platform-support-test-set',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    ButtonComponent,
    CardComponent,
    InputComponent,
    DianSupportTestSetPanelComponent,
  ],
  providers: [
    { provide: DIAN_API_CONTEXT, useFactory: supportDocumentContext },
    DianConfigApiService,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="flex flex-col gap-3">
      @if (!approved()) {
        <app-card [responsive]="true">
          <div class="flex flex-col sm:flex-row sm:items-end gap-3">
            <app-input
              class="flex-1"
              label="Identificador del set de pruebas (Test Set ID)"
              [formControl]="testSetId"
            ></app-input>
            <app-button
              size="sm"
              variant="outline"
              [loading]="saving()"
              (clicked)="save()"
            >
              Guardar
            </app-button>
          </div>
        </app-card>
      }
      @if (configId() !== null && savedTestSetId()) {
        <!-- Al guardar otro identificador se vuelve a leer el estado del set. -->
        @for (id of [savedTestSetId()]; track id) {
          <app-dian-support-test-set-panel
            [configId]="configId()"
            (changed)="changed.emit()"
          ></app-dian-support-test-set-panel>
        }
      }
    </div>
  `,
})
export class PlatformSupportTestSetComponent {
  readonly configId = input.required<number | null>();
  readonly savedTestSetId = input<string | null>(null);
  readonly approved = input(false);
  readonly changed = output<void>();

  private readonly fiscal = inject(FiscalBillingAdminService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly saving = signal(false);
  readonly testSetId = new FormControl('', {
    nonNullable: true,
    validators: [Validators.required, dianUuidValidator],
  });

  constructor() {
    effect(() => this.testSetId.reset(this.savedTestSetId() ?? ''));
  }

  save(): void {
    if (this.saving()) return;
    if (this.testSetId.invalid) {
      this.testSetId.markAsTouched();
      return;
    }
    this.saving.set(true);
    this.fiscal
      .prepareVendorSupportTestSet(this.testSetId.value.trim())
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.saving.set(false);
          this.changed.emit();
        },
        error: (error: unknown) => {
          this.saving.set(false);
          this.toast.error(
            extractApiErrorMessage(error) ||
              'No se pudo guardar el identificador del set de pruebas.',
          );
        },
      });
  }
}
