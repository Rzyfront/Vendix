import { Component, computed, effect, inject, input, output, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';

import {
  AlertBannerComponent,
  BadgeComponent,
  ButtonComponent,
  IconComponent,
  InputComponent,
  MultiSelectorComponent,
  SelectorComponent,
  ToggleComponent,
} from '../../../../../../../shared/components/index';
import { SelectorOption } from '../../../../../../../shared/components/selector/selector.component';
import { MultiSelectorOption } from '../../../../../../../shared/components/multi-selector/multi-selector.component';
import { StoreUserMultiSelectComponent } from '../../../../../../../shared/components/store-user-multi-select/store-user-multi-select.component';
import { NotificationSoundCatalogItem } from '../../../../../../../core/services/notification-sounds-catalog.service';
import { NotificationSoundPlayerService } from '../../../../../../../core/services/notification-sound-player.service';
import { WA_TEMPLATE_STATUS_LABEL } from '../../../../../../../shared/constants/whatsapp-templates';
import { WaTemplateRow } from '../../../../customers/crm/whatsapp-templates/whatsapp-templates.interface';
import { NotificationFlowEmailPreviewComponent } from './notification-flow-email-preview.component';
import { notificationFlowParamError } from './notification-flow-params';
import { emailTestNote } from './notification-flow-test';
import {
  lockedFlowHint,
  savedParamsKey,
  savedRecipientsKey,
  savedWhatsappVariablesKey,
  whatsappEnableBlocker,
  whatsappVariablesSaveBlocker,
} from './notification-flow-state';
import {
  FLOW_SOUND_DEFAULT,
  FLOW_SOUND_NONE,
  NotificationFlow,
  NotificationFlowPatch,
  NotificationFlowTestChannel,
  NotificationFlowWhatsappVariablesPatch,
} from './notification-flows.interface';

export interface FlowTemplateOption {
  id: number;
  name: string;
  /** Inactive templates are listed only to name the one a flow still has saved. */
  active?: boolean;
}

export interface FlowRoleOption {
  id: number;
  name: string;
}

/** «Notificación por defecto de Vendix» in the email template selector. */
const DEFAULT_EMAIL = 0;
/** «Sin plantilla» in the WhatsApp template selector. */
const NO_TEMPLATE = 0;

const ATTENTION_TEXT: Record<string, string> = {
  whatsapp_disconnected: 'Se desconectó el número de WhatsApp de la tienda.',
  template_not_approved: 'La plantilla de WhatsApp dejó de estar aprobada.',
  template_variables_unassigned:
    'A la plantilla de WhatsApp le faltan datos del aviso en sus variables (alguien las cambió).',
};

/**
 * QUI-1196 · Detailed configuration of one flow (ticket §2 and §4): bell,
 * sound, email with its template, recipients, params, WhatsApp and test.
 * Every change goes up as a `patch`; the parent saves it and gives back the
 * flow as the server left it.
 */
@Component({
  selector: 'app-notification-flow-detail',
  standalone: true,
  imports: [
    FormsModule,
    RouterLink,
    AlertBannerComponent,
    BadgeComponent,
    ButtonComponent,
    IconComponent,
    InputComponent,
    MultiSelectorComponent,
    SelectorComponent,
    ToggleComponent,
    StoreUserMultiSelectComponent,
    NotificationFlowEmailPreviewComponent,
  ],
  templateUrl: './notification-flow-detail.component.html',
})
export class NotificationFlowDetailComponent {
  private readonly soundPlayer = inject(NotificationSoundPlayerService);

  readonly flow = input.required<NotificationFlow>();
  readonly busy = input(false);
  /** A test of this flow is on its way: its buttons wait (r2 H16). */
  readonly testing = input(false);
  readonly whatsappConnected = input(false);
  readonly sounds = input<NotificationSoundCatalogItem[]>([]);
  readonly defaultSoundId = input<string | null>(null);
  readonly soundVolume = input(70);
  readonly soundsMuted = input(false);
  readonly emailTemplates = input<FlowTemplateOption[]>([]);
  readonly whatsappTemplates = input<WaTemplateRow[]>([]);
  readonly roles = input<FlowRoleOption[]>([]);
  /** Lists the parent could not read (r3 H13). */
  readonly emailTemplatesFailed = input(false);
  readonly whatsappTemplatesFailed = input(false);
  readonly rolesFailed = input(false);

  readonly patch = output<NotificationFlowPatch>();
  readonly test = output<NotificationFlowTestChannel>();
  readonly assignVariables = output<NotificationFlowWhatsappVariablesPatch>();
  readonly retryChoices = output<void>();

  readonly previewOpen = signal(false);

  // ── Drafts saved with their own button (several clicks make one change) ──
  readonly roleDraft = signal<number[]>([]);
  readonly userDraft = signal<number[]>([]);
  readonly paramDraft = signal<Record<string, number>>({});
  readonly variableDraft = signal<Record<string, string>>({});

  // Saved values as comparable keys: a new copy of the flow (another field
  // saved, a group reload) does not wipe what the person is choosing (r2 H7).
  private readonly recipientsKey = computed(() => savedRecipientsKey(this.flow()));
  private readonly paramsKey = computed(() => savedParamsKey(this.flow()));
  private readonly variablesKey = computed(() => savedWhatsappVariablesKey(this.flow()));

  constructor() {
    effect(() => {
      this.recipientsKey();
      untracked(() => {
        const flow = this.flow();
        this.roleDraft.set([...(flow.recipients?.role_ids ?? [])]);
        this.userDraft.set([...(flow.recipients?.user_ids ?? [])]);
      });
    });
    effect(() => {
      this.paramsKey();
      untracked(() =>
        this.paramDraft.set(Object.fromEntries(this.flow().params.map((p) => [p.key, p.value]))),
      );
    });
    effect(() => {
      this.variablesKey();
      untracked(() =>
        this.variableDraft.set(
          Object.fromEntries((this.flow().whatsapp_variables ?? []).map((v) => [v.key, v.token])),
        ),
      );
    });
  }

  readonly isAdmin = computed(() => this.flow().audience === 'admin');
  readonly locked = computed(() => this.flow().lock !== null);
  readonly lockHint = computed(() => lockedFlowHint(this.flow()));
  /** The bell of this notice plays a sound (the server knows which emitters can, r3 H8). */
  readonly takesSound = computed(() => this.isAdmin() && this.flow().takes_sound);
  /** Customer notices with a lock always go out by email (S1.13). */
  readonly emailLocked = computed(() => this.locked() && !this.isAdmin());

  // ── Sound ──
  readonly soundOptions = computed<SelectorOption[]>(() => {
    const fallback = this.sounds().find((s) => s.id === this.defaultSoundId());
    return [
      {
        value: FLOW_SOUND_DEFAULT,
        label: fallback
          ? `Sonido por defecto (${fallback.name})`
          : 'Sonido por defecto (la tienda no tiene sonido)',
      },
      { value: FLOW_SOUND_NONE, label: 'Sin sonido' },
      ...this.sounds().map((s) => ({ value: s.id, label: s.name })),
      // A saved sound no longer in the catalog shows as such, not as an empty selector (r6 H16).
      ...(this.missingSound() ? [{ value: this.missingSound()!, label: '(ya no existe)' }] : []),
    ];
  });

  /** The saved sound of the notice when the catalog no longer has it. */
  private readonly missingSound = computed<string | null>(() => {
    const sound = this.flow().sound;
    if (sound === FLOW_SOUND_DEFAULT || sound === FLOW_SOUND_NONE || !this.sounds().length) return null;
    return this.sounds().some((s) => s.id === sound) ? null : sound;
  });

  /** Catalog sound that would play, or `null` when the notice is silent. */
  readonly effectiveSound = computed<NotificationSoundCatalogItem | null>(() => {
    const sound = this.flow().sound;
    if (sound === FLOW_SOUND_NONE) return null;
    const id = sound === FLOW_SOUND_DEFAULT ? this.defaultSoundId() : sound;
    return this.sounds().find((s) => s.id === id) ?? null;
  });

  // ── Email ──
  readonly emailTemplateValue = computed<number>(() => {
    const template = this.flow().email_template;
    return template?.enabled ? template.template_id : DEFAULT_EMAIL;
  });

  readonly emailTemplateOptions = computed<SelectorOption[]>(() => {
    const saved = this.emailTemplateValue();
    const listed = this.emailTemplates().find((t) => t.id === saved);
    return [
      { value: DEFAULT_EMAIL, label: 'Notificación por defecto de Vendix' },
      ...this.emailTemplates()
        .filter((t) => t.active !== false)
        .map((t) => ({ value: t.id, label: t.name })),
      // The saved template is never an empty selector (r3 H13): inactive,
      // deleted or a list that did not load, it stays visible and disabled.
      ...(saved !== DEFAULT_EMAIL && listed?.active !== true
        ? [{ value: saved, label: savedTemplateLabel(listed?.name, this.emailTemplatesFailed()), disabled: true }]
        : []),
    ];
  });

  /** Variables every template of this notice must use, with their label. */
  readonly requiredVariables = computed(() => {
    const flow = this.flow();
    return flow.required_tokens.map(
      (token) => flow.variables.find((v) => v.token === token) ?? { token, label: token, sample: '' },
    );
  });

  /** When the e-mail test is a sample of the default e-mail, shown under the test buttons. */
  readonly emailTestHint = computed(() =>
    emailTestNote(this.flow(), this.emailTemplateValue() === DEFAULT_EMAIL),
  );

  // ── Recipients ──
  readonly roleOptions = computed<MultiSelectorOption[]>(() =>
    this.roles().map((role) => ({ value: role.id, label: role.name })),
  );

  readonly recipientsDirty = computed(() => {
    const saved = this.flow().recipients;
    return (
      !sameIds(this.roleDraft(), saved?.role_ids ?? []) ||
      !sameIds(this.userDraft(), saved?.user_ids ?? [])
    );
  });

  readonly recipientsText = computed(() => {
    const flow = this.flow();
    if (!flow.channels.in_app && !flow.channels.email) {
      // Vendix mails the organization itself (r4 H3).
      return 'Vendix lo envía al correo de la cuenta de la organización.';
    }
    if (flow.delivery === 'broadcast' && flow.lock) {
      // r3 H1: a locked notice keeps reaching everyone.
      return 'Lo recibe todo el personal de la tienda. Es un aviso con candado: no se puede limitar a algunos roles o personas.';
    }
    if (flow.delivery === 'broadcast') {
      return 'Sin elegir roles ni personas, lo recibe todo el personal de la tienda, como hasta hoy.';
    }
    if (flow.default_recipients === 'store_admins') {
      return 'Les llega a los dueños y administradores de la tienda. No se cambia aquí.';
    }
    // r4 H5 (D87): a targeted notice belongs to one person; choosing others would send them someone else's task.
    return 'Le llega a la persona relacionada con el aviso (por ejemplo, el responsable de la tarea o quien atiende la mesa). No se cambia aquí porque el aviso es de esa persona.';
  });

  // ── Params ──
  readonly paramErrors = computed<Record<string, string>>(() => {
    const errors: Record<string, string> = {};
    for (const param of this.flow().params) {
      const error = notificationFlowParamError(param, this.paramDraft()[param.key]);
      if (error) errors[param.key] = error;
    }
    return errors;
  });

  readonly paramsDirty = computed(() =>
    this.flow().params.some((p) => this.paramDraft()[p.key] !== p.value),
  );

  readonly paramsValid = computed(() => Object.keys(this.paramErrors()).length === 0);

  // ── WhatsApp ──
  readonly usableWhatsappTemplates = computed(() =>
    this.whatsappTemplates().filter((t) => t.status === 'APPROVED' && !t.send_blocker),
  );

  /** Pending, rejected or not sendable: shown apart, disabled, with their state. */
  readonly unusableWhatsappTemplates = computed(() =>
    this.whatsappTemplates()
      .filter((t) => t.status !== 'APPROVED' || !!t.send_blocker)
      .map((t) => ({
        id: t.id,
        name: `${t.name} (${t.language})`,
        state: t.status === 'APPROVED' ? 'No se puede enviar' : WA_TEMPLATE_STATUS_LABEL[t.status],
        detail: t.send_blocker ?? t.rejection_reason,
      })),
  );

  readonly whatsappTemplateId = computed(() => this.flow().whatsapp_template?.template_id ?? null);

  readonly whatsappOptions = computed<SelectorOption[]>(() => {
    const saved = this.whatsappTemplateId();
    const current = this.unusableWhatsappTemplates().find((t) => t.id === saved);
    const missing = saved !== null && !this.whatsappTemplates().some((t) => t.id === saved);
    return [
      { value: NO_TEMPLATE, label: 'Sin plantilla' },
      ...this.usableWhatsappTemplates().map((t) => ({
        value: t.id,
        label: `${t.name} (${t.language})`,
      })),
      // The saved template stopped being usable: it stays visible, disabled, with its state.
      ...(current
        ? [{ value: current.id, label: `${current.name} · ${current.state}`, disabled: true }]
        : []),
      ...(missing && saved !== null
        ? [{ value: saved, label: savedTemplateLabel(undefined, this.whatsappTemplatesFailed()), disabled: true }]
        : []),
    ];
  });

  /** Why WhatsApp cannot be switched on now (same rules as the server), or `null`. */
  readonly whatsappBlocker = computed(() =>
    whatsappEnableBlocker(
      this.flow(),
      new Set(this.usableWhatsappTemplates().map((t) => t.id)),
      !this.whatsappTemplatesFailed(),
    ),
  );

  /** Lists of this detail that did not load, named for the retry banner. */
  readonly failedLists = computed(() => {
    const flow = this.flow();
    const names: string[] = [];
    if (this.emailTemplatesFailed() && flow.channels.email && flow.templates) names.push('plantillas de correo');
    if (this.whatsappTemplatesFailed() && flow.channels.whatsapp) names.push('plantillas de WhatsApp');
    if (this.rolesFailed() && this.isAdmin() && flow.delivery === 'broadcast' && !flow.lock) names.push('roles');
    return names;
  });

  /** «Texto fijo» plus every data of the notice, for each variable of the template. */
  readonly variableOptions = computed<SelectorOption[]>(() =>
    this.flow().variables.map((v) => ({ value: v.token, label: v.label })),
  );

  /** Variables of the template with the data chosen in the draft. */
  readonly whatsappVariables = computed(() => {
    const flow = this.flow();
    const draft = this.variableDraft();
    const tokens = new Set(flow.variables.map((v) => v.token));
    return (flow.whatsapp_variables ?? []).map((slot, index) => {
      const token = draft[slot.key] ?? slot.token;
      return {
        key: slot.key,
        position: index + 1,
        example: slot.example,
        token,
        assigned: tokens.has(token),
        options: [
          { value: '', label: slot.example ? `Texto fijo: «${slot.example}»` : 'Texto fijo' },
          ...this.variableOptions(),
          // A binding to data this notice lacks stays visible so it can be replaced.
          ...(token && !tokens.has(token)
            ? [{ value: token, label: `${token} (este aviso no tiene ese dato)`, disabled: true }]
            : []),
        ],
      };
    });
  });

  /** «Guardar variables» waits while WhatsApp is on and a variable has no data (r3 H2). */
  readonly variablesSaveBlocker = computed(() =>
    whatsappVariablesSaveBlocker(this.flow(), this.whatsappVariables()),
  );

  readonly variablesDirty = computed(() =>
    (this.flow().whatsapp_variables ?? []).some(
      (slot) => (this.variableDraft()[slot.key] ?? slot.token) !== slot.token,
    ),
  );

  readonly attentionText = computed(() => {
    const reason = this.flow().attention_reason;
    return (reason && ATTENTION_TEXT[reason]) || 'WhatsApp dejó de cumplir los requisitos para enviar.';
  });

  /** How a variable is written in a template: `{{account.reset_url}}`. */
  tokenText(token: string): string {
    return `{{${token}}}`;
  }

  // ── Actions ──
  setInApp(value: boolean): void {
    this.patch.emit({ in_app: value });
  }

  setSound(value: string | number | null): void {
    if (typeof value === 'string' && value !== this.flow().sound) this.patch.emit({ sound: value });
  }

  listen(): void {
    const sound = this.effectiveSound();
    if (sound) this.soundPlayer.preview(sound.url, this.soundVolume());
  }

  setEmail(value: boolean): void {
    this.patch.emit({ email_enabled: value });
  }

  setEmailTemplate(value: string | number | null): void {
    const id = Number(value ?? DEFAULT_EMAIL);
    if (id === this.emailTemplateValue()) return;
    this.patch.emit({ email_template_id: id === DEFAULT_EMAIL ? null : id });
  }

  setRoles(value: (string | number)[]): void {
    this.roleDraft.set(value.map(Number));
  }

  setUsers(value: number[] | null): void {
    this.userDraft.set(value ?? []);
  }

  saveRecipients(): void {
    const role_ids = this.roleDraft();
    const user_ids = this.userDraft();
    this.patch.emit({
      recipients: role_ids.length || user_ids.length ? { role_ids, user_ids } : null,
    });
  }

  resetRecipients(): void {
    this.patch.emit({ recipients: null });
  }

  setParam(key: string, value: unknown): void {
    const number = value === '' || value === null ? Number.NaN : Number(value);
    this.paramDraft.update((draft) => ({ ...draft, [key]: number }));
  }

  saveParams(): void {
    if (!this.paramsValid()) return;
    const changed = Object.fromEntries(
      this.flow()
        .params.filter((p) => this.paramDraft()[p.key] !== p.value)
        .map((p) => [p.key, this.paramDraft()[p.key]]),
    );
    this.patch.emit({ params: changed });
  }

  setWhatsapp(value: boolean): void {
    this.patch.emit({ whatsapp_enabled: value });
  }

  setVariable(key: string, value: string | number | null): void {
    this.variableDraft.update((draft) => ({ ...draft, [key]: String(value ?? '') }));
  }

  saveVariables(): void {
    const template_id = this.whatsappTemplateId();
    if (template_id === null || this.variablesSaveBlocker()) return;
    const saved = new Map((this.flow().whatsapp_variables ?? []).map((v) => [v.key, v.token]));
    const variables = Object.fromEntries(
      Object.entries(this.variableDraft()).filter(([key, token]) => saved.get(key) !== token),
    );
    this.assignVariables.emit({ template_id, variables });
  }

  setWhatsappTemplate(value: string | number | null): void {
    const id = Number(value ?? NO_TEMPLATE) || null;
    if (id === this.whatsappTemplateId()) return;
    this.patch.emit({ whatsapp_template_id: id });
  }
}

function savedTemplateLabel(name: string | undefined, listFailed: boolean): string {
  if (name) return `${name} (inactiva)`;
  return listFailed ? 'Plantilla guardada (no se pudo cargar la lista)' : 'Plantilla guardada (ya no existe)';
}

function sameIds(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(b);
  return a.every((id) => set.has(id));
}
