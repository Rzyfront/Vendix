import {
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Subscription } from 'rxjs';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import {
  DialogService,
  IconComponent,
  ToastService,
} from '../../../../../../shared/components';
import { formatDateOnlyUTC } from '../../../../../../shared/utils/date.util';
import { BankStatementFile } from '../../interfaces/accounting.interface';
import { BankReconciliationService } from '../../services/bank-reconciliation.service';

/** QUI-1330 — extractos originales de una cuenta: bajarlos o borrarlos. */
@Component({
  selector: 'vendix-statement-files',
  standalone: true,
  imports: [IconComponent],
  host: { class: 'block' },
  template: `
    @if (withFile().length) {
      <h4 class="text-sm font-medium text-text-primary mb-2">
        Extractos cargados
      </h4>
      <ul
        class="max-h-48 overflow-y-auto rounded-xl border border-border divide-y divide-border"
      >
        @for (file of withFile(); track file.id) {
          <li class="flex items-center gap-1 pl-3 pr-1 py-1">
            <div class="flex-1 min-w-0">
              <p class="text-sm text-text-primary truncate">
                {{ file.file_name }}
              </p>
              @if (file.period_start && file.period_end) {
                <p class="text-xs text-text-secondary">
                  {{ day(file.period_start) }} – {{ day(file.period_end) }}
                </p>
              }
            </div>
            <button
              type="button"
              class="flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-text-secondary hover:text-primary"
              [attr.aria-label]="'Descargar ' + file.file_name"
              (click)="download(file)"
            >
              <app-icon name="download" [size]="16"></app-icon>
            </button>
            @if (canDelete()) {
              <button
                type="button"
                class="flex h-11 w-11 shrink-0 items-center justify-center rounded-md text-text-secondary hover:text-error"
                [attr.aria-label]="'Borrar ' + file.file_name"
                (click)="remove(file)"
              >
                <app-icon name="trash-2" [size]="16"></app-icon>
              </button>
            }
          </li>
        }
      </ul>
    }
  `,
})
export class StatementFilesComponent {
  private readonly destroyRef = inject(DestroyRef);
  private readonly service = inject(BankReconciliationService);
  private readonly auth = inject(AuthFacade);
  private readonly dialog = inject(DialogService);
  private readonly toast = inject(ToastService);

  readonly accountId = input.required<number>();

  readonly files = signal<BankStatementFile[]>([]);
  readonly withFile = computed(() => this.files().filter((f) => f.has_file));
  private request?: Subscription;

  constructor() {
    effect(() => {
      const id = this.accountId();
      untracked(() => this.load(id));
    });
  }

  canDelete(): boolean {
    return this.auth.hasPermission(
      'store:accounting:bank_reconciliation:delete',
    );
  }

  day(value: string): string {
    return formatDateOnlyUTC(value);
  }

  private load(account_id: number): void {
    // Sin esto, la respuesta de la cuenta anterior pisaría la de la nueva.
    this.request?.unsubscribe();
    this.files.set([]);
    this.request = this.service
      .getStatements(account_id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => this.files.set(res.data ?? []),
        // La lista es una ayuda: si falla, se puede cargar igual.
        error: () => this.files.set([]),
      });
  }

  download(file: BankStatementFile): void {
    this.service
      .getStatementFileUrl(file.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => this.openUrl(res.data.url),
        error: (err) => this.toast.error(parseApiError(err).userMessage),
      });
  }

  /** El enlace trae la orden de descargar: no saca a la persona de la página. */
  openUrl(url: string): void {
    const link = document.createElement('a');
    link.href = url;
    link.rel = 'noopener';
    link.click();
  }

  async remove(file: BankStatementFile): Promise<void> {
    const confirmed = await this.dialog.confirm({
      title: 'Borrar extracto',
      message: `Se borra el archivo «${file.file_name}». Sus movimientos y conciliaciones quedan.`,
      confirmText: 'Borrar',
      cancelText: 'Cancelar',
    });
    if (!confirmed) return;
    this.service
      .deleteStatementFile(file.id)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.files.update((all) => all.filter((f) => f.id !== file.id));
          this.toast.success('Archivo borrado');
        },
        error: (err) => this.toast.error(parseApiError(err).userMessage),
      });
  }
}
