import { Injectable, OnModuleInit } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import {
  formatStoreDate,
  formatStoreTime,
  resolveStoreTimezone,
} from '../../../../common/utils/store-timezone.util';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { NotificationFlowPolicyService } from '../../notifications/flows/notification-flow-policy.service';
import {
  NoticeProviderRegistry,
  type ExternalNoticeProvider,
  type NoticeContent,
  type NoticeFilters,
  type NoticePayload,
  type NoticeSource,
} from '../../notifications/external/notice-provider.registry';
import type { NoticeWhatsappTemplate } from '../../notifications/external/notice-whatsapp.channel';
import { CashSessionCloseDataProvider } from '../../print-formats/providers/cash-session-close.provider';
import type { CashSessionCloseReport } from '../sessions/interfaces/cash-session-close-report.interface';
import { findOwnerEmails } from '../sessions/owner-emails';
import { SessionsService } from '../sessions/sessions.service';
import { buildCloseNotice } from './close-notice.content';

export const CASH_CLOSE_REPORT_FLOW = 'cash_close_report';

/** `cash_register_ids` vacío = todas las cajas. */
export interface CloseNoticeFilters {
  cash_register_ids: number[];
  only_difference: boolean;
}

const TEMPLATE: NoticeWhatsappTemplate = {
  name: 'vendix_cierre_caja_v1',
  label: 'Cierre de caja',
  design: (pageUrl) => ({
    name: 'vendix_cierre_caja_v1',
    language: 'es',
    category: 'UTILITY',
    header: null,
    body: {
      text: 'Cierre de caja: {{1}}\nCerró: {{2}}\nVentas: {{3}}\nContado: {{4}}\nDiferencia: {{5}}\nEl enlace con el detalle vence en 7 días.',
      examples: ['Caja principal', 'Ana Torres', '$1.280.000', '$895.000', 'Faltante $5.000'],
    },
    footer: null,
    buttons: [
      { type: 'URL', text: 'Ver detalle', url: `${pageUrl('detail')}{{1}}`, example: `${pageUrl('detail')}ejemplo` },
      { type: 'URL', text: 'Dejar de recibir', url: `${pageUrl('stop')}{{1}}`, example: `${pageUrl('stop')}ejemplo` },
    ],
  }),
};

/**
 * QUI-1379 · «Enviar cada cierre». Las cifras salen de
 * `SessionsService.getCloseReport`, la misma fuente de la pantalla, el ticket
 * y el correo de cierre ciego: aquí no se recalcula nada.
 */
@Injectable()
export class CloseNoticeProvider implements ExternalNoticeProvider, OnModuleInit {
  readonly flow_key = CASH_CLOSE_REPORT_FLOW;
  readonly what = 'el resumen de cada cierre de caja';
  readonly whatsapp_template = TEMPLATE;

  constructor(
    private readonly registry: NoticeProviderRegistry,
    private readonly prisma: GlobalPrismaService,
    private readonly storePrisma: StorePrismaService,
    private readonly sessions: SessionsService,
    private readonly flowPolicy: NotificationFlowPolicyService,
    private readonly moduleRef: ModuleRef,
  ) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  async normalizeFilters(store_id: number, raw: unknown): Promise<NoticeFilters> {
    const input = (raw ?? {}) as Partial<Record<keyof CloseNoticeFilters, unknown>>;
    const ids = input.cash_register_ids ?? [];
    const only_difference = input.only_difference ?? false;
    if (
      !Array.isArray(ids) ||
      ids.length > 200 ||
      !ids.every((id) => Number.isInteger(id) && id > 0) ||
      typeof only_difference !== 'boolean'
    ) {
      throw new VendixHttpException(ErrorCodes.NOTICE_RECIPIENT_FILTERS_INVALID);
    }
    const cash_register_ids = [...new Set(ids as number[])];
    if (cash_register_ids.length > 0) {
      const own = await this.prisma.cash_registers.count({
        where: { store_id, id: { in: cash_register_ids } },
      });
      if (own !== cash_register_ids.length) {
        throw new VendixHttpException(ErrorCodes.NOTICE_RECIPIENT_FILTERS_INVALID);
      }
    }
    return { cash_register_ids, only_difference };
  }

  async filterOptions(store_id: number): Promise<Record<string, unknown>> {
    return {
      cash_registers: await this.prisma.cash_registers.findMany({
        where: { store_id },
        select: { id: true, name: true, is_active: true },
        orderBy: { name: 'asc' },
      }),
    };
  }

  async loadSource(store_id: number, source_id: number): Promise<NoticeSource | null> {
    const session = await this.prisma.cash_register_sessions.findFirst({
      where: { id: source_id, store_id, status: 'closed' },
      select: { cash_register_id: true, difference: true },
    });
    if (!session) return null;
    return {
      matches: (filters) => {
        const { cash_register_ids = [], only_difference = false } = filters as Partial<CloseNoticeFilters>;
        if (cash_register_ids.length > 0 && !cash_register_ids.includes(session.cash_register_id)) return false;
        return !only_difference || Number(session.difference ?? 0) !== 0;
      },
    };
  }

  async resendPayload(_store_id: number, previous: NoticePayload | null): Promise<NoticePayload> {
    return { blind_close: previous?.blind_close === true || (await this.sessions.isBlindClose()) };
  }

  /** En cierre ciego el cajero no recibe lo que hoy no puede ver. */
  adminsOnly(payload: NoticePayload): boolean {
    return payload.blind_close === true;
  }

  /** Los dueños ya reciben el cierre ciego por `cash_blind_close_email`. */
  async coveredEmails(store_id: number, payload: NoticePayload): Promise<string[]> {
    if (payload.blind_close !== true) return [];
    const flow = await this.flowPolicy.resolveFlow(store_id, 'cash_blind_close_email');
    if (!flow.email_enabled) return [];
    const store = await this.prisma.stores.findUnique({
      where: { id: store_id },
      select: { organization_id: true },
    });
    return store ? findOwnerEmails(this.prisma, store.organization_id) : [];
  }

  async content(store_id: number, source_id: number | null): Promise<NoticeContent> {
    const [report, store, tz] = await Promise.all([
      source_id === null ? this.sampleReport() : this.sessions.getCloseReport(source_id),
      this.prisma.stores.findUnique({ where: { id: store_id }, select: { name: true } }),
      resolveStoreTimezone(this.storePrisma, store_id),
    ]);
    const at = (iso: string | null) => {
      if (!iso) return null;
      const date = new Date(iso);
      return `${formatStoreDate(date, tz)} ${formatStoreTime(date, tz)}`;
    };
    return buildCloseNotice({
      report,
      storeName: store?.name ?? null,
      openedAt: at(report.session.opened_at) ?? '',
      closedAt: at(report.session.closed_at),
    });
  }

  /** El cierre de ejemplo que ya usa la vista previa del ticket. */
  private async sampleReport(): Promise<CashSessionCloseReport> {
    const data = await this.moduleRef
      .get(CashSessionCloseDataProvider, { strict: false })
      .getSampleData();
    const report = data.custom_variables?.cash_report as unknown as CashSessionCloseReport;
    const now = new Date().toISOString();
    return {
      ...report,
      session: {
        ...report.session,
        register: { id: 0, name: 'Caja de ejemplo', code: null },
        // El ticket los trae ya formateados.
        opened_at: now,
        closed_at: now,
      },
    };
  }
}
