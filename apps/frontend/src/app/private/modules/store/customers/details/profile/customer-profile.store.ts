import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { ToastService } from '../../../../../../shared/components';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { CustomersService } from '../../services/customers.service';
import { translateCustomerError } from '../../utils/customer-error.translator';
import type { Customer, UpdateCustomerRequest } from '../../models/customer.model';
import { CrmService } from '../../crm/shared/crm.service';
import { CrmSegmentsService } from '../../crm/shared/crm-segments.service';
import type { CrmSegment } from '../../crm/shared/crm-segments.interface';
import {
  CrmConsent,
  CrmConsentEvent,
  CrmConsentKind,
  CrmNote,
  CrmNoteKind,
  CrmOpportunity,
  CrmPerson,
  CrmPipeline,
  CrmStage,
  CrmTag,
  CrmTask,
  CrmTimelineItem,
  CrmTimelineFilter,
  CustomerCrmMemberships,
  CustomerCrmProfile,
  UpdateCustomerCrmProfile,
  personName,
} from '../../crm/shared/crm.interface';
import { crmCanSeeAll, taskCompletedMessage } from '../../crm/shared/crm.utils';
import { canSeeVendixAccount } from '../../../platform-crm/platform-crm.interface';
import type { CrmEmailListItem } from '../../crm/inbox/crm-inbox.interface';

export const TIMELINE_PAGE = 20;
/** Pending follow-ups listed in the profile; the rest live in Tareas. */
export const FOLLOW_UPS_SHOWN = 5;
/** Latest emails listed in the profile; the rest live in «Correos enviados». */
export const EMAILS_SHOWN = 5;

/** Asks the person for the outcome of a task (TaskCompleteModalComponent.complete). */
export interface TaskCompleter {
  complete(task: CrmTask): Promise<CrmTask | null>;
}

/** Indicators of the profile header (QUI-1219 S1), in one line. */
export interface CustomerProfileIndicators {
  total_spend: number;
  last_order_date: string | null;
  last_order_total: number | null;
  total_orders: number;
  /** Null when the user can't read Cartera (`store:accounts_receivable:read`). */
  pending_balance: number | null;
  next_booking: CustomerCrmProfile['next_booking'];
}

/**
 * State of the customer profile (QUI-1219): the customer record, its CRM 360
 * (stage, owner, consents, tags, segments, notes, follow-ups, board, emails
 * and timeline) and every action the profile offers. Provided by the profile
 * page, so the header, the side column, the center and the summary share ONE
 * load and stay in sync. Same endpoints as Pipeline, Tareas and Segmentos.
 */
@Injectable()
export class CustomerProfileStore {
  private readonly crm = inject(CrmService);
  private readonly segmentsApi = inject(CrmSegmentsService);
  private readonly customersApi = inject(CustomersService);
  private readonly toast = inject(ToastService);
  private readonly auth = inject(AuthFacade);

  /**
   * The email of «Correo» is logged in `crm_messages` by the outbound queue,
   * a few seconds after the send answers: a second reload picks it up (r2 H8).
   */
  static readonly EMAIL_LOG_DELAY_MS = 4000;
  private emailReloadTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    inject(DestroyRef).onDestroy(() => this.clearEmailReload());
  }

  readonly customerId = signal<number | null>(null);

  // ── Customer record ─────────────────────────────────────
  readonly customer = signal<Customer | null>(null);
  readonly customerLoading = signal(false);
  readonly customerError = signal<string | null>(null);
  readonly customerSaving = signal(false);

  // ── CRM 360 ─────────────────────────────────────────────
  readonly profile = signal<CustomerCrmProfile | null>(null);
  readonly loading = signal(false);
  readonly error = signal<string | null>(null);
  readonly saving = signal(false);
  readonly pipelines = signal<CrmPipeline[]>([]);
  readonly tagCatalog = signal<CrmTag[]>([]);
  readonly segmentCatalog = signal<CrmSegment[]>([]);
  readonly memberships = signal<CustomerCrmMemberships | null>(null);
  readonly segmentSaving = signal(false);
  readonly notes = signal<CrmNote[]>([]);
  readonly savingNote = signal(false);
  readonly timeline = signal<CrmTimelineItem[]>([]);
  readonly timelineLoading = signal(false);
  readonly timelineError = signal<string | null>(null);
  readonly nextBefore = signal<string | null>(null);
  readonly types = signal<CrmTimelineFilter[]>([]);
  readonly opportunities = signal<CrmOpportunity[]>([]);
  readonly boardLoading = signal(false);
  readonly boardSaving = signal(false);
  readonly tasks = signal<CrmTask[]>([]);
  readonly tasksTotal = signal(0);
  readonly tasksLoading = signal(false);
  readonly completingId = signal<number | null>(null);
  readonly emails = signal<CrmEmailListItem[]>([]);
  readonly emailsTotal = signal(0);
  readonly emailsLoading = signal(false);
  readonly emailsError = signal<string | null>(null);

  // ── Permissions (same rules as the CRM screens) ─────────
  readonly canUpdate = computed(
    () => this.auth.isOwner() || this.auth.hasPermission('store:customers:update'),
  );
  readonly canAssign = computed(() => crmCanSeeAll(this.auth));
  readonly canManageSegments = computed(
    () => this.auth.isOwner() || this.auth.hasPermission('store:crm_segments:manage'),
  );
  readonly canManageTasks = computed(
    () => this.auth.isOwner() || this.auth.hasPermission('store:crm_tasks:manage'),
  );
  readonly canReadPipeline = computed(
    () => this.auth.isOwner() || this.auth.hasPermission('store:crm_pipeline:read'),
  );
  readonly canManagePipeline = computed(
    () => this.auth.isOwner() || this.auth.hasPermission('store:crm_pipeline:manage'),
  );
  /** Same permission as the Bandeja API (`store:crm_inbox:read`). */
  readonly canReadInbox = computed(
    () => this.auth.isOwner() || this.auth.hasPermission('store:crm_inbox:read'),
  );
  /** Writing to the customer (WhatsApp, email, payment link) = sending from the Bandeja. */
  readonly canMessage = computed(
    () => this.auth.isOwner() || this.auth.hasPermission('store:crm_inbox:manage'),
  );
  /** Creating or editing library templates (same rule as Plantillas, r2 H2). */
  readonly canManageEmailTemplates = computed(
    () =>
      this.auth.isOwner() ||
      this.auth.hasPermission('store:email_templates:write') ||
      this.auth.hasPermission('store:templates:manage'),
  );
  /** «Crear pedido» / «Crear reserva» open the POS (`store:pos:access`). */
  readonly canUsePos = computed(
    () => this.auth.isOwner() || this.auth.hasPermission('store:pos:access'),
  );
  /** «Crear cotización» = the POS in quotation mode, which creates a quotation. */
  readonly canQuote = computed(
    () =>
      this.auth.isOwner() ||
      (this.auth.hasPermission('store:pos:access') &&
        this.auth.hasPermission('store:quotations:create')),
  );
  /** Sin atajo por owner: `platform:crm_link:read` es de sistema (solo Vendix Platform). */
  readonly canSeeVendixAccount = computed(() => canSeeVendixAccount(this.auth));

  // ── Derived ─────────────────────────────────────────────
  readonly displayName = computed(() => customerDisplayName(this.customer()));
  readonly initials = computed(() => customerInitials(this.customer()));
  readonly ownerName = computed(() => personName(this.profile()?.owner));
  /** The customer the CRM forms open with, fixed; never copied into a title. */
  readonly formCustomer = computed<CrmPerson>(() => {
    const id = this.customerId() ?? 0;
    return this.profile()?.customer ?? { id, first_name: null, last_name: null };
  });
  /** Where a new opportunity starts; the user can change it in the form. */
  readonly defaultPipelineId = computed(() => {
    const pipelines = this.pipelines();
    return (pipelines.find((row) => row.is_default) ?? pipelines[0])?.id ?? null;
  });
  /** Active stages of every pipeline, for the header «estado de seguimiento». */
  readonly stageOptions = computed(() =>
    this.pipelines().flatMap((pipeline) =>
      (pipeline.stages ?? [])
        .filter((stage) => stage.is_active !== false)
        .map((stage) => ({
          value: stage.id,
          label: this.pipelines().length > 1 ? `${pipeline.name} · ${stage.name}` : stage.name,
        })),
    ),
  );
  readonly indicators = computed<CustomerProfileIndicators | null>(() => {
    const customer = this.customer();
    if (!customer) return null;
    const profile = this.profile();
    return {
      total_spend: Number(customer.total_spend ?? 0),
      last_order_date: customer.last_order_date ?? null,
      last_order_total:
        customer.last_order_date && customer.last_order_total != null
          ? Number(customer.last_order_total)
          : null,
      total_orders: Number(customer.total_orders ?? 0),
      // The API omits the balance (null) without Cartera permission; without
      // a profile (loading or failed) it is unknown, never «$0» (r2 H10).
      pending_balance: profile?.pending_balance == null ? null : Number(profile.pending_balance),
      next_booking: profile?.next_booking ?? null,
    };
  });

  private emailsSeq = 0;
  private timelineRequest = 0;

  // ── Load ────────────────────────────────────────────────
  /**
   * Loads everything of a customer; a new id discards the previous state:
   * responses in flight for the previous customer are ignored (sequence
   * counters bumped) and the timeline filters start over.
   */
  load(customerId: number): void {
    this.clearEmailReload();
    ++this.timelineRequest;
    ++this.emailsSeq;
    this.customerId.set(customerId);
    this.error.set(null);
    this.timelineError.set(null);
    this.timelineLoading.set(false);
    this.emailsError.set(null);
    this.types.set([]);
    this.nextBefore.set(null);
    this.customer.set(null);
    this.profile.set(null);
    this.timeline.set([]);
    this.opportunities.set([]);
    this.tasks.set([]);
    this.tasksTotal.set(0);
    this.emails.set([]);
    this.emailsTotal.set(0);
    this.memberships.set(null);
    this.notes.set([]);
    void this.loadCustomer();
    void this.reload();
  }

  async loadCustomer(): Promise<void> {
    const id = this.customerId();
    if (!id) return;
    this.customerLoading.set(true);
    this.customerError.set(null);
    try {
      const customer = await firstValueFrom(this.customersApi.getCustomer(id));
      if (id === this.customerId()) this.customer.set(customer);
    } catch (error) {
      if (id === this.customerId()) {
        this.customerError.set(translateCustomerError(error, 'No se pudo cargar el cliente'));
      }
    } finally {
      if (id === this.customerId()) this.customerLoading.set(false);
    }
  }

  /** Inline edit of the customer record; true when saved. */
  async updateCustomer(data: UpdateCustomerRequest): Promise<boolean> {
    const id = this.customerId();
    if (!id || this.customerSaving()) return false;
    this.customerSaving.set(true);
    try {
      await firstValueFrom(this.customersApi.updateCustomer(id, data));
      this.toast.success('Cliente actualizado');
      // `findOne` carries the purchase summary and addresses the PATCH omits.
      await this.loadCustomer();
      return true;
    } catch (error) {
      this.toast.error(translateCustomerError(error, 'No se pudo actualizar el cliente'));
      return false;
    } finally {
      this.customerSaving.set(false);
    }
  }

  async reload(): Promise<void> {
    const id = this.customerId();
    if (!id) return;
    this.loading.set(true);
    this.error.set(null);
    try {
      const [profile, notes] = await Promise.all([
        firstValueFrom(this.crm.profile(id)),
        firstValueFrom(this.crm.notes(id)),
      ]);
      if (id !== this.customerId()) return;
      this.profile.set(profile);
      this.notes.set(notes);
    } catch (error) {
      if (id === this.customerId()) this.error.set(parseApiError(error).userMessage);
    } finally {
      if (id === this.customerId()) this.loading.set(false);
    }
    // Catalogs and side blocks are best effort: the profile works without them.
    firstValueFrom(this.crm.tags())
      .then((rows) => this.tagCatalog.set(rows))
      .catch(() => undefined);
    firstValueFrom(this.segmentsApi.segments())
      .then((rows) => this.segmentCatalog.set(rows))
      .catch(() => undefined);
    void this.loadMemberships();
    void this.loadTasks();
    void this.loadEmails();
    void this.loadBoard();
    void this.loadTimeline(true);
  }

  refreshProfile(): void {
    const id = this.customerId();
    if (!id) return;
    firstValueFrom(this.crm.profile(id))
      .then((profile) => {
        if (id === this.customerId()) this.profile.set(profile);
      })
      .catch(() => undefined);
  }

  /** Something was sent or logged from the profile: what it changes reloads. */
  afterInteraction(): void {
    this.refreshProfile();
    void this.loadTimeline(true);
    void this.loadEmails();
  }

  /** An email went out: reload now and again once the queue logged it (r2 H8). */
  afterEmailSent(): void {
    this.afterInteraction();
    this.clearEmailReload();
    const id = this.customerId();
    this.emailReloadTimer = setTimeout(() => {
      this.emailReloadTimer = null;
      if (id !== this.customerId()) return;
      void this.loadTimeline(true);
      void this.loadEmails();
    }, CustomerProfileStore.EMAIL_LOG_DELAY_MS);
  }

  private clearEmailReload(): void {
    if (this.emailReloadTimer !== null) clearTimeout(this.emailReloadTimer);
    this.emailReloadTimer = null;
  }

  // ── Profile attributes ──────────────────────────────────
  async patch(body: UpdateCustomerCrmProfile): Promise<void> {
    const id = this.customerId();
    if (!id || this.saving()) return;
    this.saving.set(true);
    try {
      const profile = await firstValueFrom(this.crm.updateProfile(id, body));
      if (id !== this.customerId()) return;
      this.profile.set(profile);
      this.toast.success('Cliente actualizado');
    } catch (error) {
      if (id !== this.customerId()) return;
      this.toast.error(parseApiError(error).userMessage);
      // Re-read so the controls show the stored value again.
      this.refreshProfile();
    } finally {
      this.saving.set(false);
    }
  }

  setStage(stageId: number | null): Promise<void> {
    if (stageId === (this.profile()?.stage?.id ?? null)) return Promise.resolve();
    return this.patch({ stage_id: stageId });
  }

  setConsent(channel: CrmConsentKind, value: CrmConsent): Promise<void> {
    return this.patch({ consents: { [channel]: value } });
  }

  /** Who changed each contact permission, newest first. */
  consentHistory(): Promise<CrmConsentEvent[]> {
    return firstValueFrom(this.crm.consentHistory(this.customerId() ?? 0));
  }

  setOwner(ownerId: number | null): Promise<void> {
    if (ownerId === (this.profile()?.owner?.id ?? null)) return Promise.resolve();
    return this.patch({ owner_user_id: ownerId });
  }

  // ── Tags ────────────────────────────────────────────────
  addTag(tagId: number): Promise<void> {
    const ids = (this.profile()?.tags ?? []).map((tag) => tag.id);
    return this.saveTags([...ids, tagId]);
  }

  removeTag(tagId: number): Promise<void> {
    const ids = (this.profile()?.tags ?? []).map((tag) => tag.id);
    return this.saveTags(ids.filter((id) => id !== tagId));
  }

  /** Creates the tag and adds it to the customer; true when done. */
  async createTag(name: string): Promise<boolean> {
    const trimmed = name.trim();
    if (!trimmed || this.saving()) return false;
    this.saving.set(true);
    let created: CrmTag;
    try {
      created = await firstValueFrom(this.crm.createTag({ name: trimmed }));
      this.tagCatalog.update((rows) => [...rows, created]);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
      return false;
    } finally {
      this.saving.set(false);
    }
    await this.addTag(created.id);
    return true;
  }

  /**
   * The tag manager changed the catalog: renamed or recolored tags update in
   * place and deleted ones leave the customer, without reloading the profile.
   */
  applyTagCatalog(catalog: CrmTag[]): void {
    this.tagCatalog.set(catalog);
    const byId = new Map(catalog.map((tag) => [tag.id, tag]));
    this.profile.update((profile) =>
      profile
        ? {
            ...profile,
            tags: profile.tags.flatMap((tag) => {
              const current = byId.get(tag.id);
              return current
                ? [
                    {
                      ...tag,
                      name: current.name,
                      color: current.color,
                      group_name: current.group_name,
                      description: current.description,
                    },
                  ]
                : [];
            }),
          }
        : profile,
    );
  }

  /** Server truth after the tag manager closes: a deleted tag can change rule segments. */
  afterTagsManaged(): void {
    this.refreshProfile();
    void this.loadMemberships();
  }

  private async saveTags(tagIds: number[]): Promise<void> {
    const id = this.customerId();
    if (!id || this.saving()) return;
    this.saving.set(true);
    try {
      const tags = await firstValueFrom(this.crm.setTags(id, tagIds));
      if (id !== this.customerId()) return;
      this.profile.update((profile) => (profile ? { ...profile, tags } : profile));
      // A tag can make the customer match a rule segment.
      void this.loadMemberships();
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.saving.set(false);
    }
  }

  // ── Segments ────────────────────────────────────────────
  async loadMemberships(): Promise<void> {
    const id = this.customerId();
    if (!id) return;
    try {
      const row = await firstValueFrom(this.crm.customerSegments(id));
      if (id === this.customerId()) this.memberships.set(row);
    } catch {
      // The block keeps its last state; the rest of the profile still works.
    }
  }

  async addToSegment(segmentId: number): Promise<boolean> {
    const id = this.customerId();
    if (!id || this.segmentSaving()) return false;
    this.segmentSaving.set(true);
    try {
      const row = await firstValueFrom(this.crm.addToSegment(id, segmentId));
      if (id === this.customerId()) this.memberships.set(row);
      this.toast.success('Cliente agregado al segmento');
      return true;
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
      return false;
    } finally {
      this.segmentSaving.set(false);
    }
  }

  async removeFromSegment(segmentId: number): Promise<void> {
    const id = this.customerId();
    if (!id || this.segmentSaving()) return;
    this.segmentSaving.set(true);
    try {
      const row = await firstValueFrom(this.crm.removeFromSegment(id, segmentId));
      if (id === this.customerId()) this.memberships.set(row);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.segmentSaving.set(false);
    }
  }

  /** A segment created here is manual: it holds the customers added by hand. */
  async createSegment(name: string): Promise<boolean> {
    const trimmed = name.trim();
    if (!trimmed || this.segmentSaving()) return false;
    this.segmentSaving.set(true);
    let created: CrmSegment;
    try {
      created = await firstValueFrom(
        this.segmentsApi.createSegment({ name: trimmed, is_dynamic: false }),
      );
      this.segmentCatalog.update((rows) => [...rows, created]);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
      return false;
    } finally {
      this.segmentSaving.set(false);
    }
    return this.addToSegment(created.id);
  }

  // ── Notes and activities ────────────────────────────────
  /**
   * Saves a note, or a logged call/activity (`kind`), and shows it in the
   * timeline; true when saved.
   */
  async addNote(input: { body: string; is_pinned?: boolean; kind?: CrmNoteKind }): Promise<boolean> {
    const id = this.customerId();
    const body = input.body.trim();
    if (!id || !body || this.savingNote()) return false;
    this.savingNote.set(true);
    try {
      await firstValueFrom(
        this.crm.createNote(id, {
          body,
          is_pinned: input.is_pinned ?? false,
          ...(input.kind && input.kind !== 'note' ? { kind: input.kind } : {}),
        }),
      );
      this.toast.success(input.kind && input.kind !== 'note' ? 'Actividad registrada' : 'Nota guardada');
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
      return false;
    } finally {
      this.savingNote.set(false);
    }
    // Saved: refreshing is best effort. A failed reload must not leave the
    // modal open, or a retry would save the note twice (r2 H10).
    if (id === this.customerId()) {
      void this.reloadNotes(id);
      void this.loadTimeline(true);
    }
    return true;
  }

  private async reloadNotes(id: number): Promise<void> {
    try {
      const notes = await firstValueFrom(this.crm.notes(id));
      if (id === this.customerId()) this.notes.set(notes);
    } catch {
      // The note is saved; the list refreshes on the next load.
    }
  }

  togglePin(note: Pick<CrmNote, 'id' | 'is_pinned'>): Promise<void> {
    return this.setPinned(note.id, !note.is_pinned);
  }

  /** Pins or unpins a note (the timeline pins an existing one, r2 H7). */
  async setPinned(noteId: number, pinned: boolean): Promise<void> {
    const id = this.customerId();
    if (!id) return;
    try {
      await firstValueFrom(this.crm.updateNote(id, noteId, { is_pinned: pinned }));
      const notes = await firstValueFrom(this.crm.notes(id));
      if (id === this.customerId()) this.notes.set(notes);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    }
  }

  // ── Timeline ────────────────────────────────────────────
  setTypes(types: CrmTimelineFilter[]): void {
    this.types.set(types);
    void this.loadTimeline(true);
  }

  toggleType(type: CrmTimelineFilter): void {
    const current = this.types();
    this.setTypes(current.includes(type) ? current.filter((t) => t !== type) : [...current, type]);
  }

  /** Latest request wins: a reset (new filter, new note) supersedes a load in flight. */
  async loadTimeline(reset: boolean): Promise<void> {
    const id = this.customerId();
    if (!id) return;
    if (!reset && this.timelineLoading()) return;
    const request = ++this.timelineRequest;
    this.timelineLoading.set(true);
    this.timelineError.set(null);
    try {
      const page = await firstValueFrom(
        this.crm.timeline(id, {
          types: this.types(),
          before: reset ? null : this.nextBefore(),
          limit: TIMELINE_PAGE,
        }),
      );
      if (request !== this.timelineRequest) return;
      this.timeline.update((rows) => (reset ? page.data : [...rows, ...page.data]));
      this.nextBefore.set(page.meta.has_more ? page.meta.next_before : null);
    } catch (error) {
      if (request === this.timelineRequest) {
        this.timelineError.set(parseApiError(error).userMessage);
      }
    } finally {
      if (request === this.timelineRequest) this.timelineLoading.set(false);
    }
  }

  // ── Follow-ups ──────────────────────────────────────────
  async loadTasks(): Promise<void> {
    const id = this.customerId();
    if (!id || !this.canManageTasks()) return;
    this.tasksLoading.set(true);
    try {
      const page = await firstValueFrom(
        this.crm.tasks({
          customer_id: id,
          status: 'pending',
          assigned: crmCanSeeAll(this.auth) ? 'all' : 'me',
          limit: FOLLOW_UPS_SHOWN,
        }),
      );
      if (id !== this.customerId()) return;
      this.tasks.set(page.data);
      this.tasksTotal.set(page.total);
    } catch {
      if (id !== this.customerId()) return;
      this.tasks.set([]);
      this.tasksTotal.set(0);
    } finally {
      if (id === this.customerId()) this.tasksLoading.set(false);
    }
  }

  /**
   * Completes a follow-up asking for its outcome (the modal of QUI-1221);
   * without a completer it completes directly.
   */
  async completeTask(task: CrmTask, completer?: TaskCompleter | null): Promise<void> {
    if (this.completingId()) return;
    this.completingId.set(task.id);
    try {
      const completed = completer
        ? await completer.complete(task)
        : await firstValueFrom(this.crm.completeTask(task.id));
      // Dismissed: nothing changed.
      if (!completed) return;
      this.toast.success(taskCompletedMessage(completed, 'Seguimiento completado'));
      // The task may have moved one of the opportunities listed.
      if (completed.opportunity_move?.moved) void this.loadBoard();
      void this.loadTasks();
      this.refreshProfile();
      void this.loadTimeline(true);
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
    } finally {
      this.completingId.set(null);
    }
  }

  /** A task was created or edited from the profile. */
  afterTaskSaved(): void {
    this.refreshProfile();
    void this.loadTasks();
    void this.loadTimeline(true);
  }

  // ── Board ───────────────────────────────────────────────
  async loadBoard(): Promise<void> {
    const id = this.customerId();
    if (!id || !this.canReadPipeline()) return;
    this.boardLoading.set(true);
    try {
      if (!this.pipelines().length) {
        this.pipelines.set(await firstValueFrom(this.crm.pipelines()));
      }
      const boards = await Promise.all(
        this.pipelines().map((pipeline) =>
          firstValueFrom(this.crm.board({ pipeline_id: pipeline.id, customer_id: id })),
        ),
      );
      if (id !== this.customerId()) return;
      this.opportunities.set(
        boards
          .flatMap((board) => board.stages.flatMap((stage) => stage.opportunities))
          .filter((opportunity) => opportunity.status !== 'lost'),
      );
    } catch {
      if (id === this.customerId()) this.opportunities.set([]);
    } finally {
      if (id === this.customerId()) this.boardLoading.set(false);
    }
  }

  pipelineName(pipelineId: number): string {
    return this.pipelines().find((pipeline) => pipeline.id === pipelineId)?.name ?? 'Pipeline';
  }

  /**
   * Stages an opportunity can be moved to from here: active, not lost (losing
   * asks for a reason, which the Pipeline screen collects). The current stage
   * stays listed so the selector shows it.
   */
  placeableStages(pipelineId: number, currentStageId?: number): CrmStage[] {
    const pipeline = this.pipelines().find((row) => row.id === pipelineId);
    return (pipeline?.stages ?? []).filter(
      (stage) =>
        stage.id === currentStageId || (stage.is_active !== false && stage.kind !== 'lost'),
    );
  }

  /** Same request the Pipeline screen sends when a card is dragged. */
  async moveOpportunity(opportunity: CrmOpportunity, stageId: number): Promise<void> {
    if (!stageId || stageId === opportunity.stage_id || this.boardSaving()) return;
    this.boardSaving.set(true);
    try {
      await firstValueFrom(this.crm.moveOpportunity(opportunity.id, { stage_id: stageId }));
      this.toast.success('Etapa actualizada');
      this.afterBoardChange();
    } catch (error) {
      this.toast.error(parseApiError(error).userMessage);
      void this.loadBoard();
    } finally {
      this.boardSaving.set(false);
    }
  }

  /** The board changed (moved or new opportunity): refresh what it touches. */
  afterBoardChange(): void {
    void this.loadBoard();
    this.refreshProfile();
    void this.loadMemberships();
    void this.loadTimeline(true);
  }

  // ── Emails received ─────────────────────────────────────
  async loadEmails(): Promise<void> {
    const id = this.customerId();
    if (!id || !this.canReadInbox()) return;
    const seq = ++this.emailsSeq;
    this.emailsLoading.set(true);
    this.emailsError.set(null);
    try {
      const page = await firstValueFrom(this.crm.customerEmails(id, EMAILS_SHOWN));
      if (seq !== this.emailsSeq) return;
      this.emails.set(page.data);
      this.emailsTotal.set(page.total);
    } catch (error) {
      if (seq !== this.emailsSeq) return;
      this.emails.set([]);
      this.emailsTotal.set(0);
      this.emailsError.set(parseApiError(error).userMessage);
    } finally {
      // Only the latest request ends the loading state (r4 H4).
      if (seq === this.emailsSeq) this.emailsLoading.set(false);
    }
  }
}

/** Main name: legal name for a company, else first + last name. */
export function customerDisplayName(customer: Customer | null): string {
  if (!customer) return '';
  if (customer.person_type === 'JURIDICA' && customer.legal_name) return customer.legal_name;
  const name = `${customer.first_name ?? ''} ${customer.last_name ?? ''}`.trim();
  return name || 'Sin nombre';
}

/** Initials for the avatar: of the legal name for a company. */
export function customerInitials(customer: Customer | null): string {
  if (!customer) return '?';
  if (customer.person_type === 'JURIDICA' && customer.legal_name) {
    const parts = customer.legal_name.trim().split(/\s+/);
    const first = parts[0]?.[0] || '';
    const last = parts.length > 1 ? parts[parts.length - 1][0] : '';
    return (first + last).toUpperCase() || '?';
  }
  const f = customer.first_name?.[0] || '';
  const l = customer.last_name?.[0] || '';
  return (f + l).toUpperCase() || '?';
}
