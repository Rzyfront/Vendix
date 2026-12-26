import { Injectable } from '@nestjs/common';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { S3Service } from '@common/services/s3.service';
import {
  colombiaToday,
  type OfficialFiscalVersion,
  resolveOfficialFiscalTable,
} from '@common/services/official-fiscal-resolver';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';

export interface FiscalCategorySuggestion {
  category: OfficialFiscalVersion<'product_category'>;
  /** Impuesto que se propone. Nunca se aplica solo. */
  tax: OfficialFiscalVersion<'tax_rate'>;
}

const DOWNLOAD_SECONDS = 5 * 60;

/**
 * QUI-1208 — lo que una tienda puede leer de la tabla oficial: solo versiones
 * activas y documentos publicados. Es la misma consulta que usará Vex
 * (QUI-1209).
 */
@Injectable()
export class OfficialFiscalQueryService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly s3: S3Service,
  ) {}

  /** Tarifas y categorías vigentes en la fecha (hoy, hora de Colombia). */
  async getTable(on_date: string = colombiaToday()) {
    const [tax_rates, categories] = await Promise.all([
      resolveOfficialFiscalTable(this.prisma, { kind: 'tax_rate', on_date }),
      resolveOfficialFiscalTable(this.prisma, {
        kind: 'product_category',
        on_date,
      }),
    ]);
    const suggestions: FiscalCategorySuggestion[] = [];
    for (const category of categories.values()) {
      const tax = tax_rates.get(category.data.tax_rate_code);
      if (tax) suggestions.push({ category, tax });
    }
    suggestions.sort((a, b) =>
      a.category.name.localeCompare(b.category.name, 'es'),
    );
    return { on_date, tax_rates: [...tax_rates.values()], categories: suggestions };
  }

  /** Impuesto propuesto para una categoría, o null si no está vigente. */
  async suggestForCategory(
    code: string,
    on_date: string = colombiaToday(),
  ): Promise<FiscalCategorySuggestion | null> {
    const { categories } = await this.getTable(on_date);
    return categories.find((item) => item.category.code === code) ?? null;
  }

  async listDocuments() {
    return this.prisma.official_reference_documents.findMany({
      where: { is_published: true, archived_at: null },
      select: {
        id: true,
        title: true,
        source: true,
        year: true,
        valid_from: true,
        valid_until: true,
        file_name: true,
        size_bytes: true,
      },
      orderBy: [{ year: 'desc' }, { title: 'asc' }],
    });
  }

  /** Enlace temporal de descarga: el archivo nunca es público. */
  async getDocumentDownload(id: number) {
    const document = await this.prisma.official_reference_documents.findFirst({
      where: { id, is_published: true, archived_at: null },
      select: { file_key: true, file_name: true },
    });
    if (!document) {
      throw new VendixHttpException(ErrorCodes.OFFICIAL_DOCUMENT_NOT_FOUND);
    }
    return {
      file_name: document.file_name,
      url: await this.s3.getPresignedUrl(document.file_key, DOWNLOAD_SECONDS, {
        downloadName: document.file_name,
      }),
    };
  }
}
