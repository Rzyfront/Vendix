import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Observable, map } from 'rxjs';
import { environment } from '../../../../../../../environments/environment';
import {
  CompleteCrmTaskBody,
  CrmBoard,
  CrmBoardQuery,
  CrmNote,
  CrmNoteKind,
  CrmOpenOpportunity,
  CrmOpportunity,
  CrmPerson,
  CrmPipeline,
  CrmManagedPipeline,
  CrmOpportunityAttachment,
  UpdateCrmPipeline,
  CrmSegmentOrigin,
  CrmStage,
  CrmStageKind,
  CrmStageTemplate,
  CrmTag,
  CrmTask,
  CrmTaskStats,
  CrmTasksPage,
  CrmTasksQuery,
  CrmTasksToday,
  CrmTimelinePage,
  CrmTimelineFilter,
  CustomerCrmMemberships,
  CrmConsentEvent,
  CustomerCrmProfile,
  SaveCrmOpportunity,
  SaveCrmStageTemplate,
  SaveCrmTag,
  SaveCrmTask,
  UpdateCustomerCrmProfile,
} from './crm.interface';
import type { CrmEmailListItem } from '../inbox/crm-inbox.interface';

interface ApiResponse<T> {
  success: boolean;
  data: T;
  message?: string;
  meta?: Record<string, unknown>;
}

function toParams(query: object): HttpParams {
  let params = new HttpParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== '') {
      params = params.set(key, String(value));
    }
  }
  return params;
}

/** HTTP client of the store CRM: customer 360, tags, tasks and pipeline. */
@Injectable({ providedIn: 'root' })
export class CrmService {
  private readonly http = inject(HttpClient);
  private readonly base = `${environment.apiUrl}/store/customers`;

  // ── Customer 360 ──────────────────────────────────────────
  profile(customerId: number): Observable<CustomerCrmProfile> {
    return this.http
      .get<ApiResponse<CustomerCrmProfile>>(`${this.base}/${customerId}/crm/profile`)
      .pipe(map((r) => r.data));
  }

  consentHistory(customerId: number): Observable<CrmConsentEvent[]> {
    return this.http
      .get<ApiResponse<CrmConsentEvent[]>>(
        `${this.base}/${customerId}/crm/consents/history`,
      )
      .pipe(map((r) => r.data ?? []));
  }

  updateProfile(
    customerId: number,
    body: UpdateCustomerCrmProfile,
  ): Observable<CustomerCrmProfile> {
    return this.http
      .patch<ApiResponse<CustomerCrmProfile>>(
        `${this.base}/${customerId}/crm/profile`,
        body,
      )
      .pipe(map((r) => r.data));
  }

  timeline(
    customerId: number,
    query: { types?: CrmTimelineFilter[]; before?: string | null; limit?: number },
  ): Observable<CrmTimelinePage> {
    const params = toParams({
      types: query.types?.length ? query.types.join(',') : undefined,
      before: query.before ?? undefined,
      limit: query.limit,
    });
    return this.http
      .get<ApiResponse<CrmTimelinePage>>(`${this.base}/${customerId}/crm/timeline`, {
        params,
      })
      .pipe(map((r) => r.data));
  }

  /**
   * Latest emails the customer received (QUI-1198), newest first, with the
   * total. Same visibility as the Bandeja (`store:crm_inbox:read`).
   */
  customerEmails(
    customerId: number,
    limit: number,
  ): Observable<{ data: CrmEmailListItem[]; total: number }> {
    return this.http
      .get<ApiResponse<CrmEmailListItem[]>>(`${this.base}/${customerId}/crm/emails`, {
        params: toParams({ limit }),
      })
      .pipe(
        map((r) => {
          const meta = (r.meta ?? {}) as { total?: number };
          return { data: r.data, total: meta.total ?? r.data.length };
        }),
      );
  }

  setTags(customerId: number, tagIds: number[]): Observable<CrmTag[]> {
    return this.http
      .put<ApiResponse<CrmTag[]>>(`${this.base}/${customerId}/crm/tags`, {
        tag_ids: tagIds,
      })
      .pipe(map((r) => r.data));
  }

  // ── Segments of a customer ────────────────────────────────
  /** Segments and tags of a page of customers (at most 100 ids). */
  memberships(customerIds: number[]): Observable<CustomerCrmMemberships[]> {
    return this.http
      .get<ApiResponse<CustomerCrmMemberships[]>>(`${this.base}/crm/memberships`, {
        params: toParams({ customer_ids: customerIds.join(',') }),
      })
      .pipe(map((r) => r.data));
  }

  customerSegments(customerId: number): Observable<CustomerCrmMemberships> {
    return this.http
      .get<ApiResponse<CustomerCrmMemberships>>(`${this.base}/${customerId}/crm/segments`)
      .pipe(map((r) => r.data));
  }

  /**
   * Adds the customer to the segment by hand. `origin` (QUI-1135) tells the
   * customer history it was done from an opportunity or a task.
   */
  addToSegment(
    customerId: number,
    segmentId: number,
    origin?: CrmSegmentOrigin,
  ): Observable<CustomerCrmMemberships> {
    return this.http
      .put<ApiResponse<CustomerCrmMemberships>>(
        `${this.base}/${customerId}/crm/segments/${segmentId}`,
        {},
        origin ? { params: toParams(origin) } : {},
      )
      .pipe(map((r) => r.data));
  }

  /** Removes the manual membership; a match by rules stays. */
  removeFromSegment(
    customerId: number,
    segmentId: number,
    origin?: CrmSegmentOrigin,
  ): Observable<CustomerCrmMemberships> {
    return this.http
      .delete<ApiResponse<CustomerCrmMemberships>>(
        `${this.base}/${customerId}/crm/segments/${segmentId}`,
        origin ? { params: toParams(origin) } : {},
      )
      .pipe(map((r) => r.data));
  }

  notes(customerId: number): Observable<CrmNote[]> {
    return this.http
      .get<ApiResponse<CrmNote[]>>(`${this.base}/${customerId}/crm/notes`, {
        params: toParams({ limit: 50 }),
      })
      .pipe(map((r) => r.data));
  }

  createNote(
    customerId: number,
    body: { body: string; is_pinned?: boolean; kind?: CrmNoteKind },
  ): Observable<CrmNote> {
    return this.http
      .post<ApiResponse<CrmNote>>(`${this.base}/${customerId}/crm/notes`, body)
      .pipe(map((r) => r.data));
  }

  updateNote(
    customerId: number,
    noteId: number,
    body: { body?: string; is_pinned?: boolean },
  ): Observable<CrmNote> {
    return this.http
      .patch<ApiResponse<CrmNote>>(
        `${this.base}/${customerId}/crm/notes/${noteId}`,
        body,
      )
      .pipe(map((r) => r.data));
  }

  /**
   * QUI-1219 · Opens (or reuses) the customer's WhatsApp conversation, by the
   * phone on file, so the profile can write with the inbox composer.
   */
  openConversation(
    customerId: number,
    channel: 'whatsapp' = 'whatsapp',
  ): Observable<{ id: number }> {
    return this.http
      .post<ApiResponse<{ id: number }>>(`${this.base}/${customerId}/crm/conversations`, {
        channel,
      })
      .pipe(map((r) => r.data));
  }

  /**
   * QUI-1219 · Sends a library email template to the customer's email; the
   * send lands in «Correos enviados», the inbox and the timeline.
   */
  sendTemplateEmail(
    customerId: number,
    body: { email_template_id: number },
  ): Observable<{ sent_to: string }> {
    return this.http
      .post<ApiResponse<{ sent_to: string }>>(`${this.base}/${customerId}/crm/email`, body)
      .pipe(map((r) => r.data));
  }

  // ── Tags ──────────────────────────────────────────────────
  tags(): Observable<CrmTag[]> {
    return this.http
      .get<ApiResponse<CrmTag[]>>(`${this.base}/crm/tags`)
      .pipe(map((r) => r.data));
  }

  createTag(body: SaveCrmTag & { name: string }): Observable<CrmTag> {
    return this.http
      .post<ApiResponse<CrmTag>>(`${this.base}/crm/tags`, body)
      .pipe(map((r) => r.data));
  }

  /** Renames, recolors, moves to a group and/or rewrites «cuándo se pone»; its customers keep it. */
  updateTag(id: number, body: SaveCrmTag): Observable<CrmTag> {
    return this.http
      .patch<ApiResponse<CrmTag>>(`${this.base}/crm/tags/${id}`, body)
      .pipe(map((r) => r.data));
  }

  /** Deletes a tag and its assignments; customers are never deleted. */
  deleteTag(id: number): Observable<{ id: number }> {
    return this.http
      .delete<ApiResponse<{ id: number }>>(`${this.base}/crm/tags/${id}`)
      .pipe(map((r) => r.data));
  }

  // ── Tasks ─────────────────────────────────────────────────
  tasks(query: CrmTasksQuery): Observable<CrmTasksPage> {
    return this.http
      .get<ApiResponse<CrmTask[]>>(`${this.base}/crm/tasks`, {
        params: toParams(query),
      })
      .pipe(
        map((r) => {
          const meta = (r.meta ?? {}) as { total?: number; page?: number; totalPages?: number };
          return {
            data: r.data,
            total: meta.total ?? r.data.length,
            page: meta.page ?? 1,
            totalPages: meta.totalPages ?? 1,
          };
        }),
      );
  }

  task(id: number): Observable<CrmTask> {
    return this.http
      .get<ApiResponse<CrmTask>>(`${this.base}/crm/tasks/${id}`)
      .pipe(map((r) => r.data));
  }

  tasksToday(): Observable<CrmTasksToday> {
    return this.http
      .get<ApiResponse<CrmTasksToday>>(`${this.base}/crm/tasks/today`)
      .pipe(map((r) => r.data));
  }

  /** Counters of the same tasks the list shows for `assigned`. */
  taskStats(assigned?: CrmTasksQuery['assigned']): Observable<CrmTaskStats> {
    return this.http
      .get<ApiResponse<CrmTaskStats>>(`${this.base}/crm/tasks/stats`, {
        params: toParams({ assigned }),
      })
      .pipe(map((r) => r.data));
  }

  /**
   * Active staff of the store for the task support picker, by name. Gated by
   * the tasks permission, so a seller without POS access finds them too.
   * Without `q` it lists up to 50 people (the «Personas» filter of Tareas).
   */
  taskStaff(q = ''): Observable<CrmPerson[]> {
    return this.http
      .get<ApiResponse<CrmPerson[]>>(`${this.base}/crm/tasks/staff`, {
        params: toParams({ q: q.trim() }),
      })
      .pipe(map((r) => r.data ?? []));
  }

  createTask(body: SaveCrmTask): Observable<CrmTask> {
    return this.http
      .post<ApiResponse<CrmTask>>(`${this.base}/crm/tasks`, body)
      .pipe(map((r) => r.data));
  }

  updateTask(id: number, body: SaveCrmTask): Observable<CrmTask> {
    return this.http
      .patch<ApiResponse<CrmTask>>(`${this.base}/crm/tasks/${id}`, body)
      .pipe(map((r) => r.data));
  }

  /**
   * Marks the task done. `opportunity_id` + `move_to_stage_id` (only for a
   * task that moves nothing by itself) also move that open opportunity of its
   * customer to that stage; `outcome_note` and `next_task` are saved in the
   * same step (all or nothing).
   */
  completeTask(id: number, body?: CompleteCrmTaskBody): Observable<CrmTask> {
    return this.http
      .post<ApiResponse<CrmTask>>(`${this.base}/crm/tasks/${id}/complete`, body ?? {})
      .pipe(map((r) => r.data));
  }

  reopenTask(id: number): Observable<CrmTask> {
    return this.http
      .post<ApiResponse<CrmTask>>(`${this.base}/crm/tasks/${id}/reopen`, {})
      .pipe(map((r) => r.data));
  }

  /** Quotations of one customer, to link an opportunity (`quotations:read`). */
  customerQuotations(
    customerId: number,
  ): Observable<{ id: number; quotation_number: string; status: string; grand_total: string }[]> {
    return this.http
      .get<
        ApiResponse<{
          data: { id: number; quotation_number: string; status: string; grand_total: string }[];
        }>
      >(`${environment.apiUrl}/store/quotations`, {
        params: toParams({ customer_id: customerId, limit: 50 }),
      })
      .pipe(map((r) => r.data?.data ?? []));
  }

  // ── Pipeline ──────────────────────────────────────────────
  pipelines(): Observable<CrmPipeline[]> {
    return this.http
      .get<ApiResponse<CrmPipeline[]>>(`${this.base}/crm/pipelines`)
      .pipe(map((r) => r.data));
  }

  /** QUI-1135: segment rule of a stage (add to / remove from on entering). */
  updateStageSegmentRule(
    stageId: number,
    body: { on_enter_add_segment_id: number | null; on_enter_remove_segment_id: number | null },
  ): Observable<CrmStage> {
    return this.http
      .patch<ApiResponse<CrmStage>>(`${this.base}/crm/stages/${stageId}`, body)
      .pipe(map((r) => r.data));
  }

  board(query: CrmBoardQuery): Observable<CrmBoard> {
    return this.http
      .get<ApiResponse<CrmBoard>>(`${this.base}/crm/opportunities`, {
        params: toParams(query),
      })
      .pipe(map((r) => r.data));
  }

  /**
   * Open opportunities of one customer the viewer sees (task form).
   * `includeId`, the opportunity of the task being edited, always comes back
   * while it is open, even past the first page.
   */
  openOpportunities(customerId: number, includeId?: number): Observable<CrmOpenOpportunity[]> {
    return this.http
      .get<ApiResponse<CrmOpenOpportunity[]>>(`${this.base}/crm/opportunities/open`, {
        params: toParams({ customer_id: customerId, include_id: includeId }),
      })
      .pipe(map((r) => r.data ?? []));
  }

  createOpportunity(body: SaveCrmOpportunity): Observable<CrmOpportunity> {
    return this.http
      .post<ApiResponse<CrmOpportunity>>(`${this.base}/crm/opportunities`, body)
      .pipe(map((r) => r.data));
  }

  updateOpportunity(id: number, body: SaveCrmOpportunity): Observable<CrmOpportunity> {
    return this.http
      .patch<ApiResponse<CrmOpportunity>>(`${this.base}/crm/opportunities/${id}`, body)
      .pipe(map((r) => r.data));
  }

  moveOpportunity(
    id: number,
    body: { stage_id: number; sort_order?: number; lost_reason?: string },
  ): Observable<CrmOpportunity> {
    return this.http
      .post<ApiResponse<CrmOpportunity>>(
        `${this.base}/crm/opportunities/${id}/move`,
        body,
      )
      .pipe(map((r) => r.data));
  }

  winOpportunity(id: number): Observable<CrmOpportunity> {
    return this.http
      .post<ApiResponse<CrmOpportunity>>(`${this.base}/crm/opportunities/${id}/win`, {})
      .pipe(map((r) => r.data));
  }

  loseOpportunity(id: number, lostReason: string): Observable<CrmOpportunity> {
    return this.http
      .post<ApiResponse<CrmOpportunity>>(`${this.base}/crm/opportunities/${id}/lose`, {
        lost_reason: lostReason,
      })
      .pipe(map((r) => r.data));
  }

  deleteOpportunity(id: number): Observable<{ id: number }> {
    return this.http
      .delete<ApiResponse<{ id: number }>>(`${this.base}/crm/opportunities/${id}`)
      .pipe(map((r) => r.data));
  }

  // ── Stage templates ───────────────────────────────────────
  listStageTemplates(): Observable<CrmStageTemplate[]> {
    return this.http
      .get<ApiResponse<CrmStageTemplate[]>>(`${this.base}/crm/stage-templates`)
      .pipe(map((r) => r.data));
  }

  createStageTemplate(
    body: Required<SaveCrmStageTemplate>,
  ): Observable<CrmStageTemplate> {
    return this.http
      .post<ApiResponse<CrmStageTemplate>>(`${this.base}/crm/stage-templates`, body)
      .pipe(map((r) => r.data));
  }

  updateStageTemplate(id: number, body: SaveCrmStageTemplate): Observable<CrmStageTemplate> {
    return this.http
      .patch<ApiResponse<CrmStageTemplate>>(`${this.base}/crm/stage-templates/${id}`, body)
      .pipe(map((r) => r.data));
  }

  deleteStageTemplate(id: number): Observable<{ id: number }> {
    return this.http
      .delete<ApiResponse<{ id: number }>>(`${this.base}/crm/stage-templates/${id}`)
      .pipe(map((r) => r.data));
  }

  createPipeline(body: { name: string; template_id: number }): Observable<CrmPipeline> {
    return this.http
      .post<ApiResponse<CrmPipeline>>(`${this.base}/crm/pipelines`, body)
      .pipe(map((r) => r.data));
  }

  // ── Pipeline manager (QUI-1220) ───────────────────────────
  /** Every pipeline (archived included) with its open opportunities count. */
  managedPipelines(): Observable<CrmManagedPipeline[]> {
    return this.http
      .get<ApiResponse<CrmManagedPipeline[]>>(`${this.base}/crm/pipelines/manage`)
      .pipe(map((r) => r.data ?? []));
  }

  updatePipeline(id: number, body: UpdateCrmPipeline): Observable<CrmManagedPipeline> {
    return this.http
      .patch<ApiResponse<CrmManagedPipeline>>(`${this.base}/crm/pipelines/${id}`, body)
      .pipe(map((r) => r.data));
  }

  duplicatePipeline(id: number, name: string): Observable<CrmManagedPipeline> {
    return this.http
      .post<ApiResponse<CrmManagedPipeline>>(`${this.base}/crm/pipelines/${id}/duplicate`, { name })
      .pipe(map((r) => r.data));
  }

  reorderPipelines(ids: number[]): Observable<CrmManagedPipeline[]> {
    return this.http
      .post<ApiResponse<CrmManagedPipeline[]>>(`${this.base}/crm/pipelines/reorder`, { ids })
      .pipe(map((r) => r.data ?? []));
  }

  reorderStages(pipelineId: number, ids: number[]): Observable<CrmManagedPipeline> {
    return this.http
      .post<ApiResponse<CrmManagedPipeline>>(
        `${this.base}/crm/pipelines/${pipelineId}/stages/reorder`,
        { ids },
      )
      .pipe(map((r) => r.data));
  }

  /** Pins (or with null unpins) the viewer's pipeline. */
  pinPipeline(pipelineId: number | null): Observable<{ pipeline_id: number | null }> {
    return this.http
      .put<ApiResponse<{ pipeline_id: number | null }>>(`${this.base}/crm/pipelines/pin`, {
        pipeline_id: pipelineId,
      })
      .pipe(map((r) => r.data));
  }

  createStage(
    pipelineId: number,
    body: { name: string; kind?: CrmStageKind; probability?: number; color?: string; stale_after_days?: number | null },
  ): Observable<CrmStage> {
    return this.http
      .post<ApiResponse<CrmStage>>(`${this.base}/crm/pipelines/${pipelineId}/stages`, body)
      .pipe(map((r) => r.data));
  }

  /** Name, color, probability, active, stale days or segment rules of a stage. */
  updateStage(
    stageId: number,
    body: Partial<Pick<CrmStage, 'name' | 'probability' | 'color' | 'is_active' | 'stale_after_days' | 'on_enter_add_segment_id' | 'on_enter_remove_segment_id'>>,
  ): Observable<CrmStage> {
    return this.http
      .patch<ApiResponse<CrmStage>>(`${this.base}/crm/stages/${stageId}`, body)
      .pipe(map((r) => r.data));
  }

  // ── Opportunity attachments (QUI-1220) ────────────────────
  opportunityAttachments(id: number): Observable<CrmOpportunityAttachment[]> {
    return this.http
      .get<ApiResponse<CrmOpportunityAttachment[]>>(`${this.base}/crm/opportunities/${id}/attachments`)
      .pipe(map((r) => r.data ?? []));
  }

  uploadOpportunityAttachment(id: number, file: File): Observable<CrmOpportunityAttachment> {
    const form = new FormData();
    form.append('file', file);
    return this.http
      .post<ApiResponse<CrmOpportunityAttachment>>(
        `${this.base}/crm/opportunities/${id}/attachments`,
        form,
      )
      .pipe(map((r) => r.data));
  }

  deleteOpportunityAttachment(id: number, attachmentId: number): Observable<{ id: number }> {
    return this.http
      .delete<ApiResponse<{ id: number }>>(
        `${this.base}/crm/opportunities/${id}/attachments/${attachmentId}`,
      )
      .pipe(map((r) => r.data));
  }

  applyStageTemplate(pipelineId: number, templateId: number): Observable<CrmPipeline> {
    return this.http
      .post<ApiResponse<CrmPipeline>>(`${this.base}/crm/pipelines/${pipelineId}/apply-template`, {
        template_id: templateId,
      })
      .pipe(map((r) => r.data));
  }
}
