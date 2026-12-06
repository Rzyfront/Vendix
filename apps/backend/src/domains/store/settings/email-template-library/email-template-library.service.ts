import { Injectable } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { Prisma, email_templates } from '@prisma/client';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { S3Service } from '@common/services/s3.service';
import { extractS3KeyFromUrl } from '@common/helpers/s3-url.helper';
import { VendixHttpException } from '../../../../common/errors/vendix-http.exception';
import { ErrorCodes } from '../../../../common/errors/error-codes';
import { sanitizeEmailHtml } from '../../../../email/services/email-html-sanitizer';
import {
  EMAIL_TEMPLATE_VARIABLE_GROUPS,
  buildSampleEmailTemplateData,
  extractEmailTemplateVariables,
  renderEmailTemplate,
} from '../../../../email/services/email-template-variables';
import {
  CreateEmailTemplateDto,
  PreviewEmailTemplateDto,
  QueryEmailTemplatesDto,
  UpdateEmailTemplateDto,
} from './email-template-library.dto';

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

@Injectable()
export class EmailTemplateLibraryService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly s3Service: S3Service,
  ) {}

  getVariableCatalog() {
    return EMAIL_TEMPLATE_VARIABLE_GROUPS;
  }

  async findAll(query: QueryEmailTemplatesDto) {
    const search = query.search?.trim();
    const rows = await this.prisma.email_templates.findMany({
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
    return rows.map((row) => this.toSummary(row));
  }

  async findOne(id: number) {
    const row = await this.getOwned(id);
    return this.toDetail(row);
  }

  async create(dto: CreateEmailTemplateDto) {
    const row = await this.prisma.email_templates.create({
      data: {
        store_id: this.storeId(),
        kind: EMAIL_TEMPLATE_LIBRARY_KIND,
        event_type: this.newLibraryKey(),
        name: dto.name.trim(),
        subject: dto.subject.trim(),
        body_html: this.normalizeHtml(dto.body_html),
        body_text: dto.body_text ?? null,
        variables: this.usedVariables(dto.subject, dto.body_html),
      },
    });
    return this.toDetail(row);
  }

  async update(id: number, dto: UpdateEmailTemplateDto) {
    const current = await this.getOwned(id);
    const subject = dto.subject?.trim() ?? current.subject;
    const bodyHtml =
      dto.body_html !== undefined
        ? this.normalizeHtml(dto.body_html)
        : current.body_html;

    const row = await this.prisma.email_templates.update({
      where: { id: current.id },
      data: {
        ...(dto.name !== undefined && { name: dto.name.trim() }),
        subject,
        body_html: bodyHtml,
        ...(dto.body_text !== undefined && { body_text: dto.body_text }),
        ...(dto.is_active !== undefined && { is_active: dto.is_active }),
        variables: this.usedVariables(subject, bodyHtml),
        updated_at: new Date(),
      },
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
        variables:
          (source.variables as Prisma.InputJsonValue | null) ?? Prisma.JsonNull,
        is_active: source.is_active,
      },
    });
    return this.toDetail(row);
  }

  async remove(id: number) {
    const current = await this.getOwned(id);
    await this.prisma.email_templates.delete({ where: { id: current.id } });
  }

  /** Renders the draft with sample data, exactly as the recipient sees it. */
  async preview(dto: PreviewEmailTemplateDto) {
    const html = await this.signImageKeys(
      this.normalizeHtml(dto.body_html),
    );
    return renderEmailTemplate(
      { subject: dto.subject, body_html: html },
      buildSampleEmailTemplateData(),
    );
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

  private toSummary(row: EmailTemplateRow) {
    return {
      id: row.id,
      name: row.name ?? row.subject,
      subject: row.subject,
      is_active: row.is_active,
      variables: Array.isArray(row.variables) ? row.variables : [],
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  private async toDetail(row: EmailTemplateRow) {
    return {
      ...this.toSummary(row),
      body_html: await this.signImageKeys(row.body_html),
      body_text: row.body_text,
    };
  }
}
