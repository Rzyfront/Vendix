import { Injectable } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import {
  FORMAT_TYPE_METADATA,
  PrintFormatsService,
  type PrintFormatSnapshot,
  type PrintTemplateSnapshot,
} from '../print-formats/services/print-formats.service';
import {
  EmailTemplateLibraryService,
  type EmailTemplateSnapshot,
} from '../settings/email-template-library/email-template-library.service';
import {
  WhatsappTemplatesService,
  type WhatsappTemplateSnapshot,
} from '../customers/crm/templates/whatsapp-templates.service';
import type { SaveWhatsappTemplateDto } from '../customers/crm/templates/dto/whatsapp-templates.dto';
import { TemplateVersionsService } from './core/template-versions.service';
import { TemplatesUsageService } from './core/templates-usage.service';
import { requireTemplatesStoreScope } from './core/store-scope';
import { parseTemplateTarget, templateTargetRef, type TemplateTarget } from './core/template-target';
import {
  TEMPLATE_CHANNELS,
  printLibraryRef,
  type TemplateChannelKey,
  type TemplateSaveOptions,
  type TemplateUse,
  type TemplateUseKind,
} from './core/templates.types';
import { canAccessTemplatesChannel } from './templates-permissions.constant';
import type { CreateStoreTemplateDto, QueryTemplatesDto } from './templates.dto';

const matches = (search: string | undefined, ...values: Array<string | null | undefined>) =>
  !search || values.some((value) => value?.toLowerCase().includes(search.toLowerCase()));

const isLive = (uses: TemplateUse[] | undefined) => (uses ?? []).some((use) => use.active);

/** Kinds of the live uses, once each: the list filters by them (P7). */
const liveKinds = (uses: TemplateUse[] | undefined): TemplateUseKind[] => [
  ...new Set((uses ?? []).filter((use) => use.active).map((use) => use.kind)),
];

/**
 * QUI-1199 (D2) · Configuración → Plantillas. One API over the three existing
 * template stores: it delegates every read and write to the channel service
 * that owns the data (print formats, email library, WhatsApp templates), so
 * the services that print and send keep resolving exactly as before.
 *
 * Access is per channel: the module permissions open the three channels and
 * an old channel permission opens only its own (D3).
 */
@Injectable()
export class TemplatesService {
  constructor(
    private readonly print: PrintFormatsService,
    private readonly email: EmailTemplateLibraryService,
    private readonly whatsapp: WhatsappTemplatesService,
    private readonly versions: TemplateVersionsService,
    private readonly usage: TemplatesUsageService,
  ) {}

  /** Every template of the store, grouped by the channels the user can open. */
  async list(query: QueryTemplatesDto) {
    const requested = query.channel ? [query.channel] : [...TEMPLATE_CHANNELS];
    const allowed = requested.filter((channel) => this.canAccess(channel, 'read'));
    if (!allowed.length) throw new VendixHttpException(ErrorCodes.AUTH_PERM_001);

    const [print, email, whatsapp] = await Promise.all([
      allowed.includes('print') ? this.listPrint(query.search) : undefined,
      allowed.includes('email') ? this.listEmail(query.search) : undefined,
      allowed.includes('whatsapp') ? this.listWhatsapp(query.search) : undefined,
    ]);
    return {
      channels: allowed,
      ...(print && { print }),
      ...(email && { email }),
      ...(whatsapp && { whatsapp }),
    };
  }

  /** Store print template (D5). */
  async create(dto: CreateStoreTemplateDto) {
    this.assertAccess('print', 'manage');
    const { storeId, organizationId, userId } = requireTemplatesStoreScope();
    return this.print.createStoreTemplate(storeId, organizationId, userId, dto);
  }

  /** Where the template is used (D7); a live use blocks deleting it. */
  async usageOf(channel: string, ref: string) {
    const target = this.target(channel, ref, 'read');
    const uses = await this.usesOf(target);
    return { uses, in_use: isLive(uses) };
  }

  async listVersions(channel: string, ref: string, page: { page?: number; limit?: number } = {}) {
    const target = this.target(channel, ref, 'read');
    await this.assertExists(target);
    return this.versions.list(target.channel, templateTargetRef(target), page);
  }

  async getVersion(channel: string, ref: string, versionId: number) {
    const target = this.target(channel, ref, 'read');
    await this.assertExists(target);
    return this.versions.get(target.channel, templateTargetRef(target), versionId);
  }

  /** Puts a version back; what the template had becomes a version too. */
  async restoreVersion(channel: string, ref: string, versionId: number) {
    const target = this.target(channel, ref, 'manage');
    await this.assertExists(target);
    const version = await this.versions.get(target.channel, templateTargetRef(target), versionId);
    return this.apply(target, version.snapshot, {
      source: 'restore',
      label: `Restaurada la versión ${version.version}`,
      skipVariableValidation: true,
    });
  }

  /**
   * D10 / D106 · Print format: the Vendix system template (same as the old
   * `DELETE store/print-formats/:formatType`). Email (library), WhatsApp and
   * print library templates have no Vendix starting point: their first version
   * (the content they had when created or before the first edit).
   */
  async restoreFactory(channel: string, ref: string) {
    const target = this.target(channel, ref, 'manage');
    if (target.channel === 'print' && target.kind === 'format') {
      const { storeId } = requireTemplatesStoreScope();
      await this.print.resetStoreFormatToDefault(storeId, target.formatType);
      return this.print.getStoreFormatDetail(storeId, target.formatType);
    }
    // D106: no Vendix design to go back to, so it is the first version (the
    // starting point saved on creation, or the `original` captured before the
    // first edit). The history names it for what it is.
    await this.assertExists(target);
    const first = await this.versions.first(target.channel, templateTargetRef(target));
    if (!first) throw new VendixHttpException(ErrorCodes.TEMPLATE_FACTORY_UNAVAILABLE_001);
    return this.apply(target, first.snapshot, {
      source: 'factory',
      label: 'Vuelta a la primera versión',
      skipVariableValidation: true,
    });
  }

  /** Active/inactive (print formats, email, WhatsApp D8); library templates have no switch. */
  async setActive(channel: string, ref: string, isActive: boolean) {
    const target = this.target(channel, ref, 'manage');
    switch (target.channel) {
      case 'print': {
        if (target.kind === 'library') {
          throw new VendixHttpException(
            ErrorCodes.TEMPLATE_ACTION_UNSUPPORTED_001,
            'Las plantillas de la biblioteca no se activan: se asignan a un formato.',
          );
        }
        const { storeId, organizationId } = requireTemplatesStoreScope();
        return this.print.updateStoreFormat(storeId, organizationId, target.formatType, {
          is_active: isActive,
        });
      }
      case 'email':
        return this.email.update(target.id, { is_active: isActive });
      default:
        return this.whatsapp.setActive(target.id, isActive);
    }
  }

  async duplicate(channel: string, ref: string) {
    const target = this.target(channel, ref, 'manage');
    switch (target.channel) {
      case 'print': {
        const { storeId, organizationId, userId } = requireTemplatesStoreScope();
        // D91: a copy carries content that was already saved.
        const options = { skipVariableValidation: true };
        return target.kind === 'format'
          ? this.print.duplicateStoreFormat(storeId, organizationId, userId, target.formatType, options)
          : this.print.duplicateLibraryTemplate(storeId, organizationId, userId, target.id, options);
      }
      case 'email':
        return this.email.duplicate(target.id);
      default:
        return this.whatsapp.duplicate(target.id);
    }
  }

  /** Deletes a template nothing uses (D7): 409 `TEMPLATE_IN_USE_001` with the uses. */
  async remove(channel: string, ref: string) {
    const target = this.target(channel, ref, 'manage');
    switch (target.channel) {
      case 'print': {
        if (target.kind === 'format') {
          throw new VendixHttpException(
            ErrorCodes.TEMPLATE_ACTION_UNSUPPORTED_001,
            'Los formatos de la tienda no se eliminan. Usa «Restaurar de fábrica».',
          );
        }
        const { storeId, organizationId } = requireTemplatesStoreScope();
        return this.print.deleteLibraryTemplate(storeId, organizationId, target.id);
      }
      case 'email':
        await this.email.remove(target.id);
        return { id: target.id };
      default:
        return this.whatsapp.remove(target.id);
    }
  }

  // ------------------------------------------------------------ listings

  private async listPrint(search?: string) {
    const { storeId, organizationId } = requireTemplatesStoreScope();
    const [formats, library] = await Promise.all([
      this.print.listStoreFormats(storeId, organizationId),
      this.print.listOwnLibraryTemplateSummaries(organizationId, storeId),
    ]);
    const own = library.filter((template) => matches(search, template.name, template.description));
    const uses = await this.usage.printTemplateUses(
      organizationId,
      own.map((template) => template.id),
      storeId,
    );
    return {
      formats: formats
        .filter((format) => matches(search, format.name, format.category, format.template_name))
        .map((format) => ({ ...format, ref: format.format_type })),
      templates: own.map((template) => ({
        id: template.id,
        ref: printLibraryRef(template.id),
        format_type: template.format_type,
        format_name: FORMAT_TYPE_METADATA[template.format_type].name,
        name: template.name,
        description: template.description,
        origin: template.store_id === null ? ('organization' as const) : ('store' as const),
        is_shared: template.is_shared,
        editable: this.print.canEditLibraryTemplate(template, storeId),
        in_use: isLive(uses.get(template.id)),
        use_kinds: liveKinds(uses.get(template.id)),
        author: template.author
          ? [template.author.first_name, template.author.last_name].filter(Boolean).join(' ')
          : null,
        created_at: template.created_at,
        updated_at: template.updated_at,
      })),
    };
  }

  private async listEmail(search?: string) {
    // One read of the uses: the library listing already has them.
    const { rows, uses } = await this.email.findAllWithUses({ search });
    return rows.map((row) => ({
      ...row,
      ref: String(row.id),
      in_use: isLive(uses.get(row.id)),
      use_kinds: liveKinds(uses.get(row.id)),
    }));
  }

  private async listWhatsapp(search?: string) {
    const rows = await this.whatsapp.list({ search });
    const uses = await this.usage.whatsappUses(rows);
    return rows.map((row) => ({
      ...row,
      ref: String(row.id),
      in_use: isLive(uses.get(row.id)),
      use_kinds: liveKinds(uses.get(row.id)),
    }));
  }

  // ------------------------------------------------------------ helpers

  private canAccess(channel: TemplateChannelKey, level: 'read' | 'manage'): boolean {
    const context = RequestContextService.getContext();
    if (context?.is_super_admin) return true;
    return canAccessTemplatesChannel(context?.permissions ?? [], channel, level);
  }

  private assertAccess(channel: TemplateChannelKey, level: 'read' | 'manage'): void {
    if (!this.canAccess(channel, level)) {
      throw new VendixHttpException(ErrorCodes.AUTH_PERM_001);
    }
  }

  private target(channel: string, ref: string, level: 'read' | 'manage'): TemplateTarget {
    const target = parseTemplateTarget(channel, ref);
    this.assertAccess(target.channel, level);
    return target;
  }

  /**
   * 404 of the owning service when the template is not of this store. Reads
   * only the id: the history, a restore or «volver de fábrica» do not need
   * the uses (r9 H21). A store format always exists (its type was parsed).
   */
  private async assertExists(target: TemplateTarget): Promise<void> {
    switch (target.channel) {
      case 'print': {
        if (target.kind === 'format') return;
        const { storeId, organizationId } = requireTemplatesStoreScope();
        await this.print.assertLibraryTemplateVisible(storeId, organizationId, target.id);
        return;
      }
      case 'email':
        await this.email.assertExists(target.id);
        return;
      default:
        await this.whatsapp.assertExists(target.id);
    }
  }

  private async usesOf(target: TemplateTarget): Promise<TemplateUse[]> {
    switch (target.channel) {
      case 'print': {
        const { storeId, organizationId } = requireTemplatesStoreScope();
        if (target.kind === 'format') {
          const detail = await this.print.getStoreFormatDetail(storeId, target.formatType);
          return [
            {
              kind: 'print_format',
              ref: target.formatType,
              label: `Formato de impresión: ${detail.name}`,
              active: detail.is_active,
            },
          ];
        }
        const template = await this.print.getLibraryTemplate(storeId, organizationId, target.id);
        return (await this.usage.printTemplateUses(organizationId, [template.id], storeId)).get(template.id) ?? [];
      }
      case 'email':
        await this.email.snapshot(target.id);
        return (await this.usage.emailUses([target.id])).get(target.id) ?? [];
      default: {
        const row = await this.whatsapp.get(target.id);
        return (await this.usage.whatsappUses([row])).get(row.id) ?? [];
      }
    }
  }

  /** Writes a version snapshot back through the owning service. */
  private async apply(target: TemplateTarget, snapshot: unknown, options: TemplateSaveOptions) {
    switch (target.channel) {
      case 'print': {
        const { storeId, organizationId } = requireTemplatesStoreScope();
        if (target.kind === 'format') {
          const content = snapshot as PrintFormatSnapshot;
          return this.print.updateStoreFormat(
            storeId,
            organizationId,
            target.formatType,
            { template_id: content.template_id, overrides: content.overrides ?? {} },
            options,
          );
        }
        const content = snapshot as PrintTemplateSnapshot;
        return this.print.updateLibraryTemplate(
          storeId,
          organizationId,
          target.id,
          {
            name: content.name,
            description: content.description ?? '',
            definition: content.definition,
          },
          options,
        );
      }
      case 'email': {
        const content = snapshot as EmailTemplateSnapshot;
        const design = content.design_json as { mjml?: unknown; preheader?: unknown } | null;
        return this.email.update(
          target.id,
          {
            ...(content.name && { name: content.name }),
            subject: content.subject,
            body_html: content.body_html,
            body_text: content.body_text,
            // A version without MJML clears the visual design, so the editor
            // preview and the stored HTML never disagree.
            design_json: typeof design?.mjml === 'string' ? { mjml: design.mjml } : null,
            // The version's preheader comes back too (none = removed).
            preheader: typeof design?.preheader === 'string' ? design.preheader : null,
          },
          options,
        );
      }
      default: {
        const content = snapshot as WhatsappTemplateSnapshot;
        const dto: SaveWhatsappTemplateDto = {
          design: content.design,
          variable_bindings: content.variable_bindings,
        };
        return this.whatsapp.update(target.id, dto, options);
      }
    }
  }
}
