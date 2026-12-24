import { Component, DestroyRef, OnInit, computed, inject, input, output, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { SelectorComponent } from '../../../../../../../shared/components/index';
import type { WorkflowSecretKind } from '../../../../../../../shared/workflows/contract/workflow-contract';
import { WorkflowSecretsApiService } from '../../../secrets/workflow-secrets-api.service';

export const NO_CREDENTIAL = '__none__';

/**
 * Options of a selector of stored credentials by name: an empty choice, the
 * names of the right kind and the name the flow already uses when it is not in
 * the list, so the designer sees it instead of a silent blank. That name is
 * marked «(ya no existe)» only once the list `loaded`: before it arrives, or
 * when it fails, its absence proves nothing.
 */
export function storedCredentialOptions(
  names: readonly string[],
  current: string,
  emptyLabel: string,
  loaded: boolean,
): { value: string; label: string }[] {
  return [
    { value: NO_CREDENTIAL, label: emptyLabel },
    ...names.map((name) => ({ value: name, label: name })),
    ...(current !== NO_CREDENTIAL && !names.includes(current)
      ? [{ value: current, label: loaded ? `${current} (ya no existe)` : current }]
      : []),
  ];
}

/**
 * QUI-1225 (review r1 H6): selector of a credential stored in Integraciones →
 * Secretos, by name and kind. «Enviar webhook» uses it for its signing secret
 * (only `secret`, never an API key), so it is chosen, not typed.
 */
@Component({
  selector: 'app-stored-credential-picker',
  standalone: true,
  imports: [SelectorComponent],
  template: `
    <div class="flex flex-col gap-1" data-testid="stored-credential-picker">
      <app-selector
        size="sm"
        [label]="selectorLabel()"
        [required]="required()"
        [options]="options()"
        [value]="selected()"
        (valueChange)="choose($event)"
      />
      <p class="text-xs text-text-secondary">
        @if (loadError()) {
          {{ kind() === 'api_key' ? 'No pudimos cargar tus credenciales.' : 'No pudimos cargar tus secretos.' }}
        } @else if (loaded() && names().length === 0) {
          {{ kind() === 'api_key' ? 'Aún no tienes API keys' : 'Aún no tienes secretos' }}: créalos en Integraciones → Secretos.
        } @else {
          {{ helper() }}
        }
      </p>
    </div>
  `,
})
export class StoredCredentialPickerComponent implements OnInit {
  private readonly secretsApi = inject(WorkflowSecretsApiService);
  private readonly destroyRef = inject(DestroyRef);

  readonly kind = input.required<WorkflowSecretKind>();
  readonly label = input.required<string>();
  readonly value = input<string | undefined>(undefined);
  readonly required = input(false);
  readonly helper = input('El valor nunca aparece en el flujo.');
  /** QUI-1225 (F6): label of the empty choice when it means something (e.g. «Automática»). */
  readonly emptyLabel = input<string | null>(null);
  readonly valueChange = output<string | undefined>();

  readonly names = signal<string[]>([]);
  readonly loadError = signal(false);
  /** The list arrived: only then a missing saved name is known to be gone. */
  readonly loaded = signal(false);

  /** `app-selector` draws its own asterisk when required; drop the one callers add to the label. */
  readonly selectorLabel = computed(() =>
    this.required() ? this.label().replace(/\s*\*\s*$/, '') : this.label(),
  );

  readonly selected = computed(() => {
    const value = this.value();
    return typeof value === 'string' && value !== '' ? value : NO_CREDENTIAL;
  });
  readonly options = computed(() =>
    storedCredentialOptions(
      this.names(),
      this.selected(),
      this.required()
        ? this.kind() === 'api_key'
          ? 'Elige una API key'
          : 'Elige un secreto'
        : (this.emptyLabel() ?? 'Sin credencial'),
      this.loaded(),
    ),
  );

  ngOnInit(): void {
    this.secretsApi
      .list()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (rows) => {
          this.names.set(
            rows
              .filter((row) => (this.kind() === 'api_key') === (row.kind === 'api_key'))
              .map((row) => row.name),
          );
          this.loaded.set(true);
        },
        error: () => this.loadError.set(true),
      });
  }

  choose(value: string | number | null): void {
    const next = String(value ?? NO_CREDENTIAL);
    this.valueChange.emit(next === NO_CREDENTIAL ? undefined : next);
  }
}
