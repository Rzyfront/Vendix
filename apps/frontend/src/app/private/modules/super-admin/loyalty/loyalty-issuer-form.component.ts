import { ChangeDetectionStrategy, Component, DestroyRef, OnInit, computed, inject, input, output, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { Subject, debounceTime, switchMap } from 'rxjs';

import {
  ButtonComponent,
  FileUploadDropzoneComponent,
  InputComponent,
  ModalComponent,
  SelectorComponent,
  type SelectorOption,
} from '../../../../shared/components';
import { OrganizationsLookupService } from '../stores/services/organizations-lookup.service';
import { LoyaltyAdminService, type LoyaltyIssuer } from './loyalty-admin.service';
import { loyaltyIssuerError } from './loyalty-issuer-error';

/** A Google key file weighs about 2.4 KB. */
const MAX_FILE_BYTES = 10_000;
const VENDIX: SelectorOption = { value: 0, label: 'Vendix, para las que no tienen uno propio' };

/** QUI-1492 · Add a Google Wallet issuer, or change its name or its key. */
@Component({
  selector: 'app-loyalty-issuer-form',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    ButtonComponent,
    FileUploadDropzoneComponent,
    FormsModule,
    InputComponent,
    ModalComponent,
    SelectorComponent,
  ],
  template: `
    <app-modal
      [isOpen]="true"
      [title]="issuer() ? 'Editar emisor' : 'Agregar emisor'"
      [canClose]="canClose"
      (closed)="closed.emit()"
    >
      <div class="space-y-4">
        <app-input label="Nombre" [maxlength]="80" [ngModel]="label()" (ngModelChange)="label.set($event)" />
        @if (!issuer()) {
          <app-selector
            label="De quién es"
            [searchable]="true"
            [remoteSearch]="true"
            searchPlaceholder="Buscar organización"
            [options]="owners()"
            [value]="owner()"
            (searchChange)="searches.next($event)"
            (valueChange)="pickOwner($event)"
          />
          <app-input
            label="ID del emisor"
            helperText="Solo números. Está en la consola de Google Wallet."
            inputMode="numeric"
            [ngModel]="issuerId()"
            (ngModelChange)="issuerId.set($event)"
          />
        }
        <div>
          <p class="mb-1 text-sm font-medium text-text-primary">Clave de la cuenta de servicio</p>
          <app-file-upload-dropzone
            [label]="issuer() ? 'Cambiar la clave (opcional)' : 'Subir el archivo JSON de Google'"
            helperText="Se guarda cifrada y no se puede volver a ver."
            accept=".json,application/json"
            [disabled]="saving()"
            (fileSelected)="readKey($event)"
            (fileRemoved)="dropKey()"
          />
        </div>
        <app-input
          type="date"
          label="Vence el (opcional)"
          helperText="Si en Google le pusiste fecha. Vendix avisa 60, 30, 15, 7 y 1 días antes."
          [ngModel]="expiresOn()"
          (ngModelChange)="expiresOn.set($event)"
        />
        @if (error()) {
          <p class="text-sm text-error" role="alert">{{ error() }}</p>
        }
      </div>
      <div slot="footer" class="flex justify-end gap-2">
        <app-button variant="outline" [disabled]="saving()" (clicked)="closed.emit()">Cancelar</app-button>
        <app-button [disabled]="!ready()" [loading]="saving()" (clicked)="save()">Guardar</app-button>
      </div>
    </app-modal>
  `,
})
export class LoyaltyIssuerFormComponent implements OnInit {
  /** `null`: a new one. */
  readonly issuer = input<LoyaltyIssuer | null>(null);
  readonly closed = output<void>();
  readonly saved = output<void>();

  private readonly api = inject(LoyaltyAdminService);
  private readonly organizations = inject(OrganizationsLookupService);
  private readonly destroyRef = inject(DestroyRef);

  readonly label = signal('');
  readonly issuerId = signal('');
  readonly expiresOn = signal('');
  readonly owner = signal<number>(0);
  readonly error = signal('');
  readonly saving = signal(false);
  /** Never shown: it only travels to the server. */
  private readonly key = signal('');
  private readonly picked = signal<SelectorOption | null>(null);
  private readonly found = signal<SelectorOption[]>([]);
  protected readonly searches = new Subject<string>();
  protected readonly canClose = () => !this.saving();

  protected readonly owners = computed(() => {
    const picked = this.picked();
    const others = this.found().filter(({ value }) => value !== picked?.value);
    return [VENDIX, ...(picked ? [picked] : []), ...others];
  });
  readonly ready = computed(
    () =>
      !this.saving() &&
      !!this.label().trim() &&
      (!!this.issuer() || (/^\d{5,30}$/.test(this.issuerId().trim()) && !!this.key())),
  );

  constructor() {
    this.searches
      .pipe(
        debounceTime(300),
        switchMap((text) => this.organizations.searchOrganizations(text)),
        takeUntilDestroyed(),
      )
      .subscribe((rows) => this.found.set(rows.map(({ id, name }) => ({ value: id, label: name }))));
  }

  ngOnInit(): void {
    const issuer = this.issuer();
    if (!issuer) return;
    this.label.set(issuer.label);
    this.expiresOn.set(issuer.expires_on ?? '');
  }

  pickOwner(value: string | number | null): void {
    const id = Number(value ?? 0);
    this.picked.set(id ? (this.owners().find((option) => option.value === id) ?? null) : null);
    this.owner.set(id);
  }

  async readKey(file: File): Promise<void> {
    this.dropKey();
    if (file.size > MAX_FILE_BYTES) {
      this.error.set('Ese archivo no es una clave de Google.');
      return;
    }
    this.key.set(await file.text());
    // The date on screen belongs to the previous key.
    if (this.issuer()) this.expiresOn.set('');
  }

  dropKey(): void {
    this.key.set('');
    this.error.set('');
  }

  save(): void {
    if (!this.ready()) return;
    const issuer = this.issuer();
    this.error.set('');
    this.saving.set(true);
    this.api
      .saveIssuer(issuer?.id ?? null, {
        label: this.label().trim(),
        expires_on: this.expiresOn() || null,
        ...(this.key() ? { service_account_secret: this.key() } : {}),
        ...(issuer
          ? {}
          : { issuer_id: this.issuerId().trim(), organization_id: this.owner() || null }),
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => this.saved.emit(),
        error: (error: unknown) => {
          this.saving.set(false);
          this.error.set(loyaltyIssuerError(error));
        },
      });
  }
}
