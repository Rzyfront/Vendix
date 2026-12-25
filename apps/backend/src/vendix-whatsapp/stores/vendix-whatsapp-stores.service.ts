import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from '../../common/errors';
import { AuditAction, AuditResource, AuditService } from '../../common/audit/audit.service';
import { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import { VendixWhatsappConfigService } from '../config/vendix-whatsapp-config.service';
import { UpdateVendixWhatsappStoreDto } from '../dto/vendix-whatsapp-admin.dto';
import { VendixWhatsappUsageService } from '../usage/vendix-whatsapp-usage.service';

/** Interruptor por tienda: apagado hasta que la tienda lo enciende. */
@Injectable()
export class VendixWhatsappStoresService {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly config: VendixWhatsappConfigService,
    private readonly usage: VendixWhatsappUsageService,
    private readonly audit: AuditService,
  ) {}

  async state(store_id: number) {
    const [runtime, settings, store] = await Promise.all([
      this.config.runtime(),
      this.prisma.platform_whatsapp_store_settings.findUnique({ where: { store_id } }),
      this.prisma.stores.findUnique({ where: { id: store_id }, select: { is_active: true } }),
    ]);
    const blocked = settings?.blocked ?? false;
    const enabled = settings?.enabled ?? false;
    const available = runtime.enabled && runtime.configured && !blocked && store?.is_active === true;
    return {
      /** Vendix ofrece el canal a esta tienda. */
      available,
      enabled,
      blocked,
      /** Consultas por el chat: Vendix las ofrece y la tienda las encendió. */
      assistant_available: available && runtime.assistant_enabled,
      assistant_enabled: settings?.assistant_enabled ?? false,
      /** Aprobar cambios por el chat: va sobre las consultas. */
      approvals_available: available && runtime.assistant_enabled && runtime.approvals_enabled,
      approvals_enabled: settings?.approvals_enabled ?? false,
    };
  }

  /** Avisos encendidos. No dice nada de las consultas: cada interruptor va solo. */
  async isOn(store_id: number): Promise<boolean> {
    const state = await this.state(store_id);
    return state.available && state.enabled;
  }

  async setEnabled(store_id: number, enabled: boolean, user_id: number) {
    if (enabled && !(await this.state(store_id)).available) {
      throw new VendixHttpException(ErrorCodes.VENDIX_WHATSAPP_UNAVAILABLE);
    }
    await this.save(store_id, { enabled }, user_id);
    return this.view(store_id);
  }

  /** «Vex por WhatsApp»: basta con que Vendix lo ofrezca; no enciende los avisos. */
  async setAssistant(store_id: number, assistant_enabled: boolean, user_id: number) {
    if (assistant_enabled && !(await this.state(store_id)).assistant_available) {
      throw new VendixHttpException(ErrorCodes.VENDIX_WHATSAPP_UNAVAILABLE);
    }
    await this.save(store_id, { assistant_enabled }, user_id);
    return this.view(store_id);
  }

  /** Aprobar cambios por el chat: necesita las consultas encendidas. */
  async setApprovals(store_id: number, approvals_enabled: boolean, user_id: number) {
    if (approvals_enabled) {
      const state = await this.state(store_id);
      if (!state.approvals_available || !state.assistant_enabled) {
        throw new VendixHttpException(ErrorCodes.VENDIX_WHATSAPP_UNAVAILABLE);
      }
    }
    await this.save(store_id, { approvals_enabled }, user_id);
    return this.view(store_id);
  }

  async view(store_id: number) {
    const [state, usage] = await Promise.all([this.state(store_id), this.usage.view(store_id)]);
    return { ...state, usage };
  }

  // ── Súper administrador ───────────────────────────────────────────────────

  async updateByVendix(store_id: number, dto: UpdateVendixWhatsappStoreDto, user_id: number | null) {
    const store = await this.prisma.stores.findUnique({
      where: { id: store_id },
      select: { id: true },
    });
    if (!store) throw new VendixHttpException(ErrorCodes.STORE_FIND_001);
    const data = {
      ...(dto.blocked !== undefined ? { blocked: dto.blocked } : {}),
      ...(dto.monthly_limit !== undefined ? { monthly_limit: dto.monthly_limit } : {}),
    };
    await this.save(store_id, data, user_id);
    return this.view(store_id);
  }

  /**
   * Tiendas que encendieron el canal o ya lo usaron este mes, con su costo.
   * `search` busca entre todas, para fijar un tope o apagarla antes de que lo use.
   */
  async listForVendix(page: number, limit: number, search = '') {
    const period_start = new Date(this.usage.period());
    const name = search.trim();
    const where: Prisma.storesWhereInput = name
      ? { name: { contains: name, mode: 'insensitive' } }
      : {
          OR: [
            { platform_whatsapp_store_settings: { isNot: null } },
            { platform_whatsapp_usage: { some: { period_start } } },
          ],
        };
    const [total, stores, runtime] = await Promise.all([
      this.prisma.stores.count({ where }),
      this.prisma.stores.findMany({
        where,
        orderBy: { id: 'asc' },
        skip: (page - 1) * limit,
        take: limit,
        select: {
          id: true,
          name: true,
          organizations: { select: { name: true } },
          platform_whatsapp_store_settings: true,
          platform_whatsapp_usage: { where: { period_start } },
        },
      }),
      this.config.runtime(),
    ]);
    return {
      total,
      data: stores.map((store) => {
        const settings = store.platform_whatsapp_store_settings;
        const usage = store.platform_whatsapp_usage[0];
        return {
          store_id: store.id,
          name: store.name,
          /** Dos organizaciones pueden tener tiendas con el mismo nombre. */
          organization_name: store.organizations.name,
          enabled: settings?.enabled ?? false,
          blocked: settings?.blocked ?? false,
          assistant_enabled: settings?.assistant_enabled ?? false,
          approvals_enabled: settings?.approvals_enabled ?? false,
          monthly_limit: settings?.monthly_limit ?? null,
          effective_limit: settings?.monthly_limit ?? runtime.default_monthly_limit,
          messages: usage?.messages ?? 0,
          cost_usd: Number(usage?.cost ?? 0),
        };
      }),
    };
  }

  private async save(
    store_id: number,
    data: {
      enabled?: boolean;
      assistant_enabled?: boolean;
      approvals_enabled?: boolean;
      blocked?: boolean;
      monthly_limit?: number | null;
    },
    user_id: number | null,
  ): Promise<void> {
    await this.prisma.platform_whatsapp_store_settings.upsert({
      where: { store_id },
      create: { store_id, ...data, updated_by: user_id },
      update: { ...data, updated_by: user_id },
    });
    await this.audit
      .log({
        userId: user_id ?? undefined,
        storeId: store_id,
        action: AuditAction.UPDATE,
        resource: AuditResource.SETTINGS,
        newValues: data,
        metadata: { key: 'vendix_whatsapp:store' },
      })
      .catch(() => undefined);
  }
}
