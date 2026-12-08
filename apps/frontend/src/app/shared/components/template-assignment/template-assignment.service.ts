import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable, map } from 'rxjs';
import { environment } from '../../../../environments/environment';
import { templatesUrl } from '../../constants/templates-module.constant';

/** QUI-1131 · Same values as the backend `template_assignment_scope_enum`. */
export type TemplateAssignmentScope =
  | 'product'
  | 'order_event'
  | 'campaign'
  | 'workflow_node'
  | 'automatic_email';

/** QUI-1131 · Same values as the backend `template_channel_enum`. */
export type TemplateChannel = 'email' | 'whatsapp';

export interface TemplateAssignment {
  id: number;
  scope: TemplateAssignmentScope;
  scope_ref: string;
  channel: TemplateChannel;
  template_id: number;
  enabled: boolean;
}

export interface TemplateAssignmentValue {
  channel: TemplateChannel;
  template_id: number | null;
  enabled: boolean;
}

export interface TemplateOption {
  id: number;
  name: string;
}

/**
 * Where the templates of a channel come from. Email (QUI-1131) and WhatsApp
 * (QUI-1132) are registered here with `registerSource`.
 */
export interface TemplateChannelSource {
  /** Switch text, e.g. «Enviar este correo». */
  toggleLabel: string;
  /** Selector label, e.g. «Plantilla de correo». */
  selectorLabel: string;
  /**
   * Channel tab of Configuración → Plantillas (QUI-1199): «Crear una
   * plantilla» when the list is empty, and the base of «Editar plantilla»
   * (`<manageRoute>/<id>`).
   */
  manageRoute: string;
  /** Templates the place (`scope`) can use; a campaign may need fewer. */
  list(scope?: TemplateAssignmentScope): Observable<TemplateOption[]>;
}

interface ApiResponse<T> {
  success: boolean;
  data: T;
}

@Injectable({ providedIn: 'root' })
export class TemplateAssignmentService {
  private readonly http = inject(HttpClient);
  private readonly apiUrl = `${environment.apiUrl}/store/template-assignments`;
  private readonly sources = new Map<TemplateChannel, TemplateChannelSource>();

  constructor() {
    this.registerSource('email', {
      toggleLabel: 'Enviar este correo',
      selectorLabel: 'Plantilla de correo',
      manageRoute: templatesUrl('email'),
      list: () =>
        this.http
          .get<ApiResponse<Array<{ id: number; name: string; is_active: boolean }>>>(
            `${environment.apiUrl}/store/email-template-library`,
          )
          .pipe(
            map((res) =>
              (res.data ?? [])
                .filter((row) => row.is_active)
                .map((row) => ({ id: row.id, name: row.name })),
            ),
          ),
    });
    // QUI-1132 · Only approved templates Vendix can fill and send; a campaign
    // only marketing ones it can fill without an order or a booking.
    this.registerSource('whatsapp', {
      toggleLabel: 'Enviar este WhatsApp',
      selectorLabel: 'Plantilla de WhatsApp',
      manageRoute: templatesUrl('whatsapp'),
      list: (scope) =>
        this.http
          .get<
            ApiResponse<
              Array<{
                id: number;
                name: string;
                language: string;
                status: string;
                category: string;
                is_active?: boolean;
                send_blocker: string | null;
                campaign_blocker?: string | null;
              }>
            >
          >(`${environment.apiUrl}/store/customers/crm/whatsapp-templates`, {
            params: { status: 'APPROVED' },
          })
          .pipe(
            map((res) =>
              (res.data ?? [])
                // QUI-1199 (H3): a switched-off template resolves to nothing, so it is not offered.
                .filter((row) => row.status === 'APPROVED' && !row.send_blocker && row.is_active !== false)
                .filter(
                  (row) =>
                    scope !== 'campaign' || (row.category === 'MARKETING' && !row.campaign_blocker),
                )
                .map((row) => ({ id: row.id, name: `${row.name} (${row.language})` })),
            ),
          ),
    });
  }

  registerSource(channel: TemplateChannel, source: TemplateChannelSource): void {
    this.sources.set(channel, source);
  }

  source(channel: TemplateChannel): TemplateChannelSource | undefined {
    return this.sources.get(channel);
  }

  list(scope: TemplateAssignmentScope, scopeRef?: string) {
    const params: Record<string, string> = { scope };
    if (scopeRef) params['scope_ref'] = scopeRef;
    return this.http
      .get<ApiResponse<TemplateAssignment[]>>(this.apiUrl, { params })
      .pipe(map((res) => res.data ?? []));
  }

  upsert(
    scope: TemplateAssignmentScope,
    scopeRef: string,
    value: TemplateAssignmentValue,
  ) {
    return this.http
      .put<ApiResponse<TemplateAssignment | null>>(this.apiUrl, {
        scope,
        scope_ref: scopeRef,
        channel: value.channel,
        template_id: value.template_id,
        enabled: value.enabled,
      })
      .pipe(map((res) => res.data));
  }
}
