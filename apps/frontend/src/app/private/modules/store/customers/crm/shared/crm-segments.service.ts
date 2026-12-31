import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Observable, map } from 'rxjs';
import { environment } from '../../../../../../../environments/environment';
import {
  CampaignContentInput,
  CampaignCoupon,
  CampaignEmailTemplate,
  CampaignTestEmailResult,
  CampaignEstimate,
  CampaignFollowUpInput,
  CampaignFollowUpResult,
  CampaignHistoryQuery,
  CampaignRecipientStatus,
  CampaignSendWindow,
  CampaignResult,
  CampaignRecipientsPage,
  CampaignRecipient,
  CampaignsPage,
  ConfirmedPrizes,
  CreateCrmCampaign,
  CrmCampaign,
  CrmCampaignDetail,
  CrmCampaignWithEstimate,
  CrmSegment,
  CustomerCampaignMessage,
  CustomerCampaignsPage,
  LaunchCrmCampaign,
  SaveCrmSegment,
  SaveManualCrmSegment,
  SegmentCustomer,
  SegmentCustomersPage,
  SegmentGroup,
  SegmentMembersAddResult,
  SegmentMembersImportResult,
  SegmentMembersRemoveResult,
  SegmentPreview,
  ScheduledSendsEstimate,
  UpdateCrmCampaign,
} from './crm-segments.interface';

interface ApiResponse<T> {
  success: boolean;
  data: T;
  message?: string;
  meta?: Record<string, unknown>;
}

interface PageMeta {
  total?: number;
  page?: number;
  totalPages?: number;
}

interface SegmentCustomersMeta {
  segment_total?: number;
  outside?: SegmentCustomersPage['outside'];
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

function toPage<T>(r: ApiResponse<T[]>): { data: T[]; total: number; page: number; totalPages: number } {
  const meta = (r.meta ?? {}) as PageMeta;
  return {
    data: r.data,
    total: meta.total ?? r.data.length,
    page: meta.page ?? 1,
    totalPages: meta.totalPages ?? 1,
  };
}

/** HTTP client of CRM segments and marketing campaigns. */
@Injectable({ providedIn: 'root' })
export class CrmSegmentsService {
  private readonly http = inject(HttpClient);
  private readonly segmentsUrl = `${environment.apiUrl}/store/customers/crm/segments`;
  private readonly campaignsUrl = `${environment.apiUrl}/store/customers/crm/campaigns`;

  // ── Segments ──────────────────────────────────────────────
  segments(): Observable<CrmSegment[]> {
    return this.http.get<ApiResponse<CrmSegment[]>>(this.segmentsUrl).pipe(map((r) => r.data));
  }

  segment(id: number): Observable<CrmSegment> {
    return this.http
      .get<ApiResponse<CrmSegment>>(`${this.segmentsUrl}/${id}`)
      .pipe(map((r) => r.data));
  }

  /** Cities of the store customers, for the guided «Vive en» condition. */
  segmentCities(): Observable<string[]> {
    return this.http
      .get<ApiResponse<string[]>>(`${this.segmentsUrl}/options/cities`)
      .pipe(map((r) => r.data));
  }

  previewSegment(filter: SegmentGroup): Observable<SegmentPreview> {
    return this.http
      .post<ApiResponse<SegmentPreview>>(`${this.segmentsUrl}/preview`, { filter })
      .pipe(map((r) => r.data));
  }

  createSegment(body: SaveCrmSegment | SaveManualCrmSegment): Observable<CrmSegment> {
    return this.http
      .post<ApiResponse<CrmSegment>>(this.segmentsUrl, body)
      .pipe(map((r) => r.data));
  }

  updateSegment(id: number, body: Partial<SaveCrmSegment>): Observable<CrmSegment> {
    return this.http
      .patch<ApiResponse<CrmSegment>>(`${this.segmentsUrl}/${id}`, body)
      .pipe(map((r) => r.data));
  }

  deleteSegment(id: number): Observable<{ id: number }> {
    return this.http
      .delete<ApiResponse<{ id: number }>>(`${this.segmentsUrl}/${id}`)
      .pipe(map((r) => r.data));
  }

  segmentCustomers(
    id: number,
    query: { page?: number; limit?: number; search?: string },
  ): Observable<SegmentCustomersPage> {
    return this.http
      .get<ApiResponse<SegmentCustomer[]>>(`${this.segmentsUrl}/${id}/customers`, {
        params: toParams(query),
      })
      .pipe(
        map((r) => {
          const page = toPage(r);
          const meta = (r.meta ?? {}) as SegmentCustomersMeta;
          return {
            ...page,
            segmentTotal: meta.segment_total ?? page.total,
            outside: meta.outside ?? null,
          };
        }),
      );
  }

  /** Adds customers by hand (at most 500 per call). */
  addSegmentMembers(id: number, customerIds: number[]): Observable<SegmentMembersAddResult> {
    return this.http
      .post<ApiResponse<SegmentMembersAddResult>>(`${this.segmentsUrl}/${id}/members`, {
        customer_ids: customerIds,
      })
      .pipe(map((r) => r.data));
  }

  /** Removes the manual membership of customers; rules are not touched. */
  removeSegmentMembers(id: number, customerIds: number[]): Observable<SegmentMembersRemoveResult> {
    return this.http
      .post<ApiResponse<SegmentMembersRemoveResult>>(`${this.segmentsUrl}/${id}/members/remove`, {
        customer_ids: customerIds,
      })
      .pipe(map((r) => r.data));
  }

  /** Adds the customers whose email, document or phone is in `identifiers`. */
  importSegmentMembers(id: number, identifiers: string[]): Observable<SegmentMembersImportResult> {
    return this.http
      .post<ApiResponse<SegmentMembersImportResult>>(`${this.segmentsUrl}/${id}/members/import`, {
        identifiers,
      })
      .pipe(map((r) => r.data));
  }

  /** A new manual segment with exactly the members the segment has now. */
  freezeSegment(id: number, body: { name: string; description?: string | null }): Observable<CrmSegment> {
    return this.http
      .post<ApiResponse<CrmSegment>>(`${this.segmentsUrl}/${id}/freeze`, body)
      .pipe(map((r) => r.data));
  }

  // ── Campaigns ─────────────────────────────────────────────
  /** `scheduled_at`: the benefit of the loyalty card is checked against its date. */
  estimateCampaign(body: CampaignContentInput & { scheduled_at?: string }): Observable<CampaignEstimate> {
    return this.http
      .post<ApiResponse<CampaignEstimate>>(`${this.campaignsUrl}/estimate`, body)
      .pipe(map((r) => r.data));
  }

  /** Active library templates an email campaign can send. */
  emailTemplates(): Observable<CampaignEmailTemplate[]> {
    return this.http
      .get<ApiResponse<CampaignEmailTemplate[]>>(`${environment.apiUrl}/store/email-template-library`)
      .pipe(map((r) => (r.data ?? []).filter((template) => template.is_active)));
  }

  /** Active coupons of the store, for the `{{promotion.*}}` tokens (QUI-1131). */
  activeCoupons(): Observable<CampaignCoupon[]> {
    return this.http
      .get<ApiResponse<Array<{ id: number; code: string; name: string; is_active: boolean }>>>(
        `${environment.apiUrl}/store/coupons`,
        { params: { is_active: 'true', limit: '100', sort_by: 'created_at', sort_order: 'desc' } },
      )
      .pipe(
        map((r) =>
          (r.data ?? [])
            .filter((coupon) => coupon.is_active)
            .map(({ id, code, name }) => ({ id, code, name })),
        ),
      );
  }

  /** Sends the template, with sample data, to the current user. */
  sendCampaignTestEmail(emailTemplateId: number): Observable<CampaignTestEmailResult> {
    return this.http
      .post<ApiResponse<CampaignTestEmailResult>>(`${this.campaignsUrl}/test-email`, {
        email_template_id: emailTemplateId,
      })
      .pipe(map((r) => r.data));
  }

  campaigns(query: {
    page?: number;
    limit?: number;
    kind?: 'all' | 'prepared' | 'sends' | 'saved';
  }): Observable<CampaignsPage> {
    return this.http
      .get<ApiResponse<CrmCampaign[]>>(this.campaignsUrl, { params: toParams(query) })
      .pipe(map(toPage));
  }

  createCampaign(body: CreateCrmCampaign): Observable<CrmCampaignWithEstimate> {
    return this.http
      .post<ApiResponse<CrmCampaignWithEstimate>>(this.campaignsUrl, body)
      .pipe(map((r) => r.data));
  }

  campaign(id: number): Observable<CrmCampaignDetail> {
    return this.http
      .get<ApiResponse<CrmCampaignDetail>>(`${this.campaignsUrl}/${id}`)
      .pipe(map((r) => r.data));
  }

  /** Edits a draft or a prepared campaign. */
  updateCampaign(id: number, body: UpdateCrmCampaign): Observable<CrmCampaignWithEstimate> {
    return this.http
      .patch<ApiResponse<CrmCampaignWithEstimate>>(`${this.campaignsUrl}/${id}`, body)
      .pipe(map((r) => r.data));
  }

  /** What the scheduled sends of a prepared campaign cost with new content. */
  estimateScheduledSends(id: number, body: CampaignContentInput): Observable<ScheduledSendsEstimate> {
    return this.http
      .post<ApiResponse<ScheduledSendsEstimate>>(`${this.campaignsUrl}/${id}/scheduled/estimate`, body)
      .pipe(map((r) => r.data));
  }

  /** A new prepared campaign with the same content. */
  duplicateCampaign(id: number): Observable<CrmCampaignDetail> {
    return this.http
      .post<ApiResponse<CrmCampaignDetail>>(`${this.campaignsUrl}/${id}/duplicate`, {})
      .pipe(map((r) => r.data));
  }

  /** Moves a scheduled send that has not started. */
  rescheduleCampaign(
    id: number,
    body: { scheduled_at: string; confirm_estimated_cost: number; confirm_prizes?: ConfirmedPrizes },
  ): Observable<CrmCampaignDetail> {
    return this.http
      .post<ApiResponse<CrmCampaignDetail>>(`${this.campaignsUrl}/${id}/reschedule`, body)
      .pipe(map((r) => r.data));
  }

  /**
   * When a send confirmed now, or for `at`, goes out (QUI-1495). For the
   * loyalty card, when its notice sounds: the benefit is there before.
   */
  campaignSendWindow(at: string | null, channel?: 'loyalty_card'): Observable<CampaignSendWindow> {
    return this.http
      .get<ApiResponse<CampaignSendWindow>>(`${this.campaignsUrl}/send-window`, { params: toParams({ at, channel }) })
      .pipe(map((r) => r.data));
  }

  /** `scheduledAt`: the new date being chosen, when it changes the summary. */
  estimateSavedCampaign(id: number, scheduledAt?: string | null): Observable<CampaignEstimate> {
    return this.http
      .post<ApiResponse<CampaignEstimate>>(
        `${this.campaignsUrl}/${id}/estimate`,
        scheduledAt ? { scheduled_at: scheduledAt } : {},
      )
      .pipe(map((r) => r.data));
  }

  sendCampaign(
    id: number,
    confirmEstimatedCost: number,
    confirmPrizes?: ConfirmedPrizes,
  ): Observable<CrmCampaignDetail> {
    return this.http
      .post<ApiResponse<CrmCampaignDetail>>(`${this.campaignsUrl}/${id}/send`, {
        confirm_estimated_cost: confirmEstimatedCost,
        ...(confirmPrizes && { confirm_prizes: confirmPrizes }),
      })
      .pipe(map((r) => r.data));
  }

  /** Summary of launching a prepared campaign to these segments. */
  estimateLaunch(
    id: number,
    segmentIds: number[],
    scheduledAt?: string | null,
  ): Observable<CampaignEstimate> {
    return this.http
      .post<ApiResponse<CampaignEstimate>>(`${this.campaignsUrl}/${id}/launch/estimate`, {
        segment_ids: segmentIds,
        ...(scheduledAt && { scheduled_at: scheduledAt }),
      })
      .pipe(map((r) => r.data));
  }

  /** Launches a prepared campaign; returns the new send. */
  launchCampaign(id: number, body: LaunchCrmCampaign): Observable<CrmCampaignDetail> {
    return this.http
      .post<ApiResponse<CrmCampaignDetail>>(`${this.campaignsUrl}/${id}/launch`, body)
      .pipe(map((r) => r.data));
  }

  cancelCampaign(id: number): Observable<CrmCampaignDetail> {
    return this.http
      .post<ApiResponse<CrmCampaignDetail>>(`${this.campaignsUrl}/${id}/cancel`, {})
      .pipe(map((r) => r.data));
  }

  campaignRecipients(
    id: number,
    query: {
      page?: number;
      limit?: number;
      status?: CampaignRecipientStatus;
      result?: CampaignResult;
      search?: string;
    },
  ): Observable<CampaignRecipientsPage> {
    return this.http
      .get<ApiResponse<CampaignRecipient[]>>(`${this.campaignsUrl}/${id}/recipients`, {
        params: toParams(query),
      })
      .pipe(map(toPage));
  }

  /** Every send, newest first, with its results and who sent it (QUI-1482). */
  campaignHistory(query: CampaignHistoryQuery): Observable<CampaignsPage> {
    return this.http
      .get<ApiResponse<CrmCampaign[]>>(`${this.campaignsUrl}/history`, { params: toParams(query) })
      .pipe(map(toPage));
  }

  /** Campaigns one customer received. */
  customerCampaigns(
    customerId: number,
    query: { page?: number; limit?: number },
  ): Observable<CustomerCampaignsPage> {
    return this.http
      .get<ApiResponse<CustomerCampaignMessage[]>>(
        `${this.campaignsUrl}/by-customer/${customerId}`,
        { params: toParams(query) },
      )
      .pipe(map(toPage));
  }

  /** Excel of a send with every recipient. */
  exportCampaign(id: number): Observable<Blob> {
    return this.http.get(`${this.campaignsUrl}/${id}/export`, { responseType: 'blob' });
  }

  estimateCampaignRetry(id: number): Observable<CampaignEstimate> {
    return this.http
      .post<ApiResponse<CampaignEstimate>>(`${this.campaignsUrl}/${id}/retry/estimate`, {})
      .pipe(map((r) => r.data));
  }

  /** Sends again only the failed messages, in the same send. */
  retryCampaign(id: number, confirmEstimatedCost: number): Observable<CrmCampaignDetail> {
    return this.http
      .post<ApiResponse<CrmCampaignDetail>>(`${this.campaignsUrl}/${id}/retry`, {
        confirm_estimated_cost: confirmEstimatedCost,
      })
      .pipe(map((r) => r.data));
  }

  /** Segment, tasks or opportunities with one group of recipients. */
  followUpCampaign(id: number, body: CampaignFollowUpInput): Observable<CampaignFollowUpResult> {
    return this.http
      .post<ApiResponse<CampaignFollowUpResult>>(`${this.campaignsUrl}/${id}/follow-up`, body)
      .pipe(map((r) => r.data));
  }
}
