import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from '../../../../../common/errors';
import { MessagingService } from '../../../../../messaging/messaging.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { resolveCrmViewer } from '../shared/crm-access';
import {
  SaveWhatsappTemplateDto,
  WhatsappTemplatesQueryDto,
} from './dto/whatsapp-templates.dto';
import {
  MetaTemplateRow,
  WhatsappGraphCredentials,
  WhatsappGraphError,
  WhatsappTemplatesGraphClient,
} from './whatsapp-templates-graph.client';
import {
  WA_TEMPLATE_BINDINGS,
  WA_TEMPLATE_EDITABLE_CATEGORIES,
  WA_TEMPLATE_EDITABLE_STATUSES,
  WA_TEMPLATE_LIMITS,
  WaTemplateButton,
  WaTemplateCategory,
  WaTemplateDesign,
  WaTemplateStatus,
  fromWaTemplateComponents,
  normalizeWaTemplateStatus,
  toWaTemplateComponents,
  validateWaTemplate,
  waTemplateCampaignBlocker,
} from './whatsapp-templates';

const TEMPLATE_SELECT = {
  id: true,
  name: true,
  language: true,
  category: true,
  status: true,
  components: true,
  variable_bindings: true,
  rejection_reason: true,
  meta_template_id: true,
  submitted_at: true,
  synced_at: true,
  created_at: true,
  updated_at: true,
} as const;

type TemplateRecord = Prisma.crm_message_templatesGetPayload<{
  select: typeof TEMPLATE_SELECT;
}>;

/** Fields a draft save must get right; the rest is checked on submit. */
const DRAFT_FIELDS = ['name', 'language', 'category'];
const MAX_BINDINGS = 10;
const STORED_CATEGORIES = ['MARKETING', 'UTILITY', 'AUTHENTICATION'];

const str = (value: unknown): string =>
  typeof value === 'string' ? value : '';

/**
 * WhatsApp message templates of the store (QUI-1132): design, submit to Meta,
 * and follow their status. `components` is always stored in Meta format so the
 * campaign service can count the body variables from it.
 */
@Injectable()
export class WhatsappTemplatesService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly messaging: MessagingService,
    private readonly graph: WhatsappTemplatesGraphClient,
  ) {}

  async list(query: WhatsappTemplatesQueryDto) {
    const where: Prisma.crm_message_templatesWhereInput = {};
    if (query.status) where.status = query.status;
    if (query.category) where.category = query.category;
    if (query.search) {
      where.name = { contains: query.search, mode: 'insensitive' };
    }
    const rows = await this.prisma.crm_message_templates.findMany({
      where,
      select: TEMPLATE_SELECT,
      orderBy: [{ updated_at: 'desc' }, { id: 'desc' }],
    });
    return rows.map((row) => this.present(row));
  }

  async get(id: number) {
    return this.present(await this.findOrFail(id));
  }

  async create(dto: SaveWhatsappTemplateDto) {
    const viewer = resolveCrmViewer(ErrorCodes.CRM_WA_TEMPLATE_001);
    const design = this.normalizeDesign(dto.design);
    const bindings = this.validateDraft(design, dto.variable_bindings);
    const channel = await this.findChannel();
    await this.assertUnique(channel.id, design.name, design.language);

    const row = await this.prisma.crm_message_templates.create({
      data: {
        store_id: viewer.store_id,
        social_channel_id: channel.id,
        name: design.name,
        language: design.language,
        category: design.category,
        status: 'DRAFT',
        components: toWaTemplateComponents(design) as Prisma.InputJsonValue,
        variable_bindings: bindings,
      },
      select: TEMPLATE_SELECT,
    });
    return this.present(row);
  }

  async update(id: number, dto: SaveWhatsappTemplateDto) {
    const current = await this.findOrFail(id);
    this.assertEditable(current);
    const design = this.normalizeDesign(dto.design);
    const bindings = this.validateDraft(design, dto.variable_bindings);

    if (
      current.meta_template_id &&
      (design.name !== current.name || design.language !== current.language)
    ) {
      throw new VendixHttpException(
        ErrorCodes.CRM_WA_TEMPLATE_007,
        'El nombre y el idioma no se pueden cambiar una vez enviada la plantilla a Meta.',
      );
    }
    if (design.name !== current.name || design.language !== current.language) {
      const owner = await this.prisma.crm_message_templates.findFirst({
        where: { id },
        select: { social_channel_id: true },
      });
      await this.assertUnique(
        owner?.social_channel_id as number,
        design.name,
        design.language,
        id,
      );
    }

    const row = await this.prisma.crm_message_templates.update({
      where: { id },
      data: {
        name: design.name,
        language: design.language,
        category: design.category,
        components: toWaTemplateComponents(design) as Prisma.InputJsonValue,
        variable_bindings: bindings,
      },
      select: TEMPLATE_SELECT,
    });
    return this.present(row);
  }

  async duplicate(id: number) {
    const viewer = resolveCrmViewer(ErrorCodes.CRM_WA_TEMPLATE_001);
    const source = await this.findOrFail(id);
    const channel = await this.findChannel();
    const taken = await this.prisma.crm_message_templates.findMany({
      where: {
        social_channel_id: channel.id,
        language: source.language,
        name: { startsWith: source.name.slice(0, 100) },
      },
      select: { name: true },
    });
    const names = new Set(taken.map((row) => row.name));
    const base = `${source.name.slice(0, 100)}_copia`;
    let name = base;
    for (let n = 2; names.has(name); n++) name = `${base}_${n}`;

    const row = await this.prisma.crm_message_templates.create({
      data: {
        store_id: viewer.store_id,
        social_channel_id: channel.id,
        name,
        language: source.language,
        category: source.category,
        status: 'DRAFT',
        components: source.components as Prisma.InputJsonValue,
        variable_bindings: source.variable_bindings as Prisma.InputJsonValue,
      },
      select: TEMPLATE_SELECT,
    });
    return this.present(row);
  }

  async submit(id: number) {
    const current = await this.findOrFail(id);
    this.assertEditable(current);
    const design = fromWaTemplateComponents(current, current.components);
    const issues = validateWaTemplate(design);
    if (issues.length) {
      throw new VendixHttpException(
        ErrorCodes.CRM_WA_TEMPLATE_005,
        'Corrige la plantilla antes de enviarla a Meta.',
        { issues },
      );
    }
    const creds = await this.resolveCredentials();
    const components = toWaTemplateComponents(design);

    let result;
    try {
      result = current.meta_template_id
        ? await this.graph.edit(creds, current.meta_template_id, {
            category: design.category,
            components,
          })
        : await this.graph.create(creds, {
            name: design.name,
            language: design.language,
            category: design.category,
            components,
          });
    } catch (error) {
      throw this.graphFailure(error);
    }

    const category = (result.category ?? '').toUpperCase();
    const row = await this.prisma.crm_message_templates.update({
      where: { id },
      data: {
        meta_template_id: result.id ?? current.meta_template_id,
        status: result.status
          ? normalizeWaTemplateStatus(result.status)
          : 'PENDING',
        ...(STORED_CATEGORIES.includes(category) && { category }),
        components: components as Prisma.InputJsonValue,
        rejection_reason: null,
        submitted_at: new Date(),
      },
      select: TEMPLATE_SELECT,
    });
    return this.present(row);
  }

  /** Pulls every template of the WABA; local rows are upserted by name+language. */
  async sync(): Promise<{ created: number; updated: number }> {
    const viewer = resolveCrmViewer(ErrorCodes.CRM_WA_TEMPLATE_001);
    const creds = await this.resolveCredentials();
    let remote: MetaTemplateRow[];
    try {
      remote = await this.graph.list(creds);
    } catch (error) {
      throw this.graphFailure(error);
    }

    const existing = await this.prisma.crm_message_templates.findMany({
      where: { social_channel_id: creds.channel_id },
      select: { id: true, name: true, language: true },
    });
    const byKey = new Map(
      existing.map((row) => [`${row.name}|${row.language}`, row.id]),
    );
    const now = new Date();
    let created = 0;
    let updated = 0;

    for (const item of remote) {
      if (!item?.name || !item.language) continue;
      const status = normalizeWaTemplateStatus(item.status);
      const reason = str(item.rejected_reason);
      const data = {
        meta_template_id: item.id ? String(item.id) : null,
        status,
        category: String(item.category ?? 'MARKETING')
          .toUpperCase()
          .slice(0, 30),
        components: (item.components ?? []) as Prisma.InputJsonValue,
        rejection_reason:
          status === 'REJECTED' && reason && reason !== 'NONE' ? reason : null,
        synced_at: now,
      };
      const localId = byKey.get(`${item.name}|${item.language}`);
      if (localId) {
        await this.prisma.crm_message_templates.update({
          where: { id: localId },
          data,
        });
        updated++;
      } else {
        try {
          await this.prisma.crm_message_templates.create({
            data: {
              ...data,
              store_id: viewer.store_id,
              social_channel_id: creds.channel_id,
              name: item.name,
              language: item.language,
              variable_bindings: [],
            },
          });
          created++;
        } catch (error) {
          // A concurrent sync (polling + manual refresh) created it first.
          if ((error as { code?: string })?.code !== 'P2002') throw error;
          await this.prisma.crm_message_templates.updateMany({
            where: {
              social_channel_id: creds.channel_id,
              name: item.name,
              language: item.language,
            },
            data,
          });
          updated++;
        }
      }
    }
    return { created, updated };
  }

  async remove(id: number) {
    const current = await this.findOrFail(id);
    if (current.status !== 'DRAFT' || current.meta_template_id !== null) {
      throw new VendixHttpException(
        ErrorCodes.CRM_WA_TEMPLATE_004,
        'Solo se pueden eliminar borradores que nunca se enviaron a Meta.',
      );
    }
    await this.prisma.crm_message_templates.delete({ where: { id } });
    return { id };
  }

  // ---------------------------------------------------------------- helpers

  private async findOrFail(id: number): Promise<TemplateRecord> {
    const row = await this.prisma.crm_message_templates.findFirst({
      where: { id },
      select: TEMPLATE_SELECT,
    });
    if (!row) throw new VendixHttpException(ErrorCodes.CRM_WA_TEMPLATE_001);
    return row;
  }

  private assertEditable(row: { status: string; components: unknown }) {
    if (!WA_TEMPLATE_EDITABLE_STATUSES.includes(row.status as WaTemplateStatus)) {
      throw new VendixHttpException(
        ErrorCodes.CRM_WA_TEMPLATE_004,
        'Solo se pueden editar o enviar plantillas en borrador, rechazadas o pausadas.',
      );
    }
    // A template synced from Meta may use pieces this editor cannot represent
    // yet (media header, carousel...); saving it from here would drop them.
    if (hasUnsupportedComponents(row.components)) {
      throw new VendixHttpException(
        ErrorCodes.CRM_WA_TEMPLATE_004,
        'Esta plantilla usa formatos que el editor de Vendix aún no admite (multimedia o carrusel). Edítala en Meta.',
      );
    }
  }

  private async assertUnique(
    channelId: number,
    name: string,
    language: string,
    exceptId?: number,
  ) {
    const clash = await this.prisma.crm_message_templates.findFirst({
      where: {
        social_channel_id: channelId,
        name,
        language,
        ...(exceptId !== undefined && { id: { not: exceptId } }),
      },
      select: { id: true },
    });
    if (clash) throw new VendixHttpException(ErrorCodes.CRM_WA_TEMPLATE_003);
  }

  /** Connected WhatsApp channel of the store (templates hang from it). */
  private async findChannel() {
    const row = await this.prisma.social_channels.findFirst({
      where: {
        channel_type: 'whatsapp',
        provider: 'meta_cloud',
        status: 'connected',
      },
      select: {
        id: true,
        store_id: true,
        channel_type: true,
        provider: true,
        phone_number_id: true,
        waba_id: true,
        access_token_encrypted: true,
      },
    });
    if (!row) throw new VendixHttpException(ErrorCodes.CRM_WA_TEMPLATE_002);
    return row;
  }

  private async resolveCredentials(): Promise<
    WhatsappGraphCredentials & { channel_id: number }
  > {
    const row = await this.findChannel();
    const resolved = await this.messaging.toResolvedChannel(row);
    if (!resolved.waba_id || !resolved.access_token) {
      throw new VendixHttpException(ErrorCodes.CRM_WA_TEMPLATE_002);
    }
    return {
      channel_id: row.id,
      waba_id: resolved.waba_id,
      access_token: resolved.access_token,
      graph_version: resolved.graph_version,
    };
  }

  private graphFailure(error: unknown): VendixHttpException {
    if (error instanceof WhatsappGraphError) {
      return error.network
        ? new VendixHttpException(ErrorCodes.CRM_WA_TEMPLATE_008)
        : new VendixHttpException(
            ErrorCodes.CRM_WA_TEMPLATE_006,
            `Meta rechazó la plantilla: ${error.message}`,
          );
    }
    throw error;
  }

  /** Draft save: only name, language and category must be right. */
  private validateDraft(
    design: WaTemplateDesign,
    bindings: string[] | undefined,
  ): string[] {
    const issues = validateWaTemplate(design).filter((issue) =>
      DRAFT_FIELDS.includes(issue.field),
    );
    const allowed = WA_TEMPLATE_BINDINGS.map((b) => b.token);
    const list = bindings ?? [];
    if (
      list.length > MAX_BINDINGS ||
      list.some((value) => value !== '' && !allowed.includes(value))
    ) {
      issues.push({
        field: 'variable_bindings',
        message: 'Una variable solo puede ser un dato del negocio o texto fijo.',
      });
    }
    if (issues.length) {
      throw new VendixHttpException(
        ErrorCodes.CRM_WA_TEMPLATE_007,
        issues[0].message,
        { issues },
      );
    }
    return list;
  }

  /** Coerces the loosely validated body into a design the helpers can read. */
  private normalizeDesign(raw: unknown): WaTemplateDesign {
    const d = (raw ?? {}) as Record<string, any>;
    const examples = Array.isArray(d.body?.examples) ? d.body.examples : [];
    const buttons: WaTemplateButton[] = (
      Array.isArray(d.buttons) ? d.buttons : []
    )
      .slice(0, WA_TEMPLATE_LIMITS.BUTTONS_MAX + 1)
      .map((b: Record<string, unknown>): WaTemplateButton | null => {
        switch (b?.type) {
          case 'QUICK_REPLY':
            return { type: 'QUICK_REPLY', text: str(b.text) };
          case 'URL':
            return {
              type: 'URL',
              text: str(b.text),
              url: str(b.url),
              example: str(b.example),
            };
          case 'PHONE_NUMBER':
            return {
              type: 'PHONE_NUMBER',
              text: str(b.text),
              phone_number: str(b.phone_number),
            };
          case 'COPY_CODE':
            return { type: 'COPY_CODE', example: str(b.example) };
          default:
            return null;
        }
      })
      .filter((b: WaTemplateButton | null): b is WaTemplateButton => b !== null);
    return {
      name: str(d.name),
      language: str(d.language),
      category: str(d.category) as WaTemplateCategory,
      header: d.header
        ? { text: str(d.header.text), example: str(d.header.example) }
        : null,
      body: { text: str(d.body?.text), examples: examples.map(str) },
      footer: d.footer ? { text: str(d.footer.text) } : null,
      buttons,
    };
  }

  private present(row: TemplateRecord) {
    const { components, variable_bindings, ...rest } = row;
    return {
      ...rest,
      design: fromWaTemplateComponents(row, components),
      /** Why campaigns cannot send it yet (`null` = usable once approved). */
      campaign_blocker: waTemplateCampaignBlocker(components),
      /** False when Meta pieces the editor cannot hold would be lost (edit it in Meta). */
      editable_in_vendix:
        !hasUnsupportedComponents(components) &&
        WA_TEMPLATE_EDITABLE_CATEGORIES.includes(row.category as WaTemplateCategory),
      variable_bindings: Array.isArray(variable_bindings)
        ? variable_bindings
        : [],
    };
  }
}

const SUPPORTED_COMPONENTS = ['HEADER', 'BODY', 'FOOTER', 'BUTTONS'];
const SUPPORTED_BUTTONS = ['QUICK_REPLY', 'URL', 'PHONE_NUMBER', 'COPY_CODE'];

/** True when the stored Meta components include something the design cannot hold. */
export function hasUnsupportedComponents(components: unknown): boolean {
  if (!Array.isArray(components)) return false;
  return components.some((raw) => {
    const item = (raw ?? {}) as Record<string, unknown>;
    const type = str(item.type).toUpperCase();
    if (!SUPPORTED_COMPONENTS.includes(type)) return true;
    if (type === 'HEADER' && str(item.format || 'TEXT').toUpperCase() !== 'TEXT') {
      return true;
    }
    if (type === 'BUTTONS' && Array.isArray(item.buttons)) {
      return item.buttons.some(
        (button) =>
          !SUPPORTED_BUTTONS.includes(
            str((button as Record<string, unknown>)?.type).toUpperCase(),
          ),
      );
    }
    return false;
  });
}
