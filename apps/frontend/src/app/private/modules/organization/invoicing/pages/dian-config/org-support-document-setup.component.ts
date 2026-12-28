import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { of, switchMap } from 'rxjs';

import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import {
  ButtonComponent,
  IconComponent,
  ModalComponent,
  ToastService,
} from '../../../../../../shared/components/index';
import type { FiscalReadinessResponse } from '../../../../../../shared/components/dian';
import { DianConfigApiService } from '../../../../../../shared/services/dian';
import { DianConfigWizardComponent } from '../../../../store/invoicing/components/dian-config/dian-config-wizard.component';
import type { DianConfig } from '../../../../store/invoicing/interfaces/invoice.interface';
import { provideOrgDianApi } from '../../services/org-dian-context.factory';

/** Habilita el documento soporte del NIT de la organización, de punta a punta. */
@Component({
  selector: 'app-org-support-document-setup',
  standalone: true,
  imports: [
    ButtonComponent,
    IconComponent,
    ModalComponent,
    DianConfigWizardComponent,
  ],
  providers: [...provideOrgDianApi()],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-button
      size="sm"
      variant="outline"
      [iconOnlyMobile]="iconOnlyMobile()"
      [customClasses]="
        iconOnlyMobile()
          ? 'min-h-11 !w-11 !px-0 md:!w-auto md:!px-3'
          : 'min-h-11'
      "
      [ariaLabel]="label() === 'Documento soporte' ? label() : label() + ' documento soporte'"
      [loading]="opening()"
      (clicked)="open()"
    >
      <app-icon slot="icon" name="file-check" [size]="16" />
      {{ label() }}
    </app-button>

    <app-modal
      [(isOpen)]="isOpen"
      title="Documento soporte"
      size="lg"
      [closeOnBackdrop]="false"
      [canClose]="canClose"
      (cancel)="close()"
    >
      @if (isOpen()) {
        <vendix-dian-config-wizard
          [initialConfig]="config()"
          [initialStep]="initialStep()"
          configurationType="support_document"
          identityScope="organization"
          [showHistory]="false"
          (saved)="config.set($event)"
          (cancelled)="close()"
        ></vendix-dian-config-wizard>
      }
    </app-modal>
  `,
})
export class OrgSupportDocumentSetupComponent {
  readonly label = input('Documento soporte');
  readonly iconOnlyMobile = input(true);
  /** Se cerró el asistente: la lista de configuraciones pudo cambiar. */
  readonly closed = output<void>();

  private readonly api = inject(DianConfigApiService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly wizard = viewChild(DianConfigWizardComponent);

  readonly opening = signal(false);
  readonly isOpen = signal(false);
  readonly config = signal<DianConfig | null>(null);

  readonly initialStep = signal(0);
  readonly canClose = (): boolean => !this.wizard()?.mutating();

  open(): void {
    if (this.opening()) return;
    this.opening.set(true);
    this.api
      .getFiscalReadiness()
      .pipe(
        switchMap((response: { data?: FiscalReadinessResponse }) => {
          const id = response?.data?.axes?.find(
            (axis) => axis.configuration_type === 'support_document',
          )?.config_id;
          return id ? this.api.getDianConfigById(id) : of(null);
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (response: { data?: DianConfig } | null) => {
          const config = response?.data ?? null;
          this.config.set(config);
          this.initialStep.set(this.stepFor(config));
          this.opening.set(false);
          this.isOpen.set(true);
        },
        error: (error: unknown) => {
          this.opening.set(false);
          this.toast.error(
            extractApiErrorMessage(error) ||
              'No se pudo abrir la configuración de documento soporte.',
          );
        },
      });
  }

  close(): void {
    this.isOpen.set(false);
    this.closed.emit();
  }

  /** Retoma donde quedó: certificado, o el set de pruebas. */
  private stepFor(config: DianConfig | null): number {
    if (!config) return 0;
    const has_certificate =
      config.certificate_present ?? Boolean(config.certificate_s3_key);
    return has_certificate ? 3 : 1;
  }
}
