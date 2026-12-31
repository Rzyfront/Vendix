import { Injectable } from '@nestjs/common';
import { AuditResource, AuditService } from '@common/audit/audit.service';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import type { UpdateLoyaltyNoticeSettingsDto } from '../dto/loyalty-notice-settings.dto';
import { isLoyaltyAvailable, LoyaltySettingsService } from '../settings/loyalty-settings.service';
import { noticeTemplateProblem } from './loyalty-notice-messages.service';
import { MAX_PER_WEEK } from './notice-rules';

const SETTINGS = {
  notice_channel: true,
  notice_template_id: true,
  notices_per_week: true,
  away_days: true,
} as const;

/** QUI-1492 — por dónde y cuántos avisos comerciales manda la tienda. */
@Injectable()
export class LoyaltyNoticeSettingsService {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly settings: LoyaltySettingsService,
    private readonly audit: AuditService,
  ) {}

  async read(store_id: number) {
    await this.checkAvailable(store_id);
    return this.current(store_id);
  }

  /** Las que sirven primero. `problem`: qué le falta a la que no sirve. */
  async templates(store_id: number): Promise<Array<{ id: number; name: string; language: string; problem: string | null }>> {
    await this.checkAvailable(store_id);
    const rows = await this.prisma.crm_message_templates.findMany({
      where: { store_id, category: 'MARKETING' },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
    return rows
      .map((row) => ({ id: row.id, name: row.name, language: row.language, problem: noticeTemplateProblem(row) }))
      .sort((a, b) => Number(a.problem !== null) - Number(b.problem !== null));
  }

  async update(
    owner: { store_id: number; organization_id: number; user_id: number },
    change: UpdateLoyaltyNoticeSettingsDto,
  ) {
    const { store_id, user_id } = owner;
    await this.checkAvailable(store_id);
    const before = await this.current(store_id);
    const after = {
      channel: change.channel === undefined ? before.channel : change.channel,
      template_id: change.template_id === undefined ? before.template_id : change.template_id,
      per_week: change.per_week ?? before.per_week,
      away_days: change.away_days === undefined ? before.away_days : change.away_days,
    };
    // Solo si cambia el envío: con la plantilla caída, el dueño igual puede bajar el límite.
    const changed = after.channel !== before.channel || after.template_id !== before.template_id;
    if (changed && (after.channel === 'whatsapp' || change.template_id)) {
      await this.checkTemplate(store_id, after.template_id);
    }
    const data = {
      notice_channel: after.channel,
      // Se conserva con otro medio: al volver a WhatsApp no hay que elegirla otra vez.
      notice_template_id: after.template_id,
      notices_per_week: after.per_week,
      away_days: after.away_days,
      updated_by: user_id,
    };
    await this.prisma.store_loyalty_settings.upsert({
      where: { store_id },
      create: { store_id, ...data },
      update: data,
    });
    const saved = await this.current(store_id);
    await this.audit.log({
      userId: user_id,
      storeId: store_id,
      organizationId: owner.organization_id,
      action: 'LOYALTY_NOTICE_SETTINGS_UPDATED',
      resource: AuditResource.SETTINGS,
      resourceId: store_id,
      oldValues: before,
      newValues: saved,
    });
    return saved;
  }

  private async checkAvailable(store_id: number): Promise<void> {
    if (!isLoyaltyAvailable(await this.settings.switches(store_id))) {
      throw new VendixHttpException(ErrorCodes.LOYALTY_NOT_AVAILABLE);
    }
  }

  private async current(store_id: number) {
    const row = await this.prisma.store_loyalty_settings.findUnique({ where: { store_id }, select: SETTINGS });
    return {
      channel: row?.notice_channel ?? null,
      template_id: row?.notice_template_id ?? null,
      per_week: row?.notices_per_week ?? MAX_PER_WEEK,
      away_days: row ? row.away_days : 30,
    };
  }

  private async checkTemplate(store_id: number, id: number | null): Promise<void> {
    const template = id === null ? null : await this.prisma.crm_message_templates.findFirst({ where: { id, store_id } });
    const problem = template ? noticeTemplateProblem(template) : 'Elige la plantilla de WhatsApp de los avisos.';
    if (problem) throw new VendixHttpException(ErrorCodes.LOYALTY_NOTICE_TEMPLATE_INVALID, problem);
  }
}
