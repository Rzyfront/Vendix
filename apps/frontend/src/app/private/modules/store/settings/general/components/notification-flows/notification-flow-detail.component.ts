import { ChangeDetectionStrategy, Component, computed, inject, input, model, output, signal } from '@angular/core';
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
import { WaTemplateRow } from '../../../templates/whatsapp/lib/whatsapp-templates.interface';
import { NotificationFlowEmailPreviewComponent } from './notification-flow-email-preview.component';
import { NoticeRecipientsComponent } from '../notice-recipients/notice-recipients.component';
import { notificationFlowParamError } from './notification-flow-params';
import { emailTestNote } from './notification-flow-test';
import {
  flowCanChooseRecipients,
  flowPlayedSound,
  flowRecipientsResetLabel,
  flowRecipientsText,
  lockedFlowHint,
  NotificationFlowDraft,
  flowAttentionText,
  pruneFlowDraft,
  savedParamsKey,
  savedRecipientsKey,
  savedTemplateLabel,
  savedWhatsappVariablesKey,
  templateListState,
  whatsappEnableBlocker,
  whatsappVariablesSaveBlocker,
  sameNumberIds,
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

/** Lists the person has no permission to read (they are not requested). */
export interface ForbiddenChoiceLists {
  email: boolean;
  whatsapp: boolean;
  roles: boolean;
}

const NO_FORBIDDEN_LISTS: ForbiddenChoiceLists = { email: false, whatsapp: false, roles: false };

export interface FlowRoleOption {
  id: number;
  name: string;
}

/** «Notificación por defecto de Vendix» in the email template selector. */
const DEFAULT_EMAIL = 0;
/** «Sin plantilla» in the WhatsApp template selector. */
const NO_TEMPLATE = 0;

/**
 * QUI-1196 · Detailed configuration of one flow (ticket §2 and §4): bell,
 * sound, email with its template, recipients, params, WhatsApp and test.
 * Every change goes up as a `patch`; the parent saves it and gives back the
 * flow as the server left it.
 */
@Component({
  selector: 'app-notification-flow-detail',
  changeDetection: ChangeDetectionStrategy.OnPush,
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
    NoticeRecipientsComponent,
  ],
  templateUrl: './notification-flow-detail.component.html',
})
export class NotificationFlowDetailComponent {
  private readonly soundPlayer = inject(NotificationSoundPlayerService);

  readonly flow = input.required<NotificationFlow>();
  readonly busy = input(false);
  /** The person can read the screen but not change it (no `store:settings:update`). */
  readonly readOnly = input(false);
  /** Every control waits while saving and stays off for a read-only person. */
  readonly blocked = computed(() => this.busy() || this.readOnly());
  /** A test of this flow is on its way: its buttons wait. */
  readonly testing = input(false);
  readonly whatsappConnected = input(false);
  readonly sounds = input<NotificationSoundCatalogItem[]>([]);
  readonly defaultSoundId = input<string | null>(null);
  readonly soundVolume = input(70);
  readonly soundsMuted = input(false);
  readonly emailTemplates = input<FlowTemplateOption[]>([]);
  readonly whatsappTemplates = input<WaTemplateRow[]>([]);
  readonly roles = input<FlowRoleOption[]>([]);
  /** Lists the parent could not read. */
  readonly emailTemplatesFailed = input(false);
  readonly whatsappTemplatesFailed = input(false);
  readonly rolesFailed = input(false);
  /** Of those, the ones the person has no permission to read: no «Reintentar». */
  readonly forbiddenLists = input<ForbiddenChoiceLists>(NO_FORBIDDEN_LISTS);
  /** Lists already read: while one is on its way the detail says «Cargando plantillas…». */
  readonly emailTemplatesLoaded = input(true);
  readonly whatsappTemplatesLoaded = input(true);

  readonly patch = output<NotificationFlowPatch>();
  readonly test = output<NotificationFlowTestChannel>();
  readonly assignVariables = output<NotificationFlowWhatsappVariablesPatch>();
  readonly retryChoices = output<void>();
  /** Unsaved edits lifted to the parent so collapsing or filtering preserves them. */
  readonly draft = model<NotificationFlowDraft | null>(null);

  readonly previewOpen = signal(false);

  // Saved values as comparable keys: a new copy of the flow (another field
  // saved, a group reload) does not wipe what the person is choosing.
  private readonly recipientsKey = computed(() => savedRecipientsKey(this.flow()));
  private readonly paramsKey = computed(() => savedParamsKey(this.flow()));
  private readonly variablesKey = computed(() => savedWhatsappVariablesKey(this.flow()));

  // ── Drafts saved with their own button (several clicks make one change) ──
  readonly roleDraft = computed<number[]>(() => {
    const saved = this.draft()?.recipients;
    return saved && saved.savedKey === this.recipientsKey()
      ? saved.role_ids
      : [...(this.flow().recipients?.role_ids ?? [])];
  });

  readonly userDraft = computed<number[]>(() => {
    const saved = this.draft()?.recipients;
    return saved && saved.savedKey === this.recipientsKey()
      ? saved.user_ids
      : [...(this.flow().recipients?.user_ids ?? [])];
  });

  readonly paramDraft = computed<Record<string, number>>(() => {
    const saved = this.draft()?.params;
    return saved && saved.savedKey === this.paramsKey()
      ? saved.values
      : Object.fromEntries(this.flow().params.map((p) => [p.key, p.value]));
  });

  readonly variableDraft = computed<Record<string, string>>(() => {
    const saved = this.draft()?.variables;
    return saved && saved.savedKey === this.variablesKey()
      ? saved.values
      : Object.fromEntries((this.flow().whatsapp_variables ?? []).map((v) => [v.key, v.token]));
  });

  private updateDraft(change: Partial<NotificationFlowDraft>): void {
    const current = pruneFlowDraft(this.draft(), this.flow()) ?? {};
    this.draft.set(pruneFlowDraft({ ...current, ...change }, this.flow()));
  }

  readonly isAdmin = computed(() => this.flow().audience === 'admin');
  readonly locked = computed(() => this.flow().lock !== null);
  readonly lockHint = computed(() => lockedFlowHint(this.flow()));
  /** The bell of this notice plays a sound (the server knows which emitters can). */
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
      // A saved sound not in the list shows as such, not as an empty selector:
      // while the catalog loads, and when it is gone (the bell plays the default).
      ...(this.unlistedSound()
        ? [{ value: this.unlistedSound()!, label: this.sounds().length ? this.missingSoundLabel() : 'Cargando sonidos…' }]
        : []),
    ];
  });

  /** The saved sound of the notice when the list does not hold it (loading, or gone). */
  private readonly unlistedSound = computed<string | null>(() => {
    const sound = this.flow().sound;
    if (sound === FLOW_SOUND_DEFAULT || sound === FLOW_SOUND_NONE) return null;
    return this.sounds().some((s) => s.id === sound) ? null : sound;
  });

  /** A sound gone from the catalog: the bell plays the store default instead. */
  private readonly missingSoundLabel = computed(() => {
    const fallback = this.sounds().find((s) => s.id === this.defaultSoundId());
    return fallback
      ? `Ya no existe; suena el sonido por defecto (${fallback.name})`
      : 'Ya no existe; no suena (la tienda no tiene sonido)';
  });

  /** Catalog sound the bell plays, as the live bell picks it, or `null` when silent. */
  readonly effectiveSound = computed<NotificationSoundCatalogItem | null>(() =>
    flowPlayedSound(this.flow().sound, this.defaultSoundId(), this.sounds()),
  );

  // ── Email ──
  readonly emailTemplateValue = computed<number>(() => {
    const template = this.flow().email_template;
    return template?.enabled ? template.template_id : DEFAULT_EMAIL;
  });

  /**
   * A saved store template is previewed from the template library, which
   * needs `store:email_templates:read`: without it the button stays off
   * instead of ending in a 403. The default email needs no permission.
   */
  readonly emailPreviewForbidden = computed(
    () => this.emailTemplateValue() !== DEFAULT_EMAIL && this.forbiddenLists().email,
  );
  readonly emailPreviewLabel = computed(() => {
    if (this.emailPreviewForbidden()) return 'Vista previa no disponible: no tienes permiso para ver las plantillas de correo';
    return this.emailTemplateValue() === DEFAULT_EMAIL
      ? 'Vista previa del correo por defecto con datos de ejemplo'
      : 'Vista previa de la plantilla con datos de ejemplo';
  });

  readonly emailListState = computed(() =>
    templateListState(this.emailTemplatesLoaded(), this.emailTemplatesFailed()),
  );
  readonly whatsappListState = computed(() =>
    templateListState(this.whatsappTemplatesLoaded(), this.whatsappTemplatesFailed()),
  );

  readonly emailTemplateOptions = computed<SelectorOption[]>(() => {
    const saved = this.emailTemplateValue();
    const listed = this.emailTemplates().find((t) => t.id === saved);
    return [
      {
        value: DEFAULT_EMAIL,
        label: this.flow().default_email ? 'Notificación por defecto de Vendix' : 'Sin plantilla: no se envía correo',
      },
      ...this.emailTemplates()
        .filter((t) => t.active !== false)
        .map((t) => ({ value: t.id, label: t.name })),
      // The saved template is never an empty selector: inactive,
      // deleted or a list that did not load, it stays visible and disabled.
      ...(saved !== DEFAULT_EMAIL && listed?.active !== true
        ? [{ value: saved, label: savedTemplateLabel(listed?.name, this.emailListState()), disabled: true }]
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
      !sameNumberIds(this.roleDraft(), saved?.role_ids ?? []) ||
      !sameNumberIds(this.userDraft(), saved?.user_ids ?? [])
    );
  });

  readonly recipientsText = computed(() => flowRecipientsText(this.flow()));
  /** Roles and people can be chosen: the whole staff (broadcast) or copies (targeted). */
  readonly canChooseRecipients = computed(() => flowCanChooseRecipients(this.flow()));
  readonly recipientsResetLabel = computed(() => flowRecipientsResetLabel(this.flow()));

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

  /**
   * With WhatsApp on, a new template only saves when its variables already
   * carry data of this notice (the server keeps WhatsApp on): say how to do it.
   */
  readonly whatsappTemplateHelp = computed(() =>
    this.flow().whatsapp_enabled
      ? 'Solo plantillas aprobadas. Con WhatsApp encendido, la nueva plantilla debe tener todas sus variables asignadas; si no, apaga WhatsApp, elige la plantilla, asigna sus variables y vuelve a encenderlo.'
      : 'Solo plantillas aprobadas. Sin plantilla, WhatsApp no se puede activar.',
  );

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
        ? [{ value: saved, label: savedTemplateLabel(undefined, this.whatsappListState()), disabled: true }]
        : []),
    ];
  });

  /** Why WhatsApp cannot be switched on now (same rules as the server), or `null`. */
  readonly whatsappBlocker = computed(() =>
    whatsappEnableBlocker(
      this.flow(),
      new Set(this.usableWhatsappTemplates().map((t) => t.id)),
      !this.whatsappTemplatesFailed(),
      this.whatsappListState() === 'loading',
    ),
  );

  /** Lists this detail uses that did not load, with whether the person may read them. */
  private readonly unreadLists = computed(() => {
    const flow = this.flow();
    const forbidden = this.forbiddenLists();
    const lists: Array<{ name: string; forbidden: boolean }> = [];
    if (this.emailTemplatesFailed() && flow.channels.email && flow.templates) {
      lists.push({ name: 'plantillas de correo', forbidden: forbidden.email });
    }
    if (this.whatsappTemplatesFailed() && flow.channels.whatsapp) {
      lists.push({ name: 'plantillas de WhatsApp', forbidden: forbidden.whatsapp });
    }
    if (this.rolesFailed() && this.canChooseRecipients()) lists.push({ name: 'roles', forbidden: forbidden.roles });
    return lists;
  });

  /** Lists that failed to load, named for the retry banner. */
  readonly failedLists = computed(() => this.unreadLists().filter((l) => !l.forbidden).map((l) => l.name));

  /** Lists the person has no permission to see: a retry would fail again. */
  readonly forbiddenListNames = computed(() =>
    this.unreadLists()
      .filter((l) => l.forbidden)
      .map((l) => `${l.name === 'roles' ? 'los' : 'las'} ${l.name}`),
  );

  /** Every data of the notice, for each variable of the template. */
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
          // A variable without data (Meta's example text) cannot be saved: it
          // is only shown, disabled, while it is the current value.
          ...(!token
            ? [
                {
                  value: '',
                  label: slot.example
                    ? `Texto de ejemplo: «${slot.example}» (elige un dato del aviso)`
                    : 'Sin dato (elige un dato del aviso)',
                  disabled: true,
                },
              ]
            : []),
          ...this.variableOptions(),
          // A binding to data this notice lacks stays visible so it can be replaced.
          ...(token && !tokens.has(token)
            ? [{ value: token, label: `${token} (este aviso no tiene ese dato)`, disabled: true }]
            : []),
        ],
      };
    });
  });

  /** «Guardar variables» waits while a variable has no data of the notice. */
  readonly variablesSaveBlocker = computed(() =>
    whatsappVariablesSaveBlocker(this.whatsappVariables()),
  );

  readonly variablesDirty = computed(() =>
    (this.flow().whatsapp_variables ?? []).some(
      (slot) => (this.variableDraft()[slot.key] ?? slot.token) !== slot.token,
    ),
  );

  readonly attentionText = computed(() => {
    return flowAttentionText(this.flow().attention_reason);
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

  /** Same rule as «Probar» of Preferencias generales: with the sounds muted nothing plays. */
  listen(): void {
    const sound = this.effectiveSound();
    if (sound && !this.soundsMuted()) this.soundPlayer.preview(sound.url, this.soundVolume());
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
    this.updateDraft({
      recipients: {
        savedKey: this.recipientsKey(),
        role_ids: value.map(Number),
        user_ids: [...this.userDraft()],
      },
    });
  }

  setUsers(value: number[] | null): void {
    this.updateDraft({
      recipients: {
        savedKey: this.recipientsKey(),
        role_ids: [...this.roleDraft()],
        user_ids: [...(value ?? [])],
      },
    });
  }

  saveRecipients(): void {
    const role_ids = this.roleDraft();
    const user_ids = this.userDraft();
    this.patch.emit({
      recipients: role_ids.length || user_ids.length ? { role_ids, user_ids } : null,
    });
  }

  resetRecipients(): void {
    this.updateDraft({ recipients: undefined });
    this.patch.emit({ recipients: null });
  }

  setParam(key: string, value: unknown): void {
    const number = value === '' || value === null ? Number.NaN : Number(value);
    this.updateDraft({
      params: {
        savedKey: this.paramsKey(),
        values: { ...this.paramDraft(), [key]: number },
      },
    });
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
    this.updateDraft({
      variables: {
        savedKey: this.variablesKey(),
        values: { ...this.variableDraft(), [key]: String(value ?? '') },
      },
    });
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
