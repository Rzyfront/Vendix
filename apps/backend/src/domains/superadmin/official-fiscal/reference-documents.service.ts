import { randomUUID } from 'crypto';
import { Injectable } from '@nestjs/common';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { S3PathHelper } from '@common/helpers/s3-path.helper';
import { S3Service } from '@common/services/s3.service';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import {
  CreateReferenceDocumentDto,
  UpdateReferenceDocumentDto,
} from './dto/reference-document.dto';

export const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;
const DOWNLOAD_SECONDS = 5 * 60;

export interface UploadedDocument {
  buffer: Buffer;
  originalname: string;
  size: number;
}

type DocumentExtension = 'pdf' | 'xlsx' | 'xls' | 'csv';

const CONTENT_TYPES: Record<DocumentExtension, string> = {
  pdf: 'application/pdf',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel',
  csv: 'text/csv',
};

/**
 * Tipo del archivo según su extensión Y su contenido; null si no se admite. El
 * `mimetype` lo pone el navegador y no prueba nada.
 */
export function detectDocumentType(
  file: Pick<UploadedDocument, 'buffer' | 'originalname'>,
): DocumentExtension | null {
  const extension = file.originalname.toLowerCase().split('.').pop();
  const starts = (...bytes: number[]) =>
    file.buffer.subarray(0, bytes.length).equals(Buffer.from(bytes));
  switch (extension) {
    case 'pdf':
      return starts(0x25, 0x50, 0x44, 0x46, 0x2d) ? 'pdf' : null;
    case 'xlsx':
      // Un .xlsx es un ZIP con la carpeta `xl/`; un .docx o un ZIP cualquiera no.
      return starts(0x50, 0x4b, 0x03, 0x04) && file.buffer.includes('xl/')
        ? 'xlsx'
        : null;
    case 'xls':
      return starts(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1)
        ? 'xls'
        : null;
    case 'csv':
      return file.buffer.length > 0 && !file.buffer.includes(0) ? 'csv' : null;
    default:
      return null;
  }
}

/** Multer entrega el nombre en latin1: sin esto «Resolución» llega dañado. */
function readableFileName(original: string): string {
  const utf8 = Buffer.from(original, 'latin1').toString('utf8');
  const name = utf8.includes('\uFFFD') ? original : utf8;
  return [...name]
    .filter((char) => char >= ' ' && !'"\\/'.includes(char))
    .join('')
    .slice(-255);
}

const toDate = (value: string): Date => new Date(`${value}T00:00:00.000Z`);

/** QUI-1208 — biblioteca de documentos fiscales oficiales. */
@Injectable()
export class ReferenceDocumentsService {
  constructor(
    private readonly globalPrisma: GlobalPrismaService,
    private readonly s3: S3Service,
    private readonly paths: S3PathHelper,
  ) {}

  async findAll() {
    return this.globalPrisma.official_reference_documents.findMany({
      where: { archived_at: null },
      omit: { file_key: true },
      orderBy: [{ year: 'desc' }, { title: 'asc' }],
    });
  }

  /** Nace sin publicar: las tiendas lo ven cuando se publica. */
  async create(
    dto: CreateReferenceDocumentDto,
    file: UploadedDocument | undefined,
    user_id: number | null,
  ) {
    const extension =
      file && file.size <= MAX_DOCUMENT_BYTES ? detectDocumentType(file) : null;
    if (!file || !extension) {
      throw new VendixHttpException(ErrorCodes.OFFICIAL_DOCUMENT_FILE_INVALID);
    }
    this.assertValidity(dto.valid_from, dto.valid_until);

    const file_key = `${this.paths.buildFiscalLibraryPath()}/${randomUUID()}.${extension}`;
    const mime_type = CONTENT_TYPES[extension];
    await this.s3.uploadFile(file.buffer, file_key, mime_type);
    try {
      return await this.globalPrisma.official_reference_documents.create({
        data: {
          title: dto.title,
          source: dto.source,
          year: dto.year,
          valid_from: dto.valid_from ? toDate(dto.valid_from) : null,
          valid_until: dto.valid_until ? toDate(dto.valid_until) : null,
          file_key,
          file_name: readableFileName(file.originalname),
          mime_type,
          size_bytes: file.size,
          uploaded_by: user_id,
        },
        omit: { file_key: true },
      });
    } catch (error) {
      // Sin fila nadie puede encontrar el archivo recién subido.
      await this.s3.deleteFile(file_key).catch(() => undefined);
      throw error;
    }
  }

  async update(id: number, dto: UpdateReferenceDocumentDto) {
    const current = await this.findOne(id);
    const iso = (value: Date | null) => value?.toISOString().slice(0, 10);
    this.assertValidity(
      dto.valid_from === undefined ? iso(current.valid_from) : dto.valid_from,
      dto.valid_until === undefined ? iso(current.valid_until) : dto.valid_until,
    );
    const { valid_from, valid_until, ...rest } = dto;
    return this.globalPrisma.official_reference_documents.update({
      where: { id },
      data: {
        ...rest,
        ...(valid_from !== undefined
          ? { valid_from: valid_from ? toDate(valid_from) : null }
          : {}),
        ...(valid_until !== undefined
          ? { valid_until: valid_until ? toDate(valid_until) : null }
          : {}),
        updated_at: new Date(),
      },
      omit: { file_key: true },
    });
  }

  /** Se archiva: deja de verse, pero el archivo se conserva. */
  async archive(id: number) {
    await this.findOne(id);
    await this.globalPrisma.official_reference_documents.update({
      where: { id },
      data: { archived_at: new Date(), is_published: false },
    });
    return { id };
  }

  async getDownload(id: number) {
    const document = await this.findOne(id);
    return {
      file_name: document.file_name,
      url: await this.s3.getPresignedUrl(document.file_key, DOWNLOAD_SECONDS, {
        downloadName: document.file_name,
      }),
    };
  }

  private async findOne(id: number) {
    const document =
      await this.globalPrisma.official_reference_documents.findFirst({
        where: { id, archived_at: null },
      });
    if (!document) {
      throw new VendixHttpException(ErrorCodes.OFFICIAL_DOCUMENT_NOT_FOUND);
    }
    return document;
  }

  private assertValidity(from?: string | null, until?: string | null): void {
    if (from && until && until < from) {
      throw new VendixHttpException(
        ErrorCodes.OFFICIAL_FISCAL_INVALID,
        'La vigencia termina antes de empezar.',
      );
    }
  }
}
