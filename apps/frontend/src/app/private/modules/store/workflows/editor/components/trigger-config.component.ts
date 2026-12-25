import { Component, DestroyRef, computed, inject, input, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import {
  AlertBannerComponent,
  ButtonComponent,
  IconComponent,
  InputComponent,
  SelectorComponent,
} from '../../../../../../shared/components/index';
import {
  WORKFLOW_LIMITS,
  WorkflowTriggerDef,
  WorkflowWhatsappTriggerDef,
  describeCron,
  parseCron,
  triggerStage,
} from '../../../../../../shared/workflows/contract';
import { CollectionView } from '../../records/interfaces/records.interfaces';
import { RecordsApiService } from '../../records/services/records-api.service';
import {
  EditorOption,
  WHATSAPP_EVENT,
  emailTokenOptions,
  eventTokenOptions,
  recordDateFieldOptions,
  recordTokenOptions,
} from '../workflow-editor-triggers.utils';
import { WorkflowEditorStore } from '../workflow-editor.store';
import { TriggerWhatsappConfigComponent } from './trigger-whatsapp-config.component';

const CRON_PRESETS: { label: string; cron: string }[] = [
  { label: 'Cada lunes 8 a. m.', cron: '0 8 * * 1' },
  { label: 'Todos los días 8 a. m.', cron: '0 8 * * *' },
  { label: 'Día 1 de cada mes', cron: '0 8 1 * *' },
];

/** Text of the triggers without anything to fill in here. */
const KIND_NOTE: Partial<Record<WorkflowTriggerDef['kind'], string>> = {
  public_form: 'El enlace público se crea y se administra desde la lista de flujos (acción «Enlace público»).',
  webhook:
    'Los datos llegan en los campos del formulario. Tras publicar, activa la URL y el secreto en «Conexiones del flujo».',
  email: 'El buzón de este flujo se administra en «Conexiones del flujo», si la recepción de correos está disponible.',
};

/** QUI-1258 · Own configuration of ONE trigger: schedule, chats, records and the fields it fills. */
@Component({
  selector: 'app-trigger-config',
  standalone: true,
  imports: [
    FormsModule,
    AlertBannerComponent,
    ButtonComponent,
    IconComponent,
    InputComponent,
    SelectorComponent,
    TriggerWhatsappConfigComponent,
  ],
  template: `
    <div class="flex flex-col gap-3" data-testid="trigger-config">
      @if (needsAssignee()) {
        <app-alert-banner variant="warning" icon="alert-triangle" data-testid="trigger-initiator-hint">
          Con este disparador nadie inicia la solicitud: asigna la etapa donde entra a un rol, un grupo, una persona o un campo (pestaña Responsable).
        </app-alert-banner>
      }
      @if (note(); as text) {
        <p class="text-xs text-text-secondary">{{ text }}</p>
      }
      @if (schedule(); as current) {
        <app-input
          label="Expresión cron (minuto hora día mes día-semana)"
          [error]="cronError()"
          [ngModel]="current.cron"
          (ngModelChange)="patch({ cron: $event })"
        />
        <div class="flex flex-wrap gap-2" role="group" aria-label="Programaciones frecuentes">
          @for (preset of presets; track preset.cron) {
            <app-button variant="outline" size="xsm" (clicked)="patch({ cron: preset.cron })">{{ preset.label }}</app-button>
          }
        </div>
        @if (!cronError()) {
          <p class="text-xs text-text-secondary" data-testid="cron-preview">
            <app-icon name="clock" [size]="12" class="mr-1 inline" />{{ cronText() }}
          </p>
        }
      }
      @if (usesCollection()) {
        @if (otherSubject(); as other) {
          <p class="text-xs text-text-secondary">
            Este flujo trabaja sobre «{{ other }}»:
            {{ recordDate() ? 'la fecha de un registro personalizado es para flujos sin otro sujeto.' : 'no se inicia desde un registro personalizado.' }}
          </p>
        } @else {
          <app-selector
            label="Colección del registro"
            size="sm"
            data-testid="trigger-collection"
            [helpText]="collectionHelp()"
            [options]="collectionOptions()"
            [value]="collectionKey()"
            (valueChange)="setCollection($event)"
          />
          @if (collectionKey() && collectionsLoaded() && !collection()) {
            <p class="text-xs text-error">La colección «{{ collectionKey() }}» no existe o está archivada.</p>
          }
          @if (recordDate() && collection(); as c) {
            @if (dateFieldOptions().length === 0) {
              <p class="text-xs text-text-secondary">«{{ c.name }}» no tiene campos de tipo fecha.</p>
            } @else {
              <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <app-selector
                  label="Fecha del registro"
                  size="sm"
                  placeholder="Elige la fecha"
                  [options]="dateFieldOptions()"
                  [value]="recordDate()?.field ?? ''"
                  (valueChange)="setRecordField($event)"
                />
                <app-input
                  label="Días antes"
                  type="number"
                  min="0"
                  [max]="maxDaysBefore"
                  helperText="0 = el mismo día de la fecha."
                  [ngModel]="'' + (recordDate()?.days_before ?? 0)"
                  (ngModelChange)="setRecordDays($event)"
                />
              </div>
            }
          }
        }
      }
      @if (isWhatsapp()) {
        <app-trigger-whatsapp-config [value]="whatsapp()" (valueChange)="setWhatsapp($event)" />
      }
      @if (tokens(); as options) {
        @if (mappableFields().length === 0) {
          <p class="text-xs text-text-secondary">Declara campos en el formulario para llenarlos con los datos que trae este disparador.</p>
        } @else {
          <p class="text-xs font-semibold text-text-primary">Llenar campos con los datos que trae</p>
          @for (field of mappableFields(); track field.key) {
            <app-selector
              size="sm"
              [label]="field.label"
              [options]="options"
              [value]="map()[field.key] || ''"
              (valueChange)="setMap(field.key, $event)"
            />
          }
        }
      }
    </div>
  `,
})
export class TriggerConfigComponent {
  private readonly store = inject(WorkflowEditorStore);
  private readonly records = inject(RecordsApiService);
  private readonly destroyRef = inject(DestroyRef);

  readonly trigger = input.required<WorkflowTriggerDef>();

  readonly presets = CRON_PRESETS;
  readonly maxDaysBefore = WORKFLOW_LIMITS.maxRecordDateDaysBefore;

  /** Custom collections of the store; empty until loaded or when the person cannot read them. */
  readonly collections = signal<CollectionView[]>([]);
  readonly collectionsLoaded = signal(false);

  readonly note = computed(() => KIND_NOTE[this.trigger().kind] ?? null);
  readonly schedule = computed(() => {
    const t = this.trigger();
    return t.kind === 'schedule' ? t : null;
  });
  readonly cronText = computed(() => describeCron(this.schedule()?.cron ?? ''));
  readonly cronError = computed(() => {
    const parsed = parseCron(this.schedule()?.cron ?? '');
    return parsed.ok ? undefined : parsed.error;
  });

  readonly isWhatsapp = computed(() => {
    const t = this.trigger();
    return t.kind === 'event' && t.event === WHATSAPP_EVENT;
  });
  readonly whatsapp = computed(() => {
    const t = this.trigger();
    return t.kind === 'event' ? t.whatsapp : undefined;
  });

  readonly recordDate = computed(() => {
    const t = this.trigger();
    return t.kind === 'record_date' ? t : null;
  });
  /**
   * The collection belongs to the whole flow, and it is chosen where it matters:
   * a record date, and a manual start («Iniciar flujo» in the record).
   */
  readonly usesCollection = computed(() => this.recordDate() !== null || this.trigger().kind === 'manual');
  readonly collectionHelp = computed(() =>
    this.recordDate()
      ? 'Los registros de esta colección son el sujeto de cada solicitud.'
      : 'Elige una para iniciar este flujo desde sus registros. Vale para todo el flujo.',
  );
  private readonly subject = computed(() => this.store.draft()?.subject);
  readonly collectionKey = computed(() => {
    const subject = this.subject();
    return subject?.type === 'custom_record' ? (subject.collection ?? '') : '';
  });
  /** Subject type of a flow that is not about a custom record (edited elsewhere). */
  readonly otherSubject = computed(() => {
    const type = this.subject()?.type;
    return type && type !== 'none' && type !== 'custom_record' ? type : null;
  });
  readonly collection = computed(() => this.collections().find((c) => c.key === this.collectionKey()) ?? null);
  readonly collectionOptions = computed(() => {
    const key = this.collectionKey();
    const known = this.collections().map((c) => ({ value: c.key, label: c.name }));
    return [
      { value: '', label: this.recordDate() ? 'Elige la colección' : 'Ninguno' },
      ...known,
      ...(key && !known.some((o) => o.value === key) ? [{ value: key, label: key }] : []),
    ];
  });
  readonly dateFieldOptions = computed(() => recordDateFieldOptions(this.collection()?.fields ?? []));

  readonly map = computed<Record<string, string>>(() => {
    const t = this.trigger();
    return ('map' in t ? t.map : undefined) ?? {};
  });
  /** Data the trigger brings, as options of each field; null when it brings none. */
  readonly tokens = computed<EditorOption[] | null>(() => {
    const t = this.trigger();
    const none = { value: '', label: 'Sin llenar' };
    if (t.kind === 'event') return [none, ...eventTokenOptions(t.event)];
    if (t.kind === 'email') return [none, ...emailTokenOptions()];
    if (t.kind === 'record_date' && this.collection()) return [none, ...recordTokenOptions(this.collection()?.fields ?? [])];
    return null;
  });
  /** File and multiselect fields cannot be filled by a trigger (validator rule). */
  readonly mappableFields = computed(() =>
    (this.store.draft()?.fields ?? []).filter((f) => f.type !== 'file' && f.type !== 'multiselect'),
  );

  /** Its requests enter in a step assigned to «quien inicia», and nobody does. */
  readonly needsAssignee = computed(() => {
    const draft = this.store.draft();
    const t = this.trigger();
    if (!draft || t.kind === 'manual' || t.kind === 'public_form') return false;
    return triggerStage(draft, t)?.assignee?.kind === 'initiator';
  });

  constructor() {
    this.records
      .listCollections()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (rows) => {
          this.collections.set(rows);
          this.collectionsLoaded.set(true);
        },
        // Only the collection choices depend on it: the rest keeps working.
        error: () => this.collections.set([]),
      });
  }

  /** Changes part of the trigger; a key with `undefined` is removed. */
  patch(change: Record<string, unknown>): void {
    const id = this.trigger().id;
    if (!id) return;
    this.store.updateTrigger(id, (t) => {
      const next = Object.entries({ ...t, ...change }).filter(([, value]) => value !== undefined);
      return Object.fromEntries(next) as unknown as WorkflowTriggerDef;
    });
  }

  setMap(field: string, token: string | number | null): void {
    const { [field]: _old, ...rest } = this.map();
    const map = token ? { ...rest, [field]: String(token) } : rest;
    this.patch({ map: Object.keys(map).length > 0 ? map : undefined });
  }

  setWhatsapp(whatsapp: WorkflowWhatsappTriggerDef | undefined): void {
    this.patch({ whatsapp });
  }

  /** The record dates of the flow belonged to the previous collection: they take the first date of the new one. */
  setCollection(value: string | number | null): void {
    const key = value ? String(value) : '';
    if (key === this.collectionKey()) return;
    const field = recordDateFieldOptions(this.collections().find((c) => c.key === key)?.fields ?? [])[0]?.value ?? '';
    this.store.patchDefinition({
      subject: key ? { type: 'custom_record', collection: key } : undefined,
      triggers: this.store.draft()?.triggers?.map((t) => {
        if (t.kind !== 'record_date') return t;
        const { map: _map, ...rest } = t;
        return { ...rest, field };
      }),
    });
  }

  setRecordField(value: string | number | null): void {
    if (value) this.patch({ field: String(value) });
  }

  setRecordDays(value: string | number | null): void {
    const days = Math.trunc(Number(value));
    if (Number.isFinite(days)) this.patch({ days_before: Math.min(this.maxDaysBefore, Math.max(0, days)) });
  }
}
