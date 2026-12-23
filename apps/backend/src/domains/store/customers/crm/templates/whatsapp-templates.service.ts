import { randomUUID } from 'crypto';
import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { lockTemplateRow } from '../../../templates/core/template-row-lock';
import { S3Service } from '@common/services/s3.service';
import { S3PathHelper } from '@common/helpers/s3-path.helper';
import { ErrorCodes, VendixHttpException } from '../../../../../common/errors';
import { MessagingService } from '../../../../../messaging/messaging.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { sanitizeUploadFileName } from '../../../data-collection/utils/file-name.util';
import { resolveCrmViewer } from '../shared/crm-access';
import { TemplateVersionsService } from '../../../templates/core/template-versions.service';
import { TemplatesUsageService } from '../../../templates/core/templates-usage.service';
import type { TemplateSaveOptions } from '../../../templates/core/templates.types';
import {
  NOTIFICATION_FLOW_WHATSAPP_DEGRADED,
  NOTIFICATION_FLOW_WHATSAPP_RESTORED,
  type NotificationFlowWhatsappDegradedEvent,
  type NotificationFlowWhatsappRestoredEvent,
} from '../../../notifications/flows/notification-flow-attention.events';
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
  WA_TEMPLATE_EDITABLE_CATEGORIES,
  WA_TEMPLATE_EDITABLE_STATUSES,
  WA_TEMPLATE_LIMITS,
  WA_TEMPLATE_MEDIA_RULES,
  WA_TEMPLATE_SPECIAL_LIMITS,
  WaTemplateBindings,
  WaTemplateButton,
  WaTemplateCardButton,
  WaTemplateCategory,
  WaTemplateDesign,
  WaTemplateHeader,
  WaTemplateHeaderFormat,
  WaTemplateIssue,
  WaTemplateStatus,
  fromWaTemplateComponents,
  normalizeWaTemplateBindings,
  normalizeWaTemplateStatus,
  toWaTemplateComponents,
  validateWaTemplate,
  waTemplateFormat,
  waTemplateHeaderFormat,
  waTemplateSendBlocker,
  waTemplateToken,
  waTemplateUnsupportedFormat,
} from './whatsapp-templates';
import { findInvalidWhatsappBindings, markLegacyIssues } from '../../../templates/variables/template-variables.validator';

const TEMPLATE_SELECT = {
  id: true,
  name: true,
  language: true,
  category: true,
  status: true,
  components: true,
  variable_bindings: true,
  header_media: true,
  rejection_reason: true,
  meta_template_id: true,
  is_active: true,
  submitted_at: true,
  synced_at: true,
  edited_at: true,
  created_at: true,
  updated_at: true,
} as const;

type TemplateRecord = Prisma.crm_message_templatesGetPayload<{
  select: typeof TEMPLATE_SELECT;
}>;

/** Content of a WhatsApp template, as its versions store it (QUI-1199 D9). */
export interface WhatsappTemplateSnapshot {
  design: WaTemplateDesign;
  variable_bindings: WaTemplateBindings;
}

/** Fields a draft save must get right; the rest is checked on submit. */
const DRAFT_FIELDS = ['name', 'language', 'category', 'format', 'body.variables'];
const STORED_CATEGORIES = ['MARKETING', 'UTILITY', 'AUTHENTICATION'];
/** Preview link of a media header (the sender signs its own, longer one). */
const MEDIA_PREVIEW_TTL_SECONDS = 60 * 60;
/** Meta returns at most 10 pages of 100: a full answer may be truncated. */
const SYNC_COMPLETE_BELOW = 1000;
const MEDIA_FORMATS = ['IMAGE', 'VIDEO', 'DOCUMENT'] as const;
type MediaFormat = (typeof MEDIA_FORMATS)[number];

/** File Vendix keeps for a media header (`crm_message_templates.header_media`). */
interface StoredHeaderMedia {
  format: MediaFormat;
  s3_key: string;
  filename: string | null;
}

/**
 * Files Vendix keeps for the cards of a carousel, in card order (same
 * column). `s3_key` is empty for a card whose file is not uploaded yet.
 */
type StoredCardsMedia = {
  format: 'IMAGE' | 'VIDEO';
  cards: { s3_key: string; filename: string | null }[];
};

export interface WaTemplateMetrics {
  sent: number;
  delivered: number;
  read: number;
  failed: number;
}

const EMPTY_METRICS: WaTemplateMetrics = { sent: 0, delivered: 0, read: 0, failed: 0 };

export interface UploadedMediaFile {
  buffer: Buffer;
  mimetype: string;
  size: number;
  originalname: string;
}

const str = (value: unknown): string =>
  typeof value === 'string' ? value : '';

/**
 * WhatsApp message templates of the store (QUI-1132): design, submit to Meta,
 * and follow their status. `components` is always stored in Meta format so the
 * campaign service can count the body variables from it.
 */
@Injectable()
export class WhatsappTemplatesService {
  private readonly logger = new Logger(WhatsappTemplatesService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly messaging: MessagingService,
    private readonly graph: WhatsappTemplatesGraphClient,
    private readonly s3: S3Service,
    private readonly s3Path: S3PathHelper,
    private readonly versions: TemplateVersionsService,
    private readonly usage: TemplatesUsageService,
    // QUI-1196: flows whose WhatsApp template stops being approved go to «Requiere atención».
    private readonly eventEmitter: EventEmitter2,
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
    const metrics = await this.metricsFor(rows);
    return Promise.all(
      rows.map((row) => this.present(row, metrics.get(metricsKey(row)))),
    );
  }

  /**
   * QUI-1337 · What the inbox can offer: approved and active templates of the
   * connected channel, with the stored pieces their variables are read from.
   */
  async listSendable() {
    const channel = await this.prisma.social_channels.findFirst({
      where: { channel_type: 'whatsapp', provider: 'meta_cloud', status: 'connected' },
      select: { id: true },
    });
    if (!channel) return { connected: false, rows: [] };
    const rows = await this.prisma.crm_message_templates.findMany({
      where: { social_channel_id: channel.id, status: 'APPROVED', is_active: true },
      select: TEMPLATE_SELECT,
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
    });
    return {
      connected: true,
      rows: await Promise.all(
        rows.map(async (row) => ({
          template: await this.present(row),
          components: row.components,
          variable_bindings: row.variable_bindings,
          header_media: row.header_media,
        })),
      ),
    };
  }

  async get(id: number) {
    const row = await this.findOrFail(id);
    const metrics = await this.metricsFor([row]);
    return this.present(row, metrics.get(metricsKey(row)));
  }

  /**
   * Invalid data (outside the variable catalog) already bound in the STORED
   * template. «Diseñar con Vex» tolerates them as Guardar does; they are read
   * here, never from the draft the editor sends. Throws CRM_WA_TEMPLATE_001.
   */
  async storedInvalidBindings(id: number): Promise<string[]> {
    const row = await this.findOrFail(id);
    const bindings = normalizeWaTemplateBindings(row.variable_bindings ?? {});
    const tokens = [
      bindings.header,
      ...bindings.body,
      ...bindings.buttons,
      ...(bindings.cards ?? []).flatMap((card) => [...card.body, ...card.buttons]),
    ];
    return [...new Set(tokens.filter((token) => token && !waTemplateToken(token)))];
  }

  async create(dto: SaveWhatsappTemplateDto) {
    const viewer = resolveCrmViewer(ErrorCodes.CRM_WA_TEMPLATE_001);
    const design = this.normalizeDesign(dto.design);
    const bindings = this.validateDraft(design, dto.variable_bindings);
    const headerMedia = await this.headerMediaOf(design);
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
        variable_bindings: bindings as unknown as Prisma.InputJsonValue,
        header_media: headerMedia ?? Prisma.DbNull,
      },
      select: TEMPLATE_SELECT,
    });
    // QUI-1199 (D106): version 1 is the starting point, stored as `original`,
    // so «Volver a la primera versión» returns to what the template was created
    // with. A failure here is not fatal: the first edit captures the original
    // again from the stored row (`update`).
    try {
      await this.versions.captureOriginal('whatsapp', String(row.id), this.snapshotOf(row), 'Creada');
    } catch (error) {
      this.logger.warn(
        `WhatsApp template ${row.id}: starting version not stored (${(error as Error)?.message})`,
      );
    }
    return this.present(row);
  }

  async update(id: number, dto: SaveWhatsappTemplateDto, options: TemplateSaveOptions = {}) {
    const current = await this.findOrFail(id);
    this.assertEditable(current);
    const design = this.normalizeDesign(dto.design);
    const bindings = this.validateDraft(design, dto.variable_bindings, {
      skipVariableValidation: options.skipVariableValidation,
      baselineBindings: normalizeWaTemplateBindings(current.variable_bindings ?? {}),
    });
    const headerMedia = await this.headerMediaOf(design);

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

    // The original is stored BEFORE the first overwrite.
    await this.versions.captureOriginal('whatsapp', String(current.id), this.snapshotOf(current));
    const row = await this.prisma.crm_message_templates.update({
      where: { id },
      data: {
        name: design.name,
        language: design.language,
        category: design.category,
        components: toWaTemplateComponents(design) as Prisma.InputJsonValue,
        variable_bindings: bindings as unknown as Prisma.InputJsonValue,
        header_media: headerMedia ?? Prisma.DbNull,
        // D98: only the editor writes it; sync compares it with `synced_at`.
        edited_at: new Date(),
      },
      select: TEMPLATE_SELECT,
    });
    await this.versions.record({
      channel: 'whatsapp',
      ref: String(row.id),
      before: this.snapshotOf(current),
      after: this.snapshotOf(row),
      source: options.source,
      label: options.label,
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
        // The copy points at the same file: the original keeps it too.
        header_media: (source.header_media ?? Prisma.DbNull) as Prisma.InputJsonValue,
      },
      select: TEMPLATE_SELECT,
    });
    await this.versions.record({
      channel: 'whatsapp',
      ref: String(row.id),
      after: this.snapshotOf(row),
      // Like the e-mail duplicate: the copy's first version is its
      // `original`, the one «Volver a la primera versión» goes back to.
      source: 'original',
      label: 'Duplicada',
    });
    return this.present(row);
  }

  /**
   * QUI-1199 (D8): an inactive template is not resolved by assignments nor
   * campaigns. Any status can be switched (it is a Vendix flag, Meta does not
   * see it); it never changes the content, so it is not a version.
   */
  async setActive(id: number, isActive: boolean) {
    await this.findOrFail(id);
    const row = await this.prisma.crm_message_templates.update({
      where: { id },
      data: { is_active: isActive },
      select: TEMPLATE_SELECT,
    });
    return this.present(row);
  }

  /** Content as its versions store it; `restore` sends it back to `update`. */
  async snapshot(id: number): Promise<WhatsappTemplateSnapshot> {
    return this.snapshotOf(await this.findOrFail(id));
  }

  async submit(id: number) {
    const current = await this.findOrFail(id);
    this.assertEditable(current);
    const design = this.withStoredMedia(
      fromWaTemplateComponents(current, current.components),
      current.header_media,
    );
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

    // Marks the submit as in flight, so Meta's status webhook can find the
    // row by name before Meta's answer arrives (see the inbound service).
    await this.prisma.crm_message_templates.update({
      where: { id },
      data: { submitted_at: new Date() },
    });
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
      await this.prisma.crm_message_templates.update({
        where: { id },
        data: { submitted_at: current.submitted_at },
      });
      throw this.graphFailure(error);
    }

    const category = (result.category ?? '').toUpperCase();
    await this.prisma.crm_message_templates.update({
      where: { id },
      data: {
        meta_template_id: result.id ?? current.meta_template_id,
        ...(STORED_CATEGORIES.includes(category) && { category }),
        components: components as Prisma.InputJsonValue,
        rejection_reason: null,
      },
    });
    // Meta's status webhook may have landed while Meta answered (already
    // APPROVED): the status only moves if nobody else moved it.
    await this.prisma.crm_message_templates.updateMany({
      where: { id, status: current.status },
      data: {
        status: result.status ? normalizeWaTemplateStatus(result.status) : 'PENDING',
      },
    });
    return this.get(id);
  }

  /** Pulls every template of the WABA; local rows are upserted by name+language. */
  async sync(): Promise<{
    created: number;
    updated: number;
    conflicts: number;
    disabled: number;
  }> {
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
      select: {
        id: true,
        name: true,
        language: true,
        status: true,
        meta_template_id: true,
        edited_at: true,
        synced_at: true,
        submitted_at: true,
      },
    });
    // Typed on purpose: inferring the Map from `existing.map` gives `{}` values.
    const byKey = new Map<string, (typeof existing)[number]>();
    for (const row of existing) byKey.set(`${row.name}|${row.language}`, row);
    const now = new Date();
    let created = 0;
    let updated = 0;
    let conflicts = 0;
    /** Approved before this sync and not anymore (QUI-1196, S1.9). */
    const noLongerApproved: number[] = [];
    /** Not approved before this sync and approved now: their flows come back (D70). */
    const approvedAgain: number[] = [];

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
        // `edited_at` (written only by the editor, D98) is what a later local
        // edit moves past `synced_at` (see `hasUnsentEdit`); Prisma bumps
        // `updated_at` on every write, so it says nothing about edits.
        synced_at: now,
      };
      const local = byKey.get(`${item.name}|${item.language}`);
      if (local && local.status === 'DRAFT' && local.meta_template_id === null) {
        // A local draft that was never sent shares its name with a template
        // made in Meta: keep the draft (its content would be lost), report it.
        conflicts++;
      } else if (local && hasUnsentEdit(local, status)) {
        // QUI-1199 · E-W3: a rejected/paused template edited here and not
        // resubmitted keeps its content; only Meta's status moves. Without
        // `synced_at` the edit stays newer, so the next sync keeps it too.
        await this.prisma.crm_message_templates.update({
          where: { id: local.id },
          data: {
            meta_template_id: data.meta_template_id,
            status: data.status,
            rejection_reason: data.rejection_reason,
          },
        });
        updated++;
      } else if (local) {
        await this.prisma.crm_message_templates.update({
          where: { id: local.id },
          data,
        });
        updated++;
        if (local.status === 'APPROVED' && status !== 'APPROVED') noLongerApproved.push(local.id);
        if (local.status !== 'APPROVED' && status === 'APPROVED') approvedAgain.push(local.id);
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

    // Deleted in Meta while no status webhook arrived: it can no longer be
    // sent, so it leaves the pickers. Only with a complete answer from Meta.
    let disabled = 0;
    if (remote.length < SYNC_COMPLETE_BELOW) {
      const remoteIds = new Set(
        remote.map((item) => (item?.id ? String(item.id) : '')).filter(Boolean),
      );
      const goneRows = existing.filter(
        (row) =>
          row.meta_template_id &&
          !remoteIds.has(row.meta_template_id) &&
          row.status !== 'DISABLED',
      );
      const gone = goneRows.map((row) => row.id);
      if (gone.length) {
        const result = await this.prisma.crm_message_templates.updateMany({
          where: { id: { in: gone } },
          data: { status: 'DISABLED', synced_at: now },
        });
        disabled = result.count;
        noLongerApproved.push(
          ...goneRows.filter((row) => row.status === 'APPROVED').map((row) => row.id),
        );
      }
    }
    if (noLongerApproved.length) {
      this.eventEmitter.emit(NOTIFICATION_FLOW_WHATSAPP_DEGRADED, {
        store_id: viewer.store_id,
        reason: 'template_not_approved',
        template_ids: noLongerApproved,
        was_approved: true,
      } satisfies NotificationFlowWhatsappDegradedEvent);
    }
    if (approvedAgain.length) {
      this.eventEmitter.emit(NOTIFICATION_FLOW_WHATSAPP_RESTORED, {
        store_id: viewer.store_id,
        reason: 'template_not_approved',
        template_ids: approvedAgain,
      } satisfies NotificationFlowWhatsappRestoredEvent);
    }
    return { created, updated, conflicts, disabled };
  }

  /**
   * Media header file: kept in the store's S3 folder (sent with every message)
   * and uploaded to Meta, whose handle is the example Meta reviews.
   */
  async uploadMedia(file: UploadedMediaFile | undefined, rawFormat: unknown) {
    const format = String(rawFormat ?? '').toUpperCase() as MediaFormat;
    if (!MEDIA_FORMATS.includes(format)) {
      throw new VendixHttpException(
        ErrorCodes.CRM_WA_TEMPLATE_007,
        'Elige si el encabezado es una imagen, un video o un documento.',
      );
    }
    const rule = WA_TEMPLATE_MEDIA_RULES[format];
    if (!file?.buffer?.length) {
      throw new VendixHttpException(ErrorCodes.CRM_WA_TEMPLATE_007, 'Adjunta un archivo.');
    }
    if (!rule.mimes.includes(file.mimetype) || file.size > rule.max_bytes) {
      throw new VendixHttpException(
        ErrorCodes.CRM_WA_TEMPLATE_007,
        `El archivo no sirve para este encabezado: ${rule.hint}.`,
      );
    }
    const creds = await this.resolveCredentials();
    const appId = await this.messaging.resolveMetaAppId();
    if (!appId) {
      throw new VendixHttpException(
        ErrorCodes.CRM_WA_TEMPLATE_002,
        'Falta configurar la app de Meta de la plataforma para subir archivos.',
      );
    }

    const filename = sanitizeUploadFileName(file.originalname || 'archivo');
    const key = `${await this.mediaFolder()}/${randomUUID()}-${filename}`;
    await this.s3.uploadFile(file.buffer, key, file.mimetype);
    let handle: string;
    try {
      handle = await this.graph.uploadMedia(creds, appId, {
        buffer: file.buffer,
        mimetype: file.mimetype,
        filename,
      });
    } catch (error) {
      throw this.graphFailure(error);
    }
    return {
      format,
      media_handle: handle,
      media_key: key,
      media_url: await this.signedMediaUrl(key),
      filename,
    };
  }

  async remove(id: number) {
    const current = await this.findOrFail(id);
    if (current.status !== 'DRAFT' || current.meta_template_id !== null) {
      throw new VendixHttpException(
        ErrorCodes.CRM_WA_TEMPLATE_004,
        'Solo se pueden eliminar borradores que nunca se enviaron a Meta.',
      );
    }
    // QUI-1199 (D7): never leave a flow or a campaign pointing at nothing.
    // r9 H11: counted with the row locked (an assignment locks it too).
    await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      if (!(await lockTemplateRow(tx, 'crm_message_templates', current.id, 'update'))) return;
      const uses = await this.usage.whatsappUses([current]);
      this.usage.assertNotInUse(uses.get(current.id));
      await tx.crm_message_templates.delete({ where: { id: current.id } });
    });
    await this.versions.forget('whatsapp', String(id));
    return { id };
  }

  // ---------------------------------------------------------------- helpers

  /** Design (with its stored files, never signed URLs) and bindings. */
  private snapshotOf(row: TemplateRecord): WhatsappTemplateSnapshot {
    return {
      design: this.withStoredMedia(fromWaTemplateComponents(row, row.components), row.header_media),
      variable_bindings: normalizeWaTemplateBindings(row.variable_bindings),
    };
  }

  /** 404 unless the template is of this store; reads only its id. */
  async assertExists(id: number): Promise<void> {
    const row = await this.prisma.crm_message_templates.findFirst({ where: { id }, select: { id: true } });
    if (!row) throw new VendixHttpException(ErrorCodes.CRM_WA_TEMPLATE_001);
  }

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
    // (carousel, limited-time offer...); saving it from here would drop them.
    const unsupported = waTemplateUnsupportedFormat(row.components);
    if (unsupported) {
      throw new VendixHttpException(
        ErrorCodes.CRM_WA_TEMPLATE_004,
        `${unsupported} Edítala en Meta.`,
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

  /**
   * Draft save: only name, language and category must be right, plus the
   * bindings: each one is a token of the closed catalog or fixed text.
   */
  private validateDraft(
    design: WaTemplateDesign,
    rawBindings: unknown,
    options: Pick<TemplateSaveOptions, 'skipVariableValidation'> & {
      /** The saved bindings; variables already invalid there never block a save. */
      baselineBindings?: WaTemplateBindings;
    } = {},
  ): WaTemplateBindings {
    const issues: WaTemplateIssue[] = validateWaTemplate(design).filter(
      (issue) =>
        DRAFT_FIELDS.includes(issue.field) || issue.field.startsWith('authentication'),
    );
    const bindings = normalizeWaTemplateBindings(rawBindings ?? {});
    const shapeOk =
      rawBindings === undefined ||
      rawBindings === null ||
      Array.isArray(rawBindings) ||
      typeof rawBindings === 'object';
    const S = WA_TEMPLATE_SPECIAL_LIMITS;
    const cards = bindings.cards ?? [];
    if (
      !shapeOk ||
      bindings.body.length > WA_TEMPLATE_LIMITS.BODY_VARIABLES_MAX ||
      bindings.buttons.length > WA_TEMPLATE_LIMITS.BUTTONS_MAX ||
      cards.length > S.CAROUSEL_CARDS_MAX ||
      cards.some((card) => card.body.length > WA_TEMPLATE_LIMITS.BODY_VARIABLES_MAX || card.buttons.length > S.CARD_BUTTONS_MAX)
    ) {
      issues.push({
        field: 'variable_bindings',
        message: 'Una variable solo puede ser un dato del negocio o texto fijo.',
      });
    }
    // QUI-1199 (S7): each bound datum must be in the shared variable catalog;
    // the issue names the variable instead of a generic message.
    const boundOf = (value: WaTemplateBindings) => [
      { field: 'variable_bindings.header', token: value.header },
      ...value.body.map((token, i) => ({ field: `variable_bindings.body.${i}`, token })),
      ...value.buttons.map((token, i) => ({ field: `variable_bindings.buttons.${i}`, token })),
      ...(value.cards ?? []).flatMap((card, c) => [
        ...card.body.map((token, i) => ({ field: `variable_bindings.cards.${c}.body.${i}`, token })),
        ...card.buttons.map((token, i) => ({ field: `variable_bindings.cards.${c}.buttons.${i}`, token })),
      ]),
    ];
    const bound = boundOf(bindings);
    // D91: a restore writes back bindings that were already saved.
    // Bindings already invalid in the saved template never block another save.
    const invalidBound = options.skipVariableValidation ? [] : findInvalidWhatsappBindings(bound);
    const legacyBound = options.baselineBindings
      ? markLegacyIssues(invalidBound, findInvalidWhatsappBindings(boundOf(options.baselineBindings)))
      : invalidBound;
    for (const invalid of legacyBound) {
      if (invalid.legacy) {
        this.logger.warn(`WhatsApp template saved with a legacy invalid variable: ${invalid.key}`);
        continue;
      }
      issues.push({ field: invalid.field, message: invalid.message });
    }
    const hours = bindings.offer_expiration_hours;
    if (
      hours !== undefined &&
      (!Number.isInteger(hours) || hours < S.OFFER_HOURS_MIN || hours > S.OFFER_HOURS_MAX)
    ) {
      issues.push({
        field: 'variable_bindings.offer_expiration_hours',
        message: `La oferta vence entre ${S.OFFER_HOURS_MIN} y ${S.OFFER_HOURS_MAX} horas (30 días) después de cada envío.`,
      });
    }
    if (issues.length) {
      throw new VendixHttpException(
        ErrorCodes.CRM_WA_TEMPLATE_007,
        issues[0].message,
        { issues },
      );
    }
    return bindings;
  }

  /** Coerces the loosely validated body into a design the helpers can read. */
  private normalizeDesign(raw: unknown): WaTemplateDesign {
    const d = (raw ?? {}) as Record<string, any>;
    const category = str(d.category) as WaTemplateCategory;
    if (category === 'AUTHENTICATION') {
      const auth = (d.authentication ?? {}) as Record<string, unknown>;
      const minutes = Number(auth.code_expiration_minutes);
      return {
        name: str(d.name),
        language: str(d.language),
        category,
        header: null,
        body: { text: '', examples: [] },
        footer: null,
        buttons: [],
        authentication: {
          security_recommendation: auth.security_recommendation === true,
          code_expiration_minutes:
            auth.code_expiration_minutes === null || auth.code_expiration_minutes === undefined
              ? null
              : Number.isFinite(minutes)
                ? minutes
                : NaN,
          button_text: str(auth.button_text) || 'Copiar código',
        },
      };
    }
    const design: WaTemplateDesign = {
      name: str(d.name),
      language: str(d.language),
      category,
      header: d.header ? normalizeHeader(d.header) : null,
      body: normalizeBody(d.body),
      footer: d.footer ? { text: str(d.footer.text) } : null,
      buttons: normalizeButtons(d.buttons),
    };
    const format = waTemplateFormat(d);
    if (format === 'CAROUSEL') {
      const cards = (Array.isArray(d.carousel?.cards) ? d.carousel.cards : [])
        .slice(0, WA_TEMPLATE_SPECIAL_LIMITS.CAROUSEL_CARDS_MAX + 1)
        .map((card: Record<string, any>) => ({
          header: normalizeHeader(card?.header ?? { format: 'IMAGE' }),
          body: normalizeBody(card?.body),
          // A copy-code button left here is rejected by the validation, not dropped.
          buttons: normalizeButtons(card?.buttons) as WaTemplateCardButton[],
        }));
      return { ...design, format, carousel: { cards } };
    }
    if (format === 'LIMITED_TIME_OFFER') {
      const offer = (d.limited_time_offer ?? {}) as Record<string, unknown>;
      return {
        ...design,
        format,
        limited_time_offer: { text: str(offer.text), has_expiration: offer.has_expiration === true },
      };
    }
    return design;
  }

  /**
   * File of a media header as stored, or `null`. The key must be one Vendix
   * gave this store (`uploadMedia`): another store's file is never sent.
   */
  private async headerMediaOf(
    design: WaTemplateDesign,
  ): Promise<StoredHeaderMedia | StoredCardsMedia | null> {
    if (waTemplateFormat(design) === 'CAROUSEL') return this.cardsMediaOf(design);
    const format = waTemplateHeaderFormat(design.header);
    if (!design.header || !format || format === 'TEXT') return null;
    const key = str(design.header.media_key);
    if (!key) return null;
    if (!key.startsWith(`${await this.mediaFolder()}/`)) {
      throw new VendixHttpException(
        ErrorCodes.CRM_WA_TEMPLATE_007,
        'Sube de nuevo el archivo del encabezado.',
      );
    }
    return { format: format as MediaFormat, s3_key: key, filename: str(design.header.filename) || null };
  }

  /** Files of the carousel cards, with the same rule as a header file. */
  private async cardsMediaOf(design: WaTemplateDesign): Promise<StoredCardsMedia | null> {
    const cards = design.carousel?.cards ?? [];
    const keys = cards.map((card) => str(card.header?.media_key));
    if (!keys.some(Boolean)) return null;
    const folder = await this.mediaFolder();
    if (keys.some((key) => key && !key.startsWith(`${folder}/`))) {
      throw new VendixHttpException(
        ErrorCodes.CRM_WA_TEMPLATE_007,
        'Sube de nuevo el archivo de la tarjeta.',
      );
    }
    return {
      format: waTemplateHeaderFormat(cards[0]?.header) === 'VIDEO' ? 'VIDEO' : 'IMAGE',
      cards: cards.map((card, i) => ({
        s3_key: keys[i],
        filename: str(card.header?.filename) || null,
      })),
    };
  }

  /** Puts the stored files back into a design read from Meta components. */
  private withStoredMedia(design: WaTemplateDesign, raw: unknown): WaTemplateDesign {
    const stored = storedCardsMedia(raw);
    if (design.carousel && stored) {
      design = {
        ...design,
        carousel: {
          cards: design.carousel.cards.map((card, i) => {
            const file = stored.cards[i];
            return file?.s3_key
              ? {
                  ...card,
                  header: { ...card.header, media_key: file.s3_key, filename: file.filename ?? undefined },
                }
              : card;
          }),
        },
      };
    }
    const media = storedMedia(raw);
    const format = waTemplateHeaderFormat(design.header);
    if (!design.header || !media || !format || format === 'TEXT') return design;
    return {
      ...design,
      header: { ...design.header, media_key: media.s3_key, filename: media.filename ?? undefined },
    };
  }

  /** `organizations/{org}/stores/{store}/whatsapp-templates`. */
  private async mediaFolder(): Promise<string> {
    const viewer = resolveCrmViewer(ErrorCodes.CRM_WA_TEMPLATE_001);
    const store = await this.prisma.withoutScope().stores.findUnique({
      where: { id: viewer.store_id },
      select: { id: true, slug: true, organizations: { select: { id: true, slug: true } } },
    });
    if (!store) throw new VendixHttpException(ErrorCodes.CRM_WA_TEMPLATE_001);
    return `${this.s3Path.buildStorePath(store.organizations, store)}/whatsapp-templates`;
  }

  private signedMediaUrl(key: string): Promise<string | null> {
    return this.s3.getPresignedUrl(key, MEDIA_PREVIEW_TTL_SECONDS).catch(() => null);
  }

  /** Funnel of every message sent with each template (by name + language). */
  private async metricsFor(
    rows: { name: string; language: string }[],
  ): Promise<Map<string, WaTemplateMetrics>> {
    const result = new Map<string, WaTemplateMetrics>();
    if (!rows.length) return result;
    const grouped = await this.prisma.crm_messages.groupBy({
      by: ['template_name', 'template_language', 'status'],
      where: {
        channel: 'whatsapp',
        direction: 'outbound',
        template_name: { in: [...new Set(rows.map((row) => row.name))] },
      },
      _count: { _all: true },
    });
    for (const row of grouped) {
      const key = `${row.template_name}|${row.template_language}`;
      const current = result.get(key) ?? { ...EMPTY_METRICS };
      const count = row._count._all;
      if (row.status === 'read') current.read += count;
      if (row.status === 'read' || row.status === 'delivered') current.delivered += count;
      if (['read', 'delivered', 'sent'].includes(row.status)) current.sent += count;
      if (row.status === 'failed') current.failed += count;
      result.set(key, current);
    }
    return result;
  }

  private async present(row: TemplateRecord, metrics?: WaTemplateMetrics) {
    const { components, variable_bindings, header_media, ...rest } = row;
    const media = storedMedia(header_media);
    const design = this.withStoredMedia(fromWaTemplateComponents(row, components), header_media);
    if (design.header && media) {
      design.header = { ...design.header, media_url: (await this.signedMediaUrl(media.s3_key)) ?? undefined };
    }
    if (design.carousel) {
      design.carousel = {
        cards: await Promise.all(
          design.carousel.cards.map(async (card) =>
            card.header.media_key
              ? {
                  ...card,
                  header: {
                    ...card.header,
                    media_url: (await this.signedMediaUrl(card.header.media_key)) ?? undefined,
                  },
                }
              : card,
          ),
        ),
      };
    }
    /** Why Vendix cannot send it automatically (`null` = sendable once approved). */
    const sendBlocker = waTemplateSendBlocker(components, {
      hasMediaFile: !!media,
      cardMediaFiles: storedCardsMedia(header_media)?.cards.filter((card) => card.s3_key).length ?? 0,
    });
    return {
      ...rest,
      design,
      send_blocker: sendBlocker,
      /** Same rule, kept under its older name for the campaign picker. */
      campaign_blocker: sendBlocker,
      /** False when Meta pieces the editor cannot hold would be lost (edit it in Meta). */
      editable_in_vendix:
        !waTemplateUnsupportedFormat(components) &&
        WA_TEMPLATE_EDITABLE_CATEGORIES.includes(row.category as WaTemplateCategory),
      variable_bindings: normalizeWaTemplateBindings(variable_bindings),
      metrics: metrics ?? { ...EMPTY_METRICS },
    };
  }
}

function metricsKey(row: { name: string; language: string }): string {
  return `${row.name}|${row.language}`;
}

function storedCardsMedia(raw: unknown): StoredCardsMedia | null {
  const value = (raw && typeof raw === 'object' ? raw : null) as Record<string, unknown> | null;
  if (!Array.isArray(value?.cards)) return null;
  return {
    format: str(value?.format).toUpperCase() === 'VIDEO' ? 'VIDEO' : 'IMAGE',
    cards: value.cards.map((card: unknown) => {
      const c = (card && typeof card === 'object' ? card : {}) as Record<string, unknown>;
      return { s3_key: str(c.s3_key), filename: str(c.filename) || null };
    }),
  };
}

function normalizeHeader(raw: Record<string, unknown>): WaTemplateHeader {
  const format = waTemplateHeaderFormat(raw as WaTemplateHeader) as WaTemplateHeaderFormat;
  return format === 'TEXT'
    ? { format, text: str(raw.text), example: str(raw.example) }
    : {
        format,
        media_handle: str(raw.media_handle),
        media_key: str(raw.media_key),
        filename: str(raw.filename),
      };
}

function normalizeBody(raw: unknown): { text: string; examples: string[] } {
  const body = (raw ?? {}) as Record<string, unknown>;
  return {
    text: str(body.text),
    examples: (Array.isArray(body.examples) ? body.examples : []).map(str),
  };
}

function normalizeButtons(raw: unknown): WaTemplateButton[] {
  return (Array.isArray(raw) ? raw : [])
    .slice(0, WA_TEMPLATE_LIMITS.BUTTONS_MAX + 1)
    .map((b: Record<string, unknown>): WaTemplateButton | null => {
      switch (b?.type) {
        case 'QUICK_REPLY':
          return { type: 'QUICK_REPLY', text: str(b.text) };
        case 'URL':
          return { type: 'URL', text: str(b.text), url: str(b.url), example: str(b.example) };
        case 'PHONE_NUMBER':
          return { type: 'PHONE_NUMBER', text: str(b.text), phone_number: str(b.phone_number) };
        case 'COPY_CODE':
          return { type: 'COPY_CODE', example: str(b.example) };
        default:
          return null;
      }
    })
    .filter((b): b is WaTemplateButton => b !== null);
}

function storedMedia(raw: unknown): StoredHeaderMedia | null {
  const value = (raw && typeof raw === 'object' ? raw : null) as Record<string, unknown> | null;
  const key = str(value?.s3_key);
  const format = str(value?.format).toUpperCase() as MediaFormat;
  if (!key || !MEDIA_FORMATS.includes(format)) return null;
  return { format, s3_key: key, filename: str(value?.filename) || null };
}

/**
 * QUI-1199 · E-W3 · The local row holds an edit Meta has not received: it was
 * sent before, both sides still allow editing (Meta did not approve another
 * version meanwhile) and the editor saved it after the last sync or submit.
 */
function hasUnsentEdit(
  local: {
    status: string;
    meta_template_id: string | null;
    edited_at: Date | null;
    synced_at: Date | null;
    submitted_at: Date | null;
  },
  remoteStatus: WaTemplateStatus,
): boolean {
  // The latest moment Meta received or sent us this template.
  const reference = Math.max(local.synced_at?.getTime() ?? 0, local.submitted_at?.getTime() ?? 0);
  return (
    local.meta_template_id !== null &&
    WA_TEMPLATE_EDITABLE_STATUSES.includes(local.status as WaTemplateStatus) &&
    WA_TEMPLATE_EDITABLE_STATUSES.includes(remoteStatus) &&
    // Only the editor writes `edited_at` (D98): server-side `updated_at`
    // bumps (status sync, activation) never count as an unsent edit.
    !!local.edited_at &&
    local.edited_at.getTime() > reference
  );
}
