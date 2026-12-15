import { Component, computed, effect, input, output, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  ButtonComponent,
  InputComponent,
  SelectorComponent,
} from '../../../../../../shared/components/index';
import {
  WORKFLOW_ACTION_CATALOG,
  WorkflowActionInputSpec,
  WorkflowActionOutputKind,
  WorkflowActionMapValue,
  WorkflowAssigneeDef,
  WorkflowFieldDef,
  WorkflowVendixActionName,
  workflowActionOutputKind,
} from '../../../../../../shared/workflows/contract/workflow-contract';
import { TemplateAssignmentComponent } from '../../../../../../shared/components/template-assignment/template-assignment.component';
import type { TemplateChannel } from '../../../../../../shared/components/template-assignment/template-assignment.service';
import { DataWarning, actionTokenOptions } from '../workflow-editor-triggers.utils';
import {
  NODE_KEY_PATTERN,
  TEMPLATE_NODE_ACTIONS,
  WHATSAPP_TEMPLATE_ACTION,
  newNodeKey,
} from '../workflow-editor.utils';
import { ActionOutputMapComponent } from './action-output/action-output-map.component';
import { AssigneeEditorComponent } from './assignee-editor.component';
import { StoredCredentialPickerComponent } from './credential-picker/stored-credential-picker.component';
import { HttpActionEditorComponent } from './http-action/http-action-editor.component';

const LITERAL = '__literal__';

/** QUI-1225 (F6): actions whose `credential` input is a stored API key of the connector. */
const CONNECTOR_CREDENTIAL_ACTIONS: ReadonlySet<WorkflowVendixActionName> = new Set<WorkflowVendixActionName>([
  'vendix.telegram.send_message',
  'vendix.google_sheets.append_row',
  'vendix.email_api.send',
  'vendix.smtp.send',
  // QUI-1225 (F6, batch 2).
  'vendix.alegra.create_contact',
  'vendix.alegra.create_invoice',
  'vendix.envia.quote',
  'vendix.envia.create_guide',
  'vendix.mercadopago.payment_link',
  'vendix.mercadopago.payment_status',
]);
const NONE = '__none__';

const TYPE_HINT: Partial<Record<WorkflowActionInputSpec['type'], string>> = {
  id: 'Identificador numérico del registro',
  int: 'Número entero',
  number: 'Número',
  money: 'Monto',
  date: 'Fecha AAAA-MM-DD',
  boolean: 'Verdadero o falso',
};

interface MapKey {
  name: string;
  spec: WorkflowActionInputSpec;
}

/** `map` editor of a Vendix action: each key takes a token, a fixed text or nothing. */
@Component({
  selector: 'app-action-map-editor',
  standalone: true,
  imports: [
    FormsModule,
    ButtonComponent,
    InputComponent,
    SelectorComponent,
    AssigneeEditorComponent,
    HttpActionEditorComponent,
    ActionOutputMapComponent,
    TemplateAssignmentComponent,
    StoredCredentialPickerComponent,
  ],
  template: `
    <div class="flex flex-col gap-3" data-testid="action-map">
      @if (action() === 'vendix.http.request') {
        <app-http-action-editor
          [map]="map()"
          [outputMap]="outputMap()"
          [fields]="fields()"
          [dataWarning]="dataWarning()"
          (mapChange)="mapChange.emit($event)"
          (outputMapChange)="outputMapChange.emit($event)"
        />
      } @else {
      @for (key of keys(); track key.name) {
        @if (key.spec.type === 'assignee') {
          <div class="flex flex-col gap-2">
            <app-assignee-editor
              [label]="label(key)"
              [value]="assigneeOf(key.name)"
              [fields]="fields()"
              (valueChange)="setValue(key.name, $event)"
            />
            @if (assigneeOf(key.name)) {
              <div>
                <app-button variant="outline" size="xsm" (clicked)="setValue(key.name, undefined)">Quitar responsable</app-button>
              </div>
            }
          </div>
        } @else if (isTemplateNode(key)) {
          <div class="flex flex-col gap-2" data-testid="template-picker">
            @if (templateScopeRef(); as ref) {
              <app-template-assignment
                scope="workflow_node"
                [scopeRef]="ref"
                [channels]="templateChannels()"
                [label]="isWhatsappTemplate() ? 'Plantilla de WhatsApp' : 'Plantilla del correo'"
                description="Se envía con los datos reales del destinatario solo con el interruptor encendido."
              />
            } @else {
              <p class="text-xs text-text-secondary">Guarda el flujo para elegir la plantilla de este nodo.</p>
            }
          </div>
        } @else if (isSigningSecret(key)) {
          <app-stored-credential-picker
            kind="secret"
            [label]="label(key)"
            [required]="key.spec.required === true"
            helper="Firma cada envío; el receptor la verifica con el mismo secreto."
            [value]="literalText(key.name) || undefined"
            (valueChange)="setValue(key.name, $event)"
          />
        } @else if (isConnectorCredential(key)) {
          <app-stored-credential-picker
            kind="api_key"
            [label]="label(key)"
            [required]="key.spec.required === true"
            emptyLabel="Automática (la única API key de este servicio)"
            helper="La llave solo se envía al dominio del servicio; su valor nunca aparece en el flujo."
            [value]="literalText(key.name) || undefined"
            (valueChange)="setValue(key.name, $event)"
          />
        } @else if (key.spec.type === 'enum') {
          <app-selector
            size="sm"
            [label]="label(key)"
            [options]="enumOptions(key)"
            [value]="enumValue(key.name)"
            (valueChange)="setEnum(key.name, $event)"
          />
        } @else {
          <div class="flex flex-col gap-2">
            <app-selector
              size="sm"
              [label]="label(key)"
              [options]="optionsFor(key.spec.required === true)"
              [value]="modeOf(key.name)"
              (valueChange)="setMode(key.name, $event)"
            />
            @if (hint(key); as text) {
              <p class="text-xs text-text-secondary">{{ text }}</p>
            }
            @if (modeOf(key.name) === literal) {
              <app-input
                size="sm"
                label="Texto fijo"
                [ngModel]="literalText(key.name)"
                (ngModelChange)="setValue(key.name, $event)"
              />
            }
          </div>
        }
      }
      @if (outputKind(); as kind) {
        <app-action-output-map
          [kind]="kind"
          [outputMap]="outputMap()"
          [fields]="fields()"
          (outputMapChange)="outputMapChange.emit($event)"
        >
          <p class="text-xs text-text-secondary">Elige qué dato del resultado se guarda en cada campo del flujo.</p>
        </app-action-output-map>
      }
      }
    </div>
  `,
})
export class ActionMapEditorComponent {
  readonly action = input.required<WorkflowVendixActionName>();
  readonly map = input<Record<string, WorkflowActionMapValue>>({});
  readonly fields = input<WorkflowFieldDef[]>([]);
  /** QUI-1258: marks the data some trigger leaves empty at this step. */
  readonly dataWarning = input<DataWarning>(() => null);
  /** Result mapping (field ← path): HTTP response, or records / stock / payment link result. */
  readonly outputMap = input<Record<string, string> | undefined>(undefined);
  readonly mapChange = output<Record<string, WorkflowActionMapValue>>();
  readonly outputMapChange = output<Record<string, string> | undefined>();

  readonly literal = LITERAL;

  /**
   * QUI-1131 · Workflow definition being edited: with the node's `node_key`
   * it forms the `workflow_node` scope_ref (`<definition_id>:<node_key>`) of
   * the shared template assignment (template + «Enviar este correo/WhatsApp»
   * switch). Same identity for the email and the WhatsApp (QUI-1132) node.
   */
  readonly definitionId = input<number | null>(null);

  readonly templateScopeRef = computed(() => {
    const definitionId = this.definitionId();
    const nodeKey = this.map()['node_key'];
    return definitionId && typeof nodeKey === 'string' && nodeKey ? `${definitionId}:${nodeKey}` : null;
  });

  /** Output kind (records, stock, payment_link) of the action; `http` has its own editor. */
  readonly outputKind = computed<WorkflowActionOutputKind | null>(() => {
    const kind = workflowActionOutputKind(this.action());
    return kind === null || kind === 'http' ? null : kind;
  });

  readonly isWhatsappTemplate = computed(() => this.action() === WHATSAPP_TEMPLATE_ACTION);

  /** Channel the template node sends by. */
  readonly templateChannels = computed<TemplateChannel[]>(() =>
    this.isWhatsappTemplate() ? ['whatsapp'] : ['email'],
  );

  constructor() {
    // A template node («Enviar correo/WhatsApp con plantilla») gets a stable
    // key once, so its template assignment survives edits, reordering and new
    // versions.
    effect(() => {
      if (!TEMPLATE_NODE_ACTIONS.has(this.action())) return;
      const current = this.map()['node_key'];
      if (typeof current === 'string' && NODE_KEY_PATTERN.test(current)) return;
      untracked(() => this.setValue('node_key', newNodeKey()));
    });
  }

  /** «Enviar webhook»: its signing secret is chosen among the stored secrets (review r1 H6). */
  isSigningSecret(key: MapKey): boolean {
    return this.action() === 'vendix.webhook.send' && key.name === 'signing_secret';
  }

  /**
   * QUI-1225 (F6): the API key of an external connector (Telegram, Google
   * Sheets, Resend/SendGrid, SMTP) is chosen among the stored ones, never typed.
   */
  isConnectorCredential(key: MapKey): boolean {
    return key.name === 'credential' && CONNECTOR_CREDENTIAL_ACTIONS.has(this.action());
  }

  isTemplateNode(key: MapKey): boolean {
    return TEMPLATE_NODE_ACTIONS.has(this.action()) && key.name === 'node_key';
  }

  /** Keys the user switched to "Texto fijo" but has not typed yet. */
  private readonly pendingLiteral = signal<ReadonlySet<string>>(new Set());

  /** Every input of the registry entry: required first, then optional. */
  readonly keys = computed<MapKey[]>(() => {
    const inputs = WORKFLOW_ACTION_CATALOG[this.action()].inputs as Record<string, WorkflowActionInputSpec>;
    const all = Object.entries(inputs).map(([name, spec]) => ({ name, spec }));
    return [...all.filter((k) => k.spec.required === true), ...all.filter((k) => k.spec.required !== true)];
  });
  private readonly tokens = computed(() => actionTokenOptions(this.fields(), this.dataWarning()));

  assigneeOf(name: string): WorkflowAssigneeDef | undefined {
    const value = this.map()[name];
    return typeof value === 'object' ? (value as WorkflowAssigneeDef) : undefined;
  }

  label(key: MapKey): string {
    return `${key.spec.label}${key.spec.required === true ? ' *' : ''}`;
  }

  hint(key: MapKey): string {
    return TYPE_HINT[key.spec.type] ?? '';
  }

  enumOptions(key: MapKey): { value: string; label: string }[] {
    return [
      { value: NONE, label: key.spec.required === true ? 'Elige un valor' : 'Sin valor' },
      ...(key.spec.values ?? []).map((v) => ({ value: v, label: v })),
    ];
  }

  enumValue(name: string): string {
    const value = this.map()[name];
    return typeof value === 'string' ? value : NONE;
  }

  setEnum(name: string, value: string | number | null): void {
    const next = String(value ?? NONE);
    this.setValue(name, next === NONE ? undefined : next);
  }

  optionsFor(required: boolean): { value: string; label: string }[] {
    return [
      { value: NONE, label: required ? 'Elige un valor' : 'Sin valor' },
      { value: LITERAL, label: 'Texto fijo' },
      ...this.tokens(),
    ];
  }

  modeOf(name: string): string {
    const value = this.map()[name];
    if (value === undefined) return this.pendingLiteral().has(name) ? LITERAL : NONE;
    if (typeof value === 'string' && this.tokens().some((t) => t.value === value)) return value;
    return LITERAL;
  }

  literalText(name: string): string {
    const value = this.map()[name];
    return value === undefined || typeof value === 'object' ? '' : String(value);
  }

  setMode(name: string, mode: string | number | null): void {
    const next = String(mode ?? NONE);
    this.pendingLiteral.update((current) => {
      const copy = new Set(current);
      if (next === LITERAL) copy.add(name);
      else copy.delete(name);
      return copy;
    });
    if (next === LITERAL) {
      const current = this.map()[name];
      if (typeof current === 'string' && this.tokens().some((t) => t.value === current)) {
        this.setValue(name, '');
      }
      return;
    }
    this.setValue(name, next === NONE ? undefined : next);
  }

  setValue(name: string, value: WorkflowActionMapValue | undefined): void {
    const { [name]: _old, ...rest } = this.map();
    this.mapChange.emit(value === undefined ? rest : { ...rest, [name]: value });
  }
}
