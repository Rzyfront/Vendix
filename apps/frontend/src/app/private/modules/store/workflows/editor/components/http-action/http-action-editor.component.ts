import { NgTemplateOutlet } from '@angular/common';
import { Component, DestroyRef, OnInit, computed, inject, input, output, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import {
  ButtonComponent,
  IconComponent,
  InputComponent,
  SelectorComponent,
  TextareaComponent,
} from '../../../../../../../shared/components/index';
import {
  WORKFLOW_ACTION_CATALOG,
  WORKFLOW_LIMITS,
  WorkflowActionInputSpec,
  WorkflowActionMapValue,
  WorkflowFieldDef,
} from '../../../../../../../shared/workflows/contract/workflow-contract';
import { WorkflowSecretsApiService } from '../../../secrets/workflow-secrets-api.service';
import { DataWarning, actionTokenOptions } from '../../workflow-editor-triggers.utils';
import { ActionOutputMapComponent } from '../action-output/action-output-map.component';
import { NO_CREDENTIAL, storedCredentialOptions } from '../credential-picker/stored-credential-picker.component';
import { HttpActionTestComponent } from './http-action-test.component';
import { HttpTextKey, appendToken } from './http-action.utils';

const NONE = NO_CREDENTIAL;

/** Editor of the `vendix.http.request` action: request, secrets, response mapping and test. */
@Component({
  selector: 'app-http-action-editor',
  standalone: true,
  imports: [
    FormsModule,
    NgTemplateOutlet,
    ButtonComponent,
    IconComponent,
    InputComponent,
    SelectorComponent,
    TextareaComponent,
    HttpActionTestComponent,
    ActionOutputMapComponent,
  ],
  template: `
    <div class="flex flex-col gap-3" data-testid="http-action">
      <div class="grid grid-cols-1 gap-2 sm:grid-cols-[10rem_1fr]">
        <app-selector
          size="sm"
          label="Método *"
          [options]="methodOptions"
          [value]="method()"
          (valueChange)="setMethod($event)"
        />
        <app-input
          size="sm"
          label="URL *"
          placeholder="https://api.tu-crm.com/clientes"
          helperText="Pública (http o https). Las direcciones privadas se bloquean."
          [ngModel]="text('url')"
          (ngModelChange)="setText('url', $event)"
        />
      </div>
      <ng-container *ngTemplateOutlet="inserts; context: { key: 'url' }" />

      <div class="flex flex-col gap-1" data-testid="http-credential">
        <app-selector
          size="sm"
          label="Credencial"
          [options]="credentialOptions()"
          [value]="credential()"
          (valueChange)="setCredential($event)"
        />
        <p class="text-xs text-text-secondary">
          @if (secretsError()) {
            No pudimos cargar tus credenciales.
          } @else if (secretsLoaded() && apiKeyNames().length === 0) {
            Aún no tienes API keys: créalas en Integraciones → Secretos.
          } @else {
            Se agrega sola al pedido; el valor nunca aparece en el flujo.
          }
        </p>
      </div>

      <app-textarea
        label="Encabezados"
        [rows]="3"
        placeholder="Authorization: Bearer {{ '{{secrets.CRM_TOKEN}}' }}"
        helperText="Uno por línea, con el formato Nombre: valor."
        [ngModel]="text('headers')"
        (ngModelChange)="setText('headers', $event)"
      />
      <ng-container *ngTemplateOutlet="inserts; context: { key: 'headers' }" />

      <app-textarea
        label="Cuerpo"
        [rows]="5"
        [readonly]="method() === 'GET'"
        [helperText]="method() === 'GET' ? 'Una llamada GET no lleva cuerpo.' : 'Texto o JSON. Si es JSON se envía como application/json.'"
        [ngModel]="text('body')"
        (ngModelChange)="setText('body', $event)"
      />
      @if (method() !== 'GET') {
        <ng-container *ngTemplateOutlet="inserts; context: { key: 'body' }" />
      }

      <app-input
        size="sm"
        type="number"
        label="Tiempo máximo (segundos)"
        min="1"
        [max]="maxTimeout"
        [helperText]="'De 1 a ' + maxTimeout + '. Si no pones nada, son 10 segundos.'"
        [ngModel]="timeout()"
        (ngModelChange)="setTimeoutSeconds($event)"
      />

      <app-action-output-map
        kind="http"
        title="Guardar la respuesta en campos"
        [outputMap]="outputMap()"
        [fields]="fields()"
        (outputMapChange)="outputMapChange.emit($event)"
      >
        <p class="text-xs text-text-secondary" data-testid="http-output">
          Rutas: <span class="font-mono">status</span>, <span class="font-mono">body</span>,
          <span class="font-mono">body.id</span>, <span class="font-mono">body.items.0.name</span>,
          <span class="font-mono">headers.x-request-id</span>.
        </p>
      </app-action-output-map>

      <app-http-action-test [map]="map()" [output]="outputMap() ?? {}" [fields]="fields()" />
    </div>

    <ng-template #inserts let-key="key">
      <div class="flex flex-wrap items-center gap-1" [attr.data-testid]="'insert-' + key">
        <span class="text-xs text-text-secondary">Insertar:</span>
        @for (name of secretNames(); track name) {
          <app-button variant="outline" size="xsm" (clicked)="insertSecret(key, name)">
            <app-icon name="key-round" [size]="12" slot="icon" />
            {{ name }}
          </app-button>
        }
        @for (token of tokens(); track token.value) {
          <app-button variant="outline-secondary" size="xsm" (clicked)="insert(key, token.value)">{{ token.label }}</app-button>
        }
        @if (secretsError()) {
          <span class="text-xs text-text-secondary">No pudimos cargar tus secretos.</span>
        } @else if (secretsLoaded() && secretNames().length === 0) {
          <span class="text-xs text-text-secondary">Aún no tienes secretos: créalos en Integraciones → Secretos.</span>
        }
      </div>
    </ng-template>
  `,
})
export class HttpActionEditorComponent implements OnInit {
  private readonly secretsApi = inject(WorkflowSecretsApiService);
  private readonly destroyRef = inject(DestroyRef);

  readonly map = input<Record<string, WorkflowActionMapValue>>({});
  readonly outputMap = input<Record<string, string> | undefined>(undefined);
  readonly fields = input<WorkflowFieldDef[]>([]);
  /** QUI-1258: marks the data some trigger leaves empty at this step. */
  readonly dataWarning = input<DataWarning>(() => null);
  readonly mapChange = output<Record<string, WorkflowActionMapValue>>();
  readonly outputMapChange = output<Record<string, string> | undefined>();

  readonly maxTimeout = WORKFLOW_LIMITS.maxHttpTimeoutSeconds;
  readonly methodOptions = [
    { value: NONE, label: 'Elige un método' },
    ...(
      (WORKFLOW_ACTION_CATALOG['vendix.http.request'].inputs as Record<string, WorkflowActionInputSpec>)['method']
        .values ?? []
    ).map((v) => ({ value: v, label: v })),
  ];

  readonly secretNames = signal<string[]>([]);
  readonly secretsError = signal(false);
  /** The secrets list arrived: only then a missing saved credential is known to be gone. */
  readonly secretsLoaded = signal(false);
  readonly apiKeyNames = signal<string[]>([]);

  readonly tokens = computed(() => actionTokenOptions(this.fields(), this.dataWarning()));
  readonly credential = computed(() => {
    const value = this.map()['credential'];
    return typeof value === 'string' && value !== '' ? value : NONE;
  });
  readonly credentialOptions = computed(() =>
    storedCredentialOptions(this.apiKeyNames(), this.credential(), 'Sin credencial', this.secretsLoaded()),
  );
  readonly method = computed(() => {
    const value = this.map()['method'];
    return typeof value === 'string' && value !== '' ? value : NONE;
  });
  readonly timeout = computed(() => {
    const value = this.map()['timeout_seconds'];
    return value === undefined ? '' : String(value);
  });

  ngOnInit(): void {
    this.secretsApi
      .list()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (secrets) => {
          this.secretNames.set(secrets.filter((s) => s.kind !== 'api_key').map((s) => s.name));
          this.apiKeyNames.set(secrets.filter((s) => s.kind === 'api_key').map((s) => s.name));
          this.secretsLoaded.set(true);
        },
        error: () => this.secretsError.set(true),
      });
  }

  text(key: HttpTextKey): string {
    const value = this.map()[key];
    return typeof value === 'string' ? value : '';
  }

  private setKey(name: string, value: WorkflowActionMapValue | undefined): void {
    const { [name]: _old, ...rest } = this.map();
    this.mapChange.emit(value === undefined ? rest : { ...rest, [name]: value });
  }

  setCredential(value: string | number | null): void {
    const next = String(value ?? NONE);
    this.setKey('credential', next === NONE ? undefined : next);
  }

  setMethod(value: string | number | null): void {
    const next = String(value ?? NONE);
    if (next === NONE) return this.setKey('method', undefined);
    if (next === 'GET') {
      const { method: _m, body: _b, ...rest } = this.map();
      this.mapChange.emit({ ...rest, method: next });
      return;
    }
    this.setKey('method', next);
  }

  setText(key: HttpTextKey, value: string): void {
    this.setKey(key, value === '' || value == null ? undefined : value);
  }

  insert(key: HttpTextKey, token: string): void {
    this.setText(key, appendToken(this.text(key), token, key));
  }

  insertSecret(key: HttpTextKey, name: string): void {
    this.insert(key, `{{secrets.${name}}}`);
  }

  setTimeoutSeconds(raw: unknown): void {
    const parsed = Number(raw);
    this.setKey('timeout_seconds', raw === '' || raw === null || !Number.isFinite(parsed) ? undefined : Math.trunc(parsed));
  }
}
