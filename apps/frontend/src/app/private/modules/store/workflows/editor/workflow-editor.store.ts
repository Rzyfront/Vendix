import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { firstValueFrom, forkJoin } from 'rxjs';
import {
  WORKFLOW_LIMITS,
  WorkflowAiTask,
  WorkflowDefinitionV1,
  WorkflowFieldDef,
  WorkflowStageDef,
  WorkflowStageType,
  WorkflowTriggerDef,
  WorkflowTriggerKey,
} from '../../../../../shared/workflows/contract/workflow-contract';
import {
  WorkflowTriggerData,
  triggerLabel,
  withEntryRules,
} from '../../../../../shared/workflows/contract/workflow-triggers';
import { validateWorkflowDefinition } from '../../../../../shared/workflows/contract/workflow-validator';
import {
  WorkflowDefinitionRow,
  WorkflowIssueView,
} from '../interfaces/workflow.interfaces';
import { WorkflowsApiService } from '../services/workflows-api.service';
import { toWorkflowError } from '../utils/workflow-errors.util';
import { insertStagesAfter, withSwitchBranches, withTriggerPositions } from './components/canvas/canvas.utils';
import {
  freeTriggerId,
  newTrigger,
  withTriggerEvent,
  withTriggerIds,
} from './components/library/trigger-library.utils';
import {
  EditorTab,
  STAGE_TYPE_LABEL,
  aiNodeName,
  buildCapabilityStagePair,
  defaultTypeConfig,
  issueStageKey,
  issueTriggerIndex,
  moveItem,
  tabForIssue,
  uniqueKey,
  withFreshTemplateNodeKeys,
  withStagePositions,
  withUniqueTemplateNodeKeys,
} from './workflow-editor.utils';

/**
 * Applies `change` to a form's fields and to each of its steps (P3.4);
 * steps left without fields are dropped, and so is `steps` when none remain.
 */
function mapForm(
  form: NonNullable<WorkflowStageDef['form']>,
  change: (keys: string[]) => string[],
): NonNullable<WorkflowStageDef['form']> {
  const fields = change(form.fields);
  if (!form.steps) return { fields };
  const steps = form.steps
    .map((st) => ({ ...st, fields: change(st.fields) }))
    .filter((st) => st.fields.length > 0);
  return steps.length > 0 ? { fields, steps } : { fields };
}

/** Applies `change` to the field keys of the stage form and of every parallel branch form. */
function mapStageFieldKeys(
  stage: WorkflowStageDef,
  change: (keys: string[]) => string[],
): WorkflowStageDef {
  const withForm = stage.form ? { ...stage, form: mapForm(stage.form, change) } : stage;
  const parallel = withForm.parallel;
  if (!parallel) return withForm;
  return {
    ...withForm,
    parallel: {
      ...parallel,
      branches: parallel.branches.map((b) =>
        b.form ? { ...b, form: { fields: change(b.form.fields) } } : b,
      ),
    },
  };
}

export const AUTOSAVE_DELAY_MS = 3000;
export const GENERAL_BUCKET = '__general__';

/**
 * Signal store of the editor page (provided by the page, one per visit).
 * Holds the draft definition, selection, save state and validation results.
 * Every edit is an immutable update of `draft`; autosave runs 3 s after the
 * last change with the optimistic-lock token `draft_updated_at`.
 */
@Injectable()
export class WorkflowEditorStore {
  private readonly api = inject(WorkflowsApiService);
  private readonly destroyRef = inject(DestroyRef);
  private timer: ReturnType<typeof setTimeout> | null = null;
  private saving = false;

  readonly definitionId = signal<number | null>(null);
  readonly row = signal<WorkflowDefinitionRow | null>(null);
  readonly draft = signal<WorkflowDefinitionV1 | null>(null);
  readonly draftUpdatedAt = signal<string | null>(null);
  readonly selectedKey = signal<string | null>(null);
  /**
   * Id of the trigger node opened in the canvas; its configuration replaces
   * the stage properties. Selecting a stage clears it.
   */
  private readonly triggerId = signal<string | null>(null);
  readonly activeTab = signal<EditorTab>('general');
  readonly dirty = signal(false);
  readonly savingNow = signal(false);
  readonly lastSavedAt = signal<Date | null>(null);
  readonly conflict = signal(false);
  readonly saveError = signal<string | null>(null);
  readonly loading = signal(true);
  readonly loadError = signal<string | null>(null);
  readonly backendIssues = signal<WorkflowIssueView[] | null>(null);
  readonly backendWarnings = signal<WorkflowIssueView[]>([]);

  readonly selectedStage = computed(() => {
    const key = this.selectedKey();
    return this.draft()?.stages.find((s) => s.key === key) ?? null;
  });

  /** The open trigger, or null (none, or it left the flow). */
  readonly selectedTrigger = computed<WorkflowTriggerDef | null>(() => {
    const id = this.triggerId();
    return id ? (this.draft()?.triggers?.find((t) => t.id === id) ?? null) : null;
  });
  readonly triggerSelection = computed<string | null>(() => this.selectedTrigger()?.id ?? null);

  readonly selectedIndex = computed(() => {
    const key = this.selectedKey();
    return this.draft()?.stages.findIndex((s) => s.key === key) ?? -1;
  });

  /** Structural check of the client contract (no store context). */
  readonly structural = computed(() => {
    const draft = this.draft();
    return draft ? validateWorkflowDefinition(draft) : null;
  });

  /** Errors from the last backend validation, else the structural ones. */
  readonly issues = computed<WorkflowIssueView[]>(() => {
    const backend = this.backendIssues();
    if (backend) return backend;
    return this.structural()?.errors ?? [];
  });

  readonly issuesByStage = computed(() => {
    const draft = this.draft();
    const map = new Map<string, WorkflowIssueView[]>();
    for (const issue of this.issues()) {
      const key = issueStageKey(issue, draft) ?? GENERAL_BUCKET;
      map.set(key, [...(map.get(key) ?? []), issue]);
    }
    return map;
  });

  /** QUI-1258: which data each trigger brings to each step. */
  private readonly triggerData = computed(() => new WorkflowTriggerData(this.draft()));

  /** Steps that use data some of their triggers do not bring (live, while editing). */
  readonly dataWarnings = computed<WorkflowIssueView[]>(() =>
    (this.structural()?.warnings ?? []).filter((w) => w.code === 'TRIGGER_DATA_MISSING'),
  );

  readonly dataWarningsByStage = computed(() => {
    const map = new Map<string, WorkflowIssueView[]>();
    for (const w of this.dataWarnings()) {
      if (w.stage_key) map.set(w.stage_key, [...(map.get(w.stage_key) ?? []), w]);
    }
    return map;
  });

  /** Problems of one trigger's own configuration. */
  readonly selectedTriggerIssues = computed(() => {
    const draft = this.draft();
    const index = draft?.triggers?.findIndex((t) => t.id === this.triggerSelection()) ?? -1;
    return index < 0 ? [] : this.issues().filter((i) => issueTriggerIndex(i) === index);
  });

  readonly isPublished = computed(() => this.row()?.published_version != null);

  readonly statusText = computed(() => {
    const row = this.row();
    if (!row) return '';
    if (row.status === 'archived') return 'Archivado';
    if (row.published_version) {
      return this.hasUnpublished()
        ? `Cambios sin publicar (v${row.published_version.version})`
        : `Publicado v${row.published_version.version}`;
    }
    return 'Borrador';
  });

  readonly hasUnpublished = computed(() => {
    const row = this.row();
    return !!row && (this.dirty() || row.has_unpublished_changes);
  });

  constructor() {
    this.destroyRef.onDestroy(() => {
      this.clearTimer();
      // Flush pending edits when leaving the page before the debounce fires.
      if (this.dirty() && !this.conflict()) void this.saveNow();
    });
  }

  // ─── Loading / saving ──────────────────────────────────────────────

  load(id: number): void {
    this.definitionId.set(id);
    this.loading.set(true);
    this.loadError.set(null);
    forkJoin({ row: this.api.getDefinition(id), draft: this.api.getDraft(id) })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
      next: ({ row, draft }) => {
        this.row.set(row);
        this.applyDraft(draft.definition as WorkflowDefinitionV1, draft.draft_updated_at);
        this.loading.set(false);
      },
      error: (error) => {
        this.loadError.set(toWorkflowError(error).message);
        this.loading.set(false);
      },
    });
  }

  /** Discards local edits and reloads the server draft (after a conflict). */
  reload(): void {
    const id = this.definitionId();
    if (id === null) return;
    this.clearTimer();
    this.conflict.set(false);
    this.saveError.set(null);
    this.load(id);
  }

  private applyDraft(definition: WorkflowDefinitionV1, updatedAt: string | null): void {
    // QUI-1258: a flow saved before the trigger nodes opens with its manual start
    // as one more node and the anti-duplicates rule off: it starts as it did.
    const draft = withTriggerIds(
      withEntryRules(
        { ...definition, fields: definition?.fields ?? [], stages: definition?.stages ?? [] },
        0,
      ),
    );
    this.draft.set(draft);
    this.draftUpdatedAt.set(updatedAt);
    this.dirty.set(false);
    this.backendIssues.set(null);
    const current = this.selectedKey();
    if (!current || !draft.stages.some((s) => s.key === current)) {
      this.selectedKey.set(draft.stages.find((s) => s.start)?.key ?? draft.stages[0]?.key ?? null);
    }
  }

  /** Replaces the whole draft (advanced JSON panel). */
  replaceDraft(definition: WorkflowDefinitionV1): void {
    // QUI-1132: two WhatsApp template nodes never share one template assignment.
    // QUI-1258: one written in the previous format keeps the window of the flow.
    this.commit((current) =>
      withTriggerIds(withEntryRules(withUniqueTemplateNodeKeys(definition), current.entry?.no_repeat_hours ?? 0)),
    );
    const keys = definition.stages.map((s) => s.key);
    if (!keys.includes(this.selectedKey() ?? '')) this.selectedKey.set(keys[0] ?? null);
  }

  private commit(change: (draft: WorkflowDefinitionV1) => WorkflowDefinitionV1): void {
    const current = this.draft();
    if (!current) return;
    this.draft.set(change(current));
    this.dirty.set(true);
    this.backendIssues.set(null);
    this.scheduleSave();
  }

  private clearTimer(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
  }

  private scheduleSave(): void {
    this.clearTimer();
    if (this.conflict()) return;
    this.timer = setTimeout(() => void this.saveNow(), AUTOSAVE_DELAY_MS);
  }

  /** Persists the draft now. Resolves true when the server holds the latest edit. */
  async saveNow(): Promise<boolean> {
    this.clearTimer();
    const id = this.definitionId();
    const draft = this.draft();
    if (id === null || !draft || this.conflict()) return false;
    if (this.saving) {
      this.scheduleSave();
      return false;
    }
    if (!this.dirty()) return true;
    this.saving = true;
    this.savingNow.set(true);
    try {
      const result = await firstValueFrom(
        this.api.saveDraft(id, draft, this.draftUpdatedAt()),
      );
      this.draftUpdatedAt.set(result.draft_updated_at);
      this.lastSavedAt.set(new Date());
      this.saveError.set(null);
      const changedMeanwhile = this.draft() !== draft;
      this.dirty.set(changedMeanwhile);
      if (changedMeanwhile) this.scheduleSave();
      return !changedMeanwhile;
    } catch (error) {
      const parsed = toWorkflowError(error);
      if (parsed.code === 'WORKFLOW_DRAFT_CONFLICT') this.conflict.set(true);
      this.saveError.set(parsed.message);
      return false;
    } finally {
      this.saving = false;
      this.savingNow.set(false);
    }
  }

  setRow(row: WorkflowDefinitionRow): void {
    this.row.set(row);
  }

  // ─── Selection ─────────────────────────────────────────────────────

  selectStage(key: string | null, tab?: EditorTab): void {
    this.selectedKey.set(key);
    this.triggerId.set(null);
    if (tab) this.activeTab.set(tab);
  }

  /** Opens the configuration of a trigger node (null closes it). */
  selectTrigger(id: string | null): void {
    this.triggerId.set(id);
  }

  // ─── Triggers (QUI-1258) ───────────────────────────────────────────

  /** Adds a trigger with the chosen event (at `ui`, when dropped somewhere), opens it and returns its id. */
  addTrigger(key: WorkflowTriggerKey, ui?: { x: number; y: number }): string {
    const triggers = this.draft()?.triggers ?? [];
    const id = freeTriggerId(triggers);
    this.patchDefinition({ triggers: [...triggers, { ...newTrigger(key, id), ...(ui ? { ui } : {}) }] });
    this.selectTrigger(id);
    return id;
  }

  updateTrigger(id: string, change: (trigger: WorkflowTriggerDef) => WorkflowTriggerDef): void {
    this.commit((d) => ({ ...d, triggers: d.triggers?.map((t) => (t.id === id ? change(t) : t)) }));
  }

  setTriggerEvent(id: string, key: WorkflowTriggerKey): void {
    this.updateTrigger(id, (t) => withTriggerEvent(t, key));
  }

  /** Step where the requests of a trigger enter; the start stage is stored as no `to`, so it follows it. */
  setTriggerStage(id: string, stageKey: string | null): void {
    const start = this.draft()?.stages.find((s) => s.start)?.key;
    this.updateTrigger(id, ({ to: _to, ...rest }) =>
      (stageKey && stageKey !== start ? { ...rest, to: stageKey } : rest) as WorkflowTriggerDef,
    );
  }

  removeTrigger(id: string): void {
    this.commit((d) => ({ ...d, triggers: d.triggers?.filter((t) => t.id !== id) }));
  }

  /** Anti-duplicates window of the flow, in whole hours (0 = off). */
  setNoRepeatHours(hours: number): void {
    const no_repeat_hours = Math.min(WORKFLOW_LIMITS.maxNoRepeatHours, Math.max(0, Math.trunc(hours) || 0));
    this.patchDefinition({ entry: { no_repeat_hours } });
  }

  /** «No llega por «Mensaje de WhatsApp recibido»» when `data` may be empty at `stageKey`, else null. */
  dataWarningAt(stageKey: string, data: string): string | null {
    const triggers = this.draft()?.triggers ?? [];
    const missing = this.triggerData().missingAt(stageKey, data);
    return missing.length > 0 ? `No llega por ${missing.map((i) => `«${triggerLabel(triggers[i])}»`).join(' ni por ')}` : null;
  }

  goToIssue(issue: WorkflowIssueView): void {
    const draft = this.draft();
    const key = issueStageKey(issue, draft);
    if (key) {
      this.selectStage(key, tabForIssue(issue));
      return;
    }
    const index = issueTriggerIndex(issue);
    if (index !== null) this.selectTrigger(draft?.triggers?.[index]?.id ?? null);
  }

  // ─── Definition-level edits ────────────────────────────────────────

  patchDefinition(patch: Partial<WorkflowDefinitionV1>): void {
    this.commit((d) => ({ ...d, ...patch }));
  }

  // ─── Stage edits ───────────────────────────────────────────────────

  updateStage(key: string, change: (stage: WorkflowStageDef) => WorkflowStageDef): void {
    this.commit((d) => ({
      ...d,
      stages: d.stages.map((s) => (s.key === key ? change(s) : s)),
    }));
  }

  /**
   * `aiTask` (QUI-1094): an AI node of the palette, an `ai` stage preset with that task.
   * `options.afterKey` (QUI-1225): inserts the stage right after that stage (see `insertStagesAfter`);
   * `name` / `description` preset a library node such as «Switch».
   * `switchBranches`: the «Switch» of the library; the stage gets two example
   * conditional exits plus the «si no» (see `withSwitchBranches`) and the
   * Transiciones tab opens to complete them.
   */
  addStage(
    type: WorkflowStageType,
    aiTask?: WorkflowAiTask,
    options: { afterKey?: string | null; name?: string; description?: string; switchBranches?: boolean } = {},
  ): string {
    const draft = this.draft();
    if (!draft) return '';
    const name = options.name ?? (type === 'ai' && aiTask ? aiNodeName(aiTask) : STAGE_TYPE_LABEL[type]);
    const key = uniqueKey(
      name,
      draft.stages.map((s) => s.key),
      'etapa',
    );
    const config = defaultTypeConfig(type, draft.fields);
    if (type === 'ai' && aiTask && config.ai) config.ai = { ...config.ai, task: aiTask };
    const stage: WorkflowStageDef = {
      key,
      name,
      type,
      ...(options.description ? { description: options.description } : {}),
      ...(type === 'end' ? { outcome: 'completed' as const } : {}),
      ...(type === 'form' || type === 'approval' || type === 'review'
        ? { assignee: { kind: 'initiator' as const } }
        : {}),
      ...config,
    };
    this.commit((d) => {
      const stages = insertStagesAfter(d.stages, options.afterKey ?? null, [stage]);
      return {
        ...d,
        stages: options.switchBranches ? stages.map((s) => (s.key === key ? withSwitchBranches(s) : s)) : stages,
      };
    });
    this.selectStage(key, options.switchBranches ? 'transitions' : 'general');
    return key;
  }

  /**
   * QUI-1225: why a library capability cannot be inserted now (the flow
   * would exceed its stage or field limit), or null when it fits.
   */
  capabilityInsertError(capabilityKey: string): string | null {
    const draft = this.draft();
    const pair = draft ? buildCapabilityStagePair(draft, capabilityKey) : null;
    if (!draft || !pair) return null;
    if (draft.stages.length + pair.stages.length > WORKFLOW_LIMITS.maxStages) {
      return `Este nodo agrega ${pair.stages.length} etapas y un flujo admite hasta ${WORKFLOW_LIMITS.maxStages}.`;
    }
    if (draft.fields.length + pair.fields.length > WORKFLOW_LIMITS.maxFields) {
      return `Este nodo agrega ${pair.fields.length} campos y un flujo admite hasta ${WORKFLOW_LIMITS.maxFields}.`;
    }
    return null;
  }

  /**
   * QUI-1225: inserts a library capability as «formulario → acción» (see
   * `buildCapabilityStagePair`) in ONE edit, optionally right after
   * `afterKey`, selects its first stage and returns that key ('' for an
   * unknown capability or when the flow limits would be exceeded; ask
   * `capabilityInsertError` for the reason to show).
   */
  addCapability(capabilityKey: string, afterKey: string | null = null): string {
    const draft = this.draft();
    const pair = draft ? buildCapabilityStagePair(draft, capabilityKey) : null;
    if (!draft || !pair || this.capabilityInsertError(capabilityKey)) return '';
    this.commit((d) => ({
      ...d,
      fields: [...d.fields, ...pair.fields],
      stages: insertStagesAfter(d.stages, afterKey, pair.stages),
    }));
    const first = pair.stages[0].key;
    this.selectStage(first, 'general');
    return first;
  }

  /** Saves the canvas position (`ui`) of several stages and triggers (`triggerNodeKey`) in one edit. */
  setNodePositions(positions: Record<string, { x: number; y: number }>): void {
    this.commit((d) => ({
      ...d,
      stages: withStagePositions(d.stages, positions),
      ...(d.triggers ? { triggers: withTriggerPositions(d.triggers, positions) } : {}),
    }));
  }

  duplicateStage(key: string): void {
    const draft = this.draft();
    const source = draft?.stages.find((s) => s.key === key);
    if (!draft || !source) return;
    const copyKey = uniqueKey(`${source.key}_copia`, draft.stages.map((s) => s.key), 'etapa');
    // QUI-1132: the copy's WhatsApp template nodes get their own assignment.
    const copy: WorkflowStageDef = {
      ...withFreshTemplateNodeKeys(JSON.parse(JSON.stringify(source)) as WorkflowStageDef),
      key: copyKey,
      name: `${source.name} (copia)`,
    };
    delete copy.start;
    // Do not stack the copy exactly on top of the original on the canvas.
    if (copy.ui) copy.ui = { x: Math.min(20000, copy.ui.x + 40), y: Math.min(20000, copy.ui.y + 40) };
    const index = draft.stages.findIndex((s) => s.key === key);
    this.commit((d) => ({
      ...d,
      stages: [...d.stages.slice(0, index + 1), copy, ...d.stages.slice(index + 1)],
    }));
    this.selectStage(copyKey, 'general');
  }

  /** Refuses (returns false) for the start stage. */
  deleteStage(key: string): boolean {
    const draft = this.draft();
    const stage = draft?.stages.find((s) => s.key === key);
    if (!draft || !stage || stage.start) return false;
    this.commit((d) => ({
      ...d,
      stages: d.stages
        .filter((s) => s.key !== key)
        .map((s) =>
          s.transitions?.some((t) => t.to === key)
            ? { ...s, transitions: s.transitions.filter((t) => t.to !== key) }
            : s,
        ),
      // The triggers that entered there go back to the start stage.
      ...(d.triggers?.some((t) => t.to === key)
        ? {
            triggers: d.triggers.map((t) => {
              if (t.to !== key) return t;
              const { to: _to, ...rest } = t;
              return rest as WorkflowTriggerDef;
            }),
          }
        : {}),
    }));
    if (this.selectedKey() === key) {
      const rest = this.draft()?.stages ?? [];
      this.selectedKey.set(rest.find((s) => s.start)?.key ?? rest[0]?.key ?? null);
    }
    return true;
  }

  moveStage(from: number, to: number): void {
    this.commit((d) => ({ ...d, stages: moveItem(d.stages, from, to) }));
  }

  setStart(key: string): void {
    this.commit((d) => ({
      ...d,
      stages: d.stages.map((s) => {
        const { start: _start, ...rest } = s;
        return s.key === key ? { ...rest, start: true } : rest;
      }),
    }));
  }

  /** Renames a stage key and rewrites every transition and trigger that points to it. */
  renameStageKey(oldKey: string, newKey: string): boolean {
    const draft = this.draft();
    if (!draft || oldKey === newKey || draft.stages.some((s) => s.key === newKey)) return false;
    this.commit((d) => ({
      ...d,
      stages: d.stages.map((s) => {
        const renamed = s.key === oldKey ? { ...s, key: newKey } : s;
        return renamed.transitions
          ? {
              ...renamed,
              transitions: renamed.transitions.map((t) =>
                t.to === oldKey ? { ...t, to: newKey } : t,
              ),
            }
          : renamed;
      }),
      ...(d.triggers
        ? { triggers: d.triggers.map((t) => (t.to === oldKey ? { ...t, to: newKey } : t)) }
        : {}),
    }));
    if (this.selectedKey() === oldKey) this.selectedKey.set(newKey);
    return true;
  }

  // ─── Field edits ───────────────────────────────────────────────────

  upsertField(field: WorkflowFieldDef, previousKey?: string): void {
    this.commit((d) => {
      const lookup = previousKey ?? field.key;
      const exists = d.fields.some((f) => f.key === lookup);
      const fields = exists
        ? d.fields.map((f) => (f.key === lookup ? field : f))
        : [...d.fields, field];
      if (!previousKey || previousKey === field.key) return { ...d, fields };
      return {
        ...d,
        fields,
        stages: d.stages.map((s) =>
          mapStageFieldKeys(s, (keys) => keys.map((k) => (k === previousKey ? field.key : k))),
        ),
      };
    });
  }

  removeField(key: string): void {
    this.commit((d) => ({
      ...d,
      fields: d.fields.filter((f) => f.key !== key),
      stages: d.stages.map((s) =>
        mapStageFieldKeys(s, (keys) => keys.filter((k) => k !== key)),
      ),
    }));
  }
}
