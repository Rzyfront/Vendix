import { Injectable } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { Prisma, email_templates } from '@prisma/client';
import { lockTemplateRow } from '../../templates/core/template-row-lock';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { S3Service } from '@common/services/s3.service';
import { extractS3KeyFromUrl } from '@common/helpers/s3-url.helper';
import { VendixHttpException } from '../../../../common/errors/vendix-http.exception';
import { ErrorCodes } from '../../../../common/errors/error-codes';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { EmailService } from '../../../../email/email.service';
import { TemplateTokenResolver } from '../../template-flows/template-token-resolver.service';
import { EmailAssetUrlService } from '../../template-flows/email-asset-url.service';
import { sanitizeEmailHtml } from '../../../../email/services/email-html-sanitizer';
import { TemplateVersionsService } from '../../templates/core/template-versions.service';
import { TemplatesUsageService } from '../../templates/core/templates-usage.service';
import { assertRealSampleDataAccess } from '../../templates/variables/template-sample-data.service';
import type { TemplateSaveOptions, TemplateUse } from '../../templates/core/templates.types';
import {
  EMAIL_TEMPLATE_VARIABLE_GROUPS,
  buildSampleEmailTemplateData,
  extractEmailTemplateVariables,
  renderEmailTemplate,
  renderEmailTemplateText,
} from '../../../../email/services/email-template-variables';
import {
  normalizeEmailPreheader,
  storedEmailPreheader,
  stripEmailPreheader,
  withEmailPreheader,
} from '../../../../email/services/email-preheader';
import {
  CreateEmailTemplateDto,
  EMAIL_TEMPLATE_MJML_MAX_LENGTH,
  PreviewEmailTemplateDto,
  QueryEmailTemplatesDto,
  UpdateEmailTemplateDto,
} from './email-template-library.dto';
import {
  assertTemplateVariablesValid,
  findInvalidEmailVariables,
  markLegacyIssues,
} from '../../templates/variables/template-variables.validator';

export const EMAIL_TEMPLATE_LIBRARY_KIND = 'library';
const LIBRARY_EVENT_PREFIX = 'library_';

export { sanitizeEmailHtml };

/**
 * S3 keys of a template may only point to an image inside its own store folder
 * (`organizations/{slug}-{org_id}/stores/{slug}-{store_id}/…`, or the legacy
 * `organizations/{org_id}/stores/{store_id}/…`). Anything else (another store,
 * an organization-level document, a non-image file) is never converted into
 * a key nor signed.
 */
export function ownKeyPattern(
  organizationId: number | undefined,
  storeId: number | undefined,
): RegExp | null {
  if (!organizationId || !storeId) return null;
  return new RegExp(
    `^organizations/(?:[^/]*-)?${organizationId}/stores/(?:[^/]*-)?${storeId}/[^?#]*\\.(?:png|jpe?g|gif|webp)$`,
    'i',
  );
}

/**
 * Presigned URLs expire, so an uploaded image is stored by its S3 key and
 * signed again every time the template is read. URLs of other hosts, other
 * buckets or other organizations stay as they are.
 */
export function imageSourcesToKeys(
  html: string,
  ownKey: RegExp | null,
  bucketName?: string,
): string {
  return (html ?? '').replace(
    /(\bsrc\s*=\s*)(["'])(https?:\/\/[^"']+)\2/gi,
    (match, prefix: string, quote: string, url: string) => {
      if (!ownKey) return match;
      const key = extractS3KeyFromUrl(url.replace(/&amp;/g, '&'), bucketName);
      if (!key || key === url || !ownKey.test(key)) return match;
      return `${prefix}${quote}${key}${quote}`;
    },
  );
}

type EmailTemplateRow = email_templates;

/** Content of an email template, as its versions store it (QUI-1199 D9). */
export interface EmailTemplateSnapshot {
  name: string | null;
  subject: string;
  body_html: string;
  body_text: string | null;
  design_json: Prisma.JsonValue | null;
}

export function emailTemplateSnapshot(row: EmailTemplateRow): EmailTemplateSnapshot {
  return {
    name: row.name,
    subject: row.subject,
    body_html: row.body_html,
    body_text: row.body_text,
    design_json: row.design_json ?? null,
  };
}

/** Visual design stored in `email_templates.design_json`. */
export interface EmailTemplateDesign {
  mjml: string;
}

/**
 * What `email_templates.design_json` holds: the MJML of a visual design
 * and/or the preheader (QUI-1199); a template created with HTML and without
 * preheader keeps `null`.
 */
export interface StoredEmailTemplateDesign {
  mjml?: string;
  preheader?: string;
}

/** MJML of a stored design, or null for templates created with HTML. */
function storedMjml(design: unknown): EmailTemplateDesign | null {
  const mjml = (design as { mjml?: unknown } | null)?.mjml;
  return typeof mjml === 'string' ? { mjml } : null;
}

function composeDesign(
  design: EmailTemplateDesign | null,
  preheader: string | null,
): StoredEmailTemplateDesign | null {
  if (!design && !preheader) return null;
  return { ...(design ?? {}), ...(preheader ? { preheader } : {}) };
}

/**
 * Test emails per user per hour. In-memory on purpose: it only protects the
 * mail provider from accidental loops, each instance counts on its own and a
 * restart resets it (a durable counter is not worth a table for this).
 */
export const TEST_SEND_MAX_PER_HOUR = 10;
const TEST_SEND_WINDOW_MS = 60 * 60 * 1000;

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Real values win over the sample ones; empty values keep the sample. */
export function mergeOverSample(
  real: Record<string, unknown>,
): Record<string, unknown> {
  const merged = buildSampleEmailTemplateData() as Record<
    string,
    Record<string, string>
  >;
  for (const [group, values] of Object.entries(real ?? {})) {
    if (!values || typeof values !== 'object') continue;
    merged[group] = { ...(merged[group] ?? {}) };
    for (const [field, value] of Object.entries(values as object)) {
      if (value !== undefined && value !== null && String(value) !== '') {
        merged[group][field] = String(value);
      }
    }
  }
  return merged;
}

function emailVariableFields(value: {
  subject: string;
  bodyHtml: string;
  bodyText: string | null | undefined;
  preheader: string | null;
}) {
  return [
    { field: 'subject', text: value.subject },
    { field: 'preheader', text: value.preheader },
    { field: 'body_html', text: value.bodyHtml },
    { field: 'body_text', text: value.bodyText },
  ];
}

@Injectable()
export class EmailTemplateLibraryService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly s3Service: S3Service,
    private readonly tokens: TemplateTokenResolver,
    private readonly assets: EmailAssetUrlService,
    private readonly email: EmailService,
    private readonly globalPrisma: GlobalPrismaService,
    private readonly versions: TemplateVersionsService,
    private readonly usage: TemplatesUsageService,
  ) {}

  private readonly testSends = new Map<number, number[]>();

  getVariableCatalog() {
    return EMAIL_TEMPLATE_VARIABLE_GROUPS;
  }

  async findAll(query: QueryEmailTemplatesDto) {
    return (await this.findAllWithUses(query)).rows;
  }

  /**
   * The listing plus the full uses it already read to count the active ones,
   * so the unified list (Configuración → Plantillas) does not read them twice.
   */
  async findAllWithUses(query: QueryEmailTemplatesDto) {
    const search = query.search?.trim();
    const found = await this.prisma.email_templates.findMany({
      where: {
        kind: EMAIL_TEMPLATE_LIBRARY_KIND,
        ...(search
          ? {
              OR: [
                { name: { contains: search, mode: 'insensitive' } },
                { subject: { contains: search, mode: 'insensitive' } },
              ],
            }
          : {}),
      },
      orderBy: { updated_at: 'desc' },
    });
    const ids = found.map((row) => row.id);
    const uses = ids.length ? await this.usage.emailUses(ids) : new Map<number, TemplateUse[]>();
    const rows = found.map((row) =>
      this.toSummary(row, (uses.get(row.id) ?? []).filter((use) => use.active).length),
    );
    return { rows, uses };
  }

  async findOne(id: number) {
    const row = await this.getOwned(id);
    return this.toDetail(row);
  }

  async create(dto: CreateEmailTemplateDto) {
    const subject = dto.subject.trim();
    const preheader = normalizeEmailPreheader(dto.preheader);
    const contentHtml = this.normalizeHtml(dto.body_html);
    this.assertVariables(subject, contentHtml, dto.body_text, preheader);
    const bodyHtml = withEmailPreheader(contentHtml, preheader);
    const design = composeDesign(
      dto.design_json !== undefined ? this.normalizeDesign(dto.design_json) : null,
      preheader,
    );
    const row = await this.prisma.email_templates.create({
      data: {
        store_id: this.storeId(),
        kind: EMAIL_TEMPLATE_LIBRARY_KIND,
        event_type: this.newLibraryKey(),
        name: dto.name.trim(),
        subject,
        body_html: bodyHtml,
        body_text: dto.body_text ?? null,
        variables: this.usedVariables(subject, bodyHtml),
        ...(design && { design_json: design as Prisma.InputJsonValue }),
      },
    });
    await this.versions.record({
      channel: 'email',
      ref: String(row.id),
      after: emailTemplateSnapshot(row),
      // The starting content is the version «Restaurar de fábrica» goes back to.
      source: 'original',
      label: 'Creada',
    });
    return this.toDetail(row);
  }

  async update(id: number, dto: UpdateEmailTemplateDto, options: TemplateSaveOptions = {}) {
    const current = await this.getOwned(id);
    const subject = dto.subject?.trim() ?? current.subject;
    const currentPreheader = storedEmailPreheader(current.design_json);
    const preheader =
      dto.preheader !== undefined
        ? normalizeEmailPreheader(dto.preheader)
        : currentPreheader;
    const preheaderChanged = preheader !== currentPreheader;
    const contentHtml =
      dto.body_html !== undefined
        ? this.normalizeHtml(dto.body_html)
        : stripEmailPreheader(current.body_html);
    // QUI-1199 (E-C1, D11): only a content change is checked, so switching a
    // template on or off or renaming it never depends on its variables.
    // D91: a restore writes back content that was already saved, so it skips it.
    if (
      !options.skipVariableValidation &&
      (dto.subject !== undefined ||
        dto.body_html !== undefined ||
        dto.body_text !== undefined ||
        dto.preheader !== undefined)
    ) {
      this.assertVariables(
        subject,
        contentHtml,
        dto.body_text !== undefined ? dto.body_text : current.body_text,
        preheader,
        {
          subject: current.subject,
          bodyHtml: stripEmailPreheader(current.body_html),
          bodyText: current.body_text,
          preheader: currentPreheader,
        },
      );
    }
    // Untouched HTML stays byte for byte (a template without preheader never
    // changes because of it).
    const bodyHtml =
      dto.body_html !== undefined || preheaderChanged
        ? withEmailPreheader(contentHtml, preheader)
        : current.body_html;
    const design =
      dto.design_json !== undefined || preheaderChanged
        ? composeDesign(
            // `null` drops the visual design (a restored version without MJML).
            dto.design_json !== undefined
              ? dto.design_json === null
                ? null
                : this.normalizeDesign(dto.design_json)
              : storedMjml(current.design_json),
            preheader,
          )
        : undefined;

    // The original is stored BEFORE the first overwrite. Only
    // when the request carries content: the on/off switch never depends on
    // writing a version.
    const changesContent = (Object.keys(dto) as (keyof UpdateEmailTemplateDto)[]).some(
      (key) => key !== 'is_active' && dto[key] !== undefined,
    );
    if (changesContent) {
      await this.versions.captureOriginal('email', String(current.id), emailTemplateSnapshot(current));
    }
    const row = await this.prisma.email_templates.update({
      where: { id: current.id },
      data: {
        ...(dto.name !== undefined && { name: dto.name.trim() }),
        subject,
        body_html: bodyHtml,
        ...(dto.body_text !== undefined && { body_text: dto.body_text }),
        ...(dto.is_active !== undefined && { is_active: dto.is_active }),
        ...(design !== undefined && {
          design_json: (design as Prisma.InputJsonValue | null) ?? Prisma.JsonNull,
        }),
        variables: this.usedVariables(subject, bodyHtml),
        updated_at: new Date(),
      },
    });
    // QUI-1199 (D9): a content change is a version; on/off is not.
    await this.versions.record({
      channel: 'email',
      ref: String(row.id),
      before: emailTemplateSnapshot(current),
      after: emailTemplateSnapshot(row),
      source: options.source,
      label: options.label,
    });
    return this.toDetail(row);
  }

  async duplicate(id: number) {
    const source = await this.getOwned(id);
    const row = await this.prisma.email_templates.create({
      data: {
        store_id: this.storeId(),
        kind: EMAIL_TEMPLATE_LIBRARY_KIND,
        event_type: this.newLibraryKey(),
        name: `${source.name ?? 'Plantilla'} (copia)`.slice(0, 150),
        subject: source.subject,
        body_html: source.body_html,
        body_text: source.body_text,
        design_json:
          (source.design_json as Prisma.InputJsonValue | null) ??
          Prisma.JsonNull,
        variables:
          (source.variables as Prisma.InputJsonValue | null) ?? Prisma.JsonNull,
        is_active: source.is_active,
      },
    });
    await this.versions.record({
      channel: 'email',
      ref: String(row.id),
      after: emailTemplateSnapshot(row),
      source: 'original',
      label: 'Duplicada',
    });
    return this.toDetail(row);
  }

  /**
   * QUI-1199 (E-C3, D7): a template a switched-on flow or a campaign still to
   * send uses is not deleted (409 with the uses); the flow would silently go
   * back to its fixed email.
   */
  async remove(id: number) {
    const current = await this.getOwned(id);
    // r9 H11: the uses are counted with the row locked, so an assignment
    // switched on meanwhile (it locks the same row) is seen or waits.
    await this.prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      if (!(await lockTemplateRow(tx, 'email_templates', current.id, 'update'))) return;
      const uses = await this.usage.emailUses([current.id]);
      this.usage.assertNotInUse(uses.get(current.id));
      await tx.email_templates.delete({ where: { id: current.id } });
    });
    await this.versions.forget('email', String(current.id));
  }

  /** Content as its versions store it (Configuración → Plantillas). */
  async snapshot(id: number): Promise<EmailTemplateSnapshot> {
    return emailTemplateSnapshot(await this.getOwned(id));
  }

  /**
   * Renders the draft with sample data (or a real customer), exactly as the
   * recipient sees it: the same preheader block the save writes, and the
   * preheader rendered like the subject for the inbox line of the editor.
   */
  async preview(dto: PreviewEmailTemplateDto) {
    // Before the module this endpoint already previewed a real customer with `store:email_templates:read`.
    assertRealSampleDataAccess({ customer_id: dto.customer_id, order_id: dto.order_id }, ['store:email_templates:read']);
    const preheader = normalizeEmailPreheader(dto.preheader);
    const html = await this.signImageKeys(
      withEmailPreheader(this.normalizeHtml(dto.body_html), preheader),
    );
    const { data, found, orderFound } = await this.dataFor(dto.customer_id, dto.order_id);
    return {
      ...renderEmailTemplate({ subject: dto.subject, body_html: html }, data),
      preheader: preheader ? renderEmailTemplateText(preheader, data) : '',
      customer_found: found,
      order_found: orderFound,
    };
  }

  /**
   * The SAVED template rendered with sample data, in one call (list
   * thumbnails and the quick preview of a card): the same render as `preview`
   * over what is stored, so the client does not read the detail first.
   */
  async previewSaved(id: number) {
    const row = await this.getOwned(id);
    return this.preview({
      subject: row.subject,
      body_html: stripEmailPreheader(row.body_html),
      preheader: storedEmailPreheader(row.design_json) ?? undefined,
    });
  }

  /**
   * Sends the SAVED template to the e-mail of the current user, rendered with
   * the data of `customerId` and/or `orderId` (or sample data), subject
   * prefixed «[Prueba] ». With `draft` (r11 H7) it sends the editor's unsaved
   * content instead, checked like a save (same 422 for invalid variables,
   * the stored ones tolerated) and never stored: testing a draft does not
   * publish it.
   */
  async testSend(
    id: number,
    customerId?: number,
    orderId?: number,
    draft?: { subject: string; body_html: string; preheader?: string },
  ) {
    const row = await this.getOwned(id);
    if (!row.is_active) {
      throw new VendixHttpException(ErrorCodes.EMAIL_TEMPLATE_INACTIVE);
    }
    const content = draft ? this.draftContent(row, draft) : { subject: row.subject, bodyHtml: row.body_html };
    // Before the module the test send already used a real customer with `store:email_templates:write`.
    assertRealSampleDataAccess({ customer_id: customerId, order_id: orderId }, ['store:email_templates:write']);
    // 404 before the hourly quota is spent.
    if (orderId) await this.tokens.assertOrderOfStore(this.storeId(), orderId);
    const context = RequestContextService.getContext();
    const userId = context?.user_id;
    const user = userId
      ? await this.globalPrisma.users.findFirst({
          where: { id: userId },
          select: { email: true },
        })
      : null;
    const to = (user?.email ?? '').trim();
    if (!to || !EMAIL_PATTERN.test(to)) {
      throw new VendixHttpException(ErrorCodes.EMAIL_TEMPLATE_NO_TEST_RECIPIENT);
    }
    this.consumeTestQuota(userId as number);

    const { data } = await this.dataFor(customerId, orderId);
    const published = this.assets.publishImageKeys(
      content.bodyHtml,
      this.ownKeyPattern(),
    );
    const rendered = renderEmailTemplate(
      { subject: content.subject, body_html: published, body_text: row.body_text },
      data,
    );
    const result = await this.email.sendEmail(
      to,
      `[Prueba] ${rendered.subject}`,
      rendered.body_html,
      rendered.body_text,
    );
    if (!result.success) {
      throw new VendixHttpException(ErrorCodes.EMAIL_TEMPLATE_TEST_SEND_FAILED);
    }
    return { sent_to: to };
  }

  /** A draft as `update` would store it (normalized HTML, preheader inside), after its variable check. */
  private draftContent(
    row: { subject: string; body_html: string; body_text: string | null; design_json: unknown },
    draft: { subject: string; body_html: string; preheader?: string },
  ): { subject: string; bodyHtml: string } {
    const subject = draft.subject.trim();
    const preheader = normalizeEmailPreheader(draft.preheader);
    const contentHtml = this.normalizeHtml(draft.body_html);
    this.assertVariables(subject, contentHtml, row.body_text, preheader, {
      subject: row.subject,
      bodyHtml: stripEmailPreheader(row.body_html),
      bodyText: row.body_text,
      preheader: storedEmailPreheader(row.design_json),
    });
    return { subject, bodyHtml: withEmailPreheader(contentHtml, preheader) };
  }

  /**
   * Sample data, or the real customer and/or order (D93): the order brings
   * its items and its customer; an explicit customer wins for the customer
   * (the resolver reads `customer_id` first). An order of another store is a
   * 404, never an empty group.
   */
  private async dataFor(customerId?: number, orderId?: number) {
    if (!customerId && !orderId) {
      return { data: buildSampleEmailTemplateData(), found: false, orderFound: false };
    }
    const storeId = this.storeId();
    if (orderId) await this.tokens.assertOrderOfStore(storeId, orderId);
    const real = await this.tokens.resolve(storeId, {
      customer_id: customerId,
      order_id: orderId,
    });
    const filled = (group: unknown) =>
      !!group && typeof group === 'object' && Object.keys(group).length > 0;
    return {
      data: mergeOverSample(real as Record<string, unknown>),
      found: filled(real.customer),
      orderFound: filled(real.order),
    };
  }

  private consumeTestQuota(userId: number): void {
    const now = Date.now();
    const recent = (this.testSends.get(userId) ?? []).filter(
      (at) => now - at < TEST_SEND_WINDOW_MS,
    );
    if (recent.length >= TEST_SEND_MAX_PER_HOUR) {
      this.testSends.set(userId, recent);
      throw new VendixHttpException(ErrorCodes.EMAIL_TEMPLATE_TEST_RATE_LIMITED);
    }
    recent.push(now);
    this.testSends.set(userId, recent);
  }

  /** Validates `{ mjml }` and stores image keys instead of signed URLs. */
  private normalizeDesign(design: unknown): EmailTemplateDesign {
    const mjml = (design as { mjml?: unknown } | null)?.mjml;
    if (
      !design ||
      typeof design !== 'object' ||
      Array.isArray(design) ||
      typeof mjml !== 'string' ||
      mjml.length > EMAIL_TEMPLATE_MJML_MAX_LENGTH
    ) {
      throw new VendixHttpException(ErrorCodes.EMAIL_TEMPLATE_DESIGN_INVALID);
    }
    // Only the MJML source is stored: GrapesJS rebuilds its project from it,
    // so no signed URL can hide in a project JSON.
    return {
      mjml: imageSourcesToKeys(
        mjml,
        this.ownKeyPattern(),
        this.s3Service.getBucketName(),
      ),
    };
  }

  /** 404 unless the library template is of this store; reads only its id. */
  async assertExists(id: number): Promise<void> {
    const row = await this.prisma.email_templates.findFirst({
      where: { id, kind: EMAIL_TEMPLATE_LIBRARY_KIND },
      select: { id: true },
    });
    if (!row) throw new VendixHttpException(ErrorCodes.EMAIL_TEMPLATE_NOT_FOUND);
  }

  private async getOwned(id: number): Promise<EmailTemplateRow> {
    const row = await this.prisma.email_templates.findFirst({
      where: { id, kind: EMAIL_TEMPLATE_LIBRARY_KIND },
    });
    if (!row) throw new VendixHttpException(ErrorCodes.EMAIL_TEMPLATE_NOT_FOUND);
    return row;
  }

  private storeId(): number {
    const storeId = RequestContextService.getContext()?.store_id;
    if (!storeId) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    return storeId;
  }

  private newLibraryKey(): string {
    return `${LIBRARY_EVENT_PREFIX}${randomBytes(8).toString('hex')}`;
  }

  private normalizeHtml(html: string): string {
    return imageSourcesToKeys(
      sanitizeEmailHtml(html),
      this.ownKeyPattern(),
      this.s3Service.getBucketName(),
    );
  }

  private ownKeyPattern(): RegExp | null {
    const context = RequestContextService.getContext();
    return ownKeyPattern(context?.organization_id, context?.store_id);
  }

  /**
   * QUI-1199 (E-C1, D11): a variable outside the catalog used to be saved and
   * sent empty without notice; now the save answers 422
   * `TEMPLATE_VARIABLE_INVALID_001` with each one and where it is.
   */
  private assertVariables(
    subject: string,
    bodyHtml: string,
    bodyText: string | null | undefined,
    preheader: string | null,
    baseline?: { subject: string; bodyHtml: string; bodyText: string | null | undefined; preheader: string | null },
  ): void {
    const fieldsOf = emailVariableFields;
    const found = findInvalidEmailVariables(fieldsOf({ subject, bodyHtml, bodyText, preheader }));
    // A variable already invalid in the saved template never blocks another edit.
    assertTemplateVariablesValid(
      baseline ? markLegacyIssues(found, findInvalidEmailVariables(fieldsOf(baseline))) : found,
    );
  }

  /**
   * Invalid variables the STORED template already has (same rule as the save
   * baseline). Vex uses it to tolerate them, read from the database and never
   * from the draft the editor sends. Throws EMAIL_TEMPLATE_NOT_FOUND.
   */
  async storedVariableBaseline(id: number): Promise<{ key: string; message: string }[]> {
    const row = await this.getOwned(id);
    const mjml = (row.design_json as { mjml?: unknown } | null)?.mjml;
    const issues = findInvalidEmailVariables([
      ...emailVariableFields({
        subject: row.subject,
        bodyHtml: stripEmailPreheader(row.body_html),
        bodyText: row.body_text,
        preheader: storedEmailPreheader(row.design_json),
      }),
      ...(typeof mjml === 'string' ? [{ field: 'mjml', text: mjml }] : []),
    ]);
    return issues.map(({ key, message }) => ({ key, message }));
  }

  private usedVariables(subject: string, html: string): string[] {
    return extractEmailTemplateVariables(`${subject}\n${html}`);
  }

  private async signImageKeys(html: string): Promise<string> {
    const ownKey = this.ownKeyPattern();
    if (!ownKey) return html;
    const pattern = /(\bsrc\s*=\s*)(["'])(organizations\/[^"']+)\2/gi;
    const keys = [
      ...new Set(
        [...html.matchAll(pattern)]
          .map((m) => m[3])
          .filter((key) => ownKey.test(key)),
      ),
    ];
    if (!keys.length) return html;

    const signed = new Map<string, string>();
    await Promise.all(
      keys.map(async (key) => {
        const url = await this.s3Service.signUrl(key).catch(() => undefined);
        if (url) signed.set(key, url);
      }),
    );
    return html.replace(
      pattern,
      (match, prefix: string, quote: string, key: string) => {
        const url = signed.get(key);
        return url ? `${prefix}${quote}${url}${quote}` : match;
      },
    );
  }

  /**
   * QUI-1199 · E-C2 · Live uses of each template: the same source as the
   * list `in_use` and the delete guard (`TemplatesUsageService`), so a campaign
   * that already finished never counts. An inactive template stops resolving
   * and those flows go back to their fixed email, so the editor warns before
   * deactivating.
   */
  private async activeUses(ids: number[]): Promise<Map<number, number>> {
    if (!ids.length) return new Map();
    const uses = await this.usage.emailUses(ids);
    return new Map(
      ids.map((id) => [id, (uses.get(id) ?? []).filter((use) => use.active).length]),
    );
  }

  private toSummary(row: EmailTemplateRow, activeUses: number) {
    return {
      id: row.id,
      name: row.name ?? row.subject,
      subject: row.subject,
      is_active: row.is_active,
      /** Switched-on flows that send this template (they stop if it is deactivated). */
      active_uses: activeUses,
      variables: Array.isArray(row.variables) ? row.variables : [],
      has_design: !!(row.design_json as { mjml?: unknown } | null)?.mjml,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  private async toDetail(row: EmailTemplateRow) {
    const stored = storedMjml(row.design_json);
    const design = stored
      ? { mjml: await this.signImageKeys(stored.mjml) }
      : null;
    const uses = await this.activeUses([row.id]);
    return {
      ...this.toSummary(row, uses.get(row.id) ?? 0),
      design_json: design,
      preheader: storedEmailPreheader(row.design_json),
      // The editor edits the HTML without the preheader block (it is its own field).
      body_html: await this.signImageKeys(stripEmailPreheader(row.body_html)),
      body_text: row.body_text,
    };
  }
}
