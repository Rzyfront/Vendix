import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ErrorCodes, VendixHttpException } from '../../common/errors';
import { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import {
  WhatsappGraphCredentials,
  WhatsappGraphError,
  WhatsappTemplatesGraphClient,
} from '../../domains/store/customers/crm/templates/whatsapp-templates-graph.client';
import { closePdf } from '../../domains/store/cash-registers/close-notice/close-notice.content';
import { publicApiBaseUrl } from '../../domains/store/template-flows/email-asset-url.service';
import { VendixWhatsappConfigService } from '../config/vendix-whatsapp-config.service';
import {
  VENDIX_WHATSAPP_TEMPLATES,
  VENDIX_WHATSAPP_TEMPLATE_LANGUAGE,
  VendixWhatsappTemplateKey,
  toMetaComponents,
} from './vendix-whatsapp-templates';

export const VENDIX_WHATSAPP_LINK_PATH = '/public/vendix-whatsapp/r/';

/** Estado en Meta de las plantillas del canal: solo se envían las aprobadas como «utility». */
@Injectable()
export class VendixWhatsappTemplatesService {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly config: VendixWhatsappConfigService,
    private readonly graph: WhatsappTemplatesGraphClient,
    private readonly env: ConfigService,
  ) {}

  async isSendable(key: VendixWhatsappTemplateKey): Promise<boolean> {
    const row = await this.prisma.platform_whatsapp_templates.findUnique({
      where: {
        name_language: {
          name: VENDIX_WHATSAPP_TEMPLATES[key].name,
          language: VENDIX_WHATSAPP_TEMPLATE_LANGUAGE,
        },
      },
      select: { status: true, category: true },
    });
    return row?.status === 'APPROVED' && row.category === 'UTILITY';
  }

  async list() {
    const rows = await this.prisma.platform_whatsapp_templates.findMany({
      where: { language: VENDIX_WHATSAPP_TEMPLATE_LANGUAGE },
    });
    const byName = new Map(rows.map((row) => [row.name, row]));
    return templateKeys().map((key) => {
      const template = VENDIX_WHATSAPP_TEMPLATES[key];
      const row = byName.get(template.name);
      return {
        key,
        name: template.name,
        body: template.body,
        status: row?.status ?? 'NOT_SUBMITTED',
        category: row?.category ?? null,
        rejection_reason: row?.rejection_reason ?? null,
        sendable: row?.status === 'APPROVED' && row.category === 'UTILITY',
      };
    });
  }

  /** Envía a revisión de Meta las que aún no existen allá. */
  async submitMissing() {
    const creds = await this.credentials();
    await this.sync();
    const known = new Set(
      (await this.list()).filter((t) => t.status !== 'NOT_SUBMITTED').map((t) => t.key),
    );
    for (const key of templateKeys()) {
      if (known.has(key)) continue;
      const template = VENDIX_WHATSAPP_TEMPLATES[key];
      const handle = template.document ? await this.sampleDocument(creds) : undefined;
      const result = await this.meta(() =>
        this.graph.create(creds, {
          name: template.name,
          language: VENDIX_WHATSAPP_TEMPLATE_LANGUAGE,
          category: 'UTILITY',
          components: toMetaComponents(template, this.linkBase(), handle),
        }),
      );
      await this.store({
        name: template.name,
        status: result.status ?? 'PENDING',
        category: result.category ?? 'UTILITY',
        meta_template_id: result.id,
      });
    }
    return this.list();
  }

  async sync() {
    const creds = await this.credentials();
    const names = new Set(templateKeys().map((key) => VENDIX_WHATSAPP_TEMPLATES[key].name));
    const rows = await this.meta(() => this.graph.list(creds));
    for (const row of rows) {
      if (!names.has(row.name) || row.language !== VENDIX_WHATSAPP_TEMPLATE_LANGUAGE) continue;
      await this.store({
        name: row.name,
        status: row.status,
        category: row.category,
        rejection_reason: row.rejected_reason,
        meta_template_id: row.id,
      });
    }
    return this.list();
  }

  /** Cambio que Meta avisa por la entrada del canal. */
  async applyMetaUpdate(update: {
    name: string;
    language: string;
    status?: string | null;
    category?: string | null;
    reason?: string | null;
  }): Promise<void> {
    await this.prisma.platform_whatsapp_templates.updateMany({
      where: { name: update.name, language: update.language },
      data: {
        ...(update.status ? { status: update.status.toUpperCase().slice(0, 30) } : {}),
        ...(update.category ? { category: update.category.toUpperCase().slice(0, 20) } : {}),
        ...(update.reason !== undefined ? { rejection_reason: reasonOf(update.reason) } : {}),
      },
    });
  }

  private async store(row: {
    name: string;
    status: string;
    category: string;
    rejection_reason?: string | null;
    meta_template_id?: string | null;
  }): Promise<void> {
    const data = {
      status: row.status.toUpperCase().slice(0, 30),
      category: row.category.toUpperCase().slice(0, 20),
      rejection_reason: reasonOf(row.rejection_reason),
      meta_template_id: row.meta_template_id ?? null,
    };
    await this.prisma.platform_whatsapp_templates.upsert({
      where: { name_language: { name: row.name, language: VENDIX_WHATSAPP_TEMPLATE_LANGUAGE } },
      create: { name: row.name, language: VENDIX_WHATSAPP_TEMPLATE_LANGUAGE, ...data },
      update: data,
    });
  }

  /** PDF de ejemplo que Meta pide para revisar una plantilla con archivo. */
  private async sampleDocument(creds: WhatsappGraphCredentials): Promise<string> {
    const { app_id } = await this.config.runtime();
    if (!app_id) throw new VendixHttpException(ErrorCodes.VENDIX_WHATSAPP_NOT_CONFIGURED);
    const buffer = await closePdf('Cierre de caja', [
      { kind: 'value', label: 'Caja', value: 'Caja principal' },
      { kind: 'value', label: 'Ventas', value: '$1.280.000' },
      { kind: 'value', label: 'Contado', value: '$895.000' },
      { kind: 'value', label: 'Diferencia', value: 'Faltante $5.000' },
    ]);
    return this.meta(() =>
      this.graph.uploadMedia(creds, app_id, {
        buffer,
        mimetype: 'application/pdf',
        filename: 'cierre-caja.pdf',
      }),
    );
  }

  private linkBase(): string {
    const base = publicApiBaseUrl(this.env);
    if (!base.startsWith('https://')) {
      throw new VendixHttpException(ErrorCodes.VENDIX_WHATSAPP_NOT_CONFIGURED);
    }
    return `${base}${VENDIX_WHATSAPP_LINK_PATH}`;
  }

  private async credentials() {
    const runtime = await this.config.runtime();
    if (!runtime.waba_id || !runtime.access_token) {
      throw new VendixHttpException(ErrorCodes.VENDIX_WHATSAPP_NOT_CONFIGURED);
    }
    return {
      waba_id: runtime.waba_id,
      access_token: runtime.access_token,
      graph_version: runtime.graph_version,
    };
  }

  private async meta<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      if (error instanceof WhatsappGraphError) {
        throw new VendixHttpException(ErrorCodes.VENDIX_WHATSAPP_META_ERROR, error.message);
      }
      throw error;
    }
  }
}

function templateKeys(): VendixWhatsappTemplateKey[] {
  return Object.keys(VENDIX_WHATSAPP_TEMPLATES) as VendixWhatsappTemplateKey[];
}

/** Meta manda `NONE` cuando no hay motivo. */
function reasonOf(value: string | null | undefined): string | null {
  return !value || value === 'NONE' ? null : value.slice(0, 500);
}
