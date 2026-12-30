import { createHash } from 'crypto';
import { ConfigService } from '@nestjs/config';
import { S3Service } from '../../../../common/services/s3.service';
import { S3PathHelper } from '../../../../common/helpers/s3-path.helper';
import {
  RequestContext,
  RequestContextService,
} from '@common/context/request-context.service';
import { VendixHttpException } from '../../../../common/errors';
import { VexiAttachmentsService } from '../../vexi/vexi-attachments.service';
import { IMPORT_LIMITS } from '../contracts/import-decisions';
import { useImportScope } from '../contracts/testing/import-scope.testing';
import {
  IMPORT_UPLOAD_URL_TTL_SECONDS,
  ImportIngestService,
  ImportIngestTarget,
  importRunPrefix,
  importUploadMethod,
} from './import-ingest.service';
import { InMemoryS3Double } from './testing/in-memory-s3.double';

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const MB = 1024 * 1024;

const TARGET: ImportIngestTarget = {
  organization_id: 10,
  store_id: 20,
  public_id: '0b7f8c1e-2a8f-4a6e-9a43-6d5d3c8f9e10',
};
const PREFIX = `imports/10/20/${TARGET.public_id}/`;

const CONTEXT: RequestContext = {
  user_id: 5,
  organization_id: 10,
  store_id: 20,
  roles: ['owner'],
  permissions: [],
  is_super_admin: false,
  is_owner: true,
};

interface AttachmentRow {
  id: number;
  store_id: number;
  user_id: number;
  s3_key: string;
  mime_type: string;
  size_bytes: number;
  original_name: string;
  stored_file_id: number | null;
}

/**
 * Stand-in for `StorePrismaService.ai_attachments`: rows of another store do
 * not resolve (the scoped delegate) and the access filter of
 * `attachmentAccessWhere` (same user) is honoured.
 */
function fakePrisma(rows: AttachmentRow[]) {
  return {
    ai_attachments: {
      findFirst: jest.fn(async ({ where }: { where: { AND: Record<string, unknown>[] } }) => {
        const ctx = RequestContextService.getContext();
        const [idClause, access] = where.AND as [{ id: number }, { user_id?: number; id?: number }];
        const row = rows.find(
          (r) =>
            r.id === idClause.id &&
            r.store_id === ctx?.store_id &&
            (access.user_id === undefined || r.user_id === access.user_id) &&
            access.id !== -1,
        );
        if (!row) return null;
        const { store_id: _s, user_id: _u, ...selected } = row;
        return selected;
      }),
    },
  };
}

function setup(rows: AttachmentRow[] = [], versioned = true) {
  const env: Record<string, string> = {
    AWS_REGION: 'us-east-1',
    AWS_ACCESS_KEY_ID: 'AKIATESTKEY',
    AWS_SECRET_ACCESS_KEY: 'test-secret',
    AWS_S3_BUCKET: 'test-bucket',
  };
  const s3 = new S3Service({ get: (k: string) => env[k] } as unknown as ConfigService, new S3PathHelper());
  const bucket = new InMemoryS3Double({ versioned });
  bucket.installOn(s3);
  const attachments = new VexiAttachmentsService(fakePrisma(rows) as never, s3);
  const service = new ImportIngestService(s3, attachments);
  return { s3, bucket, service, attachments };
}

const inContext = <T>(fn: () => Promise<T>, ctx: RequestContext = CONTEXT) =>
  RequestContextService.runIsolated(ctx, fn);

async function expectVendix(promise: Promise<unknown>, code: string, status: number) {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(VendixHttpException);
    expect((error as VendixHttpException).getStatus()).toBe(status);
    expect((error as VendixHttpException).getResponse()).toEqual(
      expect.objectContaining({ error_code: code }),
    );
    return (error as VendixHttpException).getResponse() as { message: string };
  }
  throw new Error(`expected ${code}`);
}

describe('ImportIngestService (u1-03 · §3.1 etapa 0, §11.2)', () => {
  // Storage of any class: PDF and photos open with O3.
  useImportScope();

  describe('key and upload method', () => {
    it('builds imports/<org>/<store>/<public_id>/<sha256>', () => {
      const { service } = setup();
      const hash = 'b'.repeat(64);
      expect(importRunPrefix(TARGET)).toBe(PREFIX);
      expect(service.sourceKey(TARGET, hash)).toBe(`${PREFIX}${hash}`);
    });

    it.each([
      ['uppercase', 'B'.repeat(64)],
      ['short', 'b'.repeat(63)],
      ['long', 'b'.repeat(65)],
      ['traversal', `../${'b'.repeat(61)}`],
      ['non-hex', 'g'.repeat(64)],
    ])('rejects a %s sha256 with 422 IMPORT_SOURCE_HASH_INVALID', async (_label, hash) => {
      const { service } = setup();
      await expectVendix(
        Promise.resolve().then(() => service.sourceKey(TARGET, hash)),
        'IMPORT_SOURCE_HASH_INVALID',
        422,
      );
    });

    it('up to 5 MB goes multipart to the backend, above by presigned PUT', () => {
      expect(importUploadMethod(IMPORT_LIMITS.presignedUploadAboveBytes)).toBe('multipart');
      expect(importUploadMethod(IMPORT_LIMITS.presignedUploadAboveBytes + 1)).toBe('presigned_put');
    });
  });

  describe('presignUpload', () => {
    it('signs a 10-minute PUT under the run prefix with AES256, length and type', async () => {
      const { service } = setup();
      const before = Date.now();
      const res = await inContext(() =>
        service.presignUpload(TARGET, {
          file_name: 'facturas-escaneadas.pdf',
          size_bytes: 30 * MB,
          mime: 'application/pdf',
          sha256: 'c'.repeat(64),
        }),
      );
      expect(IMPORT_UPLOAD_URL_TTL_SECONDS).toBe(600);
      expect(res.s3_key).toBe(`${PREFIX}${'c'.repeat(64)}`);
      const url = new URL(res.upload_url);
      expect(url.pathname).toContain(res.s3_key);
      expect(url.searchParams.get('X-Amz-Expires')).toBe('600');
      expect(url.searchParams.get('X-Amz-SignedHeaders')!.split(';')).toEqual(
        expect.arrayContaining(['content-length', 'content-type', 'x-amz-server-side-encryption']),
      );
      expect(res.headers).toEqual({
        'Content-Type': 'application/pdf',
        'Content-Length': String(30 * MB),
        'x-amz-server-side-encryption': 'AES256',
      });
      const expires = Date.parse(res.expires_at);
      expect(expires).toBeGreaterThanOrEqual(before + 600_000);
      expect(expires).toBeLessThanOrEqual(Date.now() + 600_000);
    });

    it('rejects a malformed sha256 BEFORE signing anything', async () => {
      const { service, s3 } = setup();
      const sign = jest.spyOn(s3, 'getPresignedPutUrl');
      await expectVendix(
        inContext(() =>
          service.presignUpload(TARGET, { file_name: 'a.csv', size_bytes: 6 * MB, mime: 'text/csv', sha256: 'XYZ' }),
        ),
        'IMPORT_SOURCE_HASH_INVALID',
        422,
      );
      expect(sign).not.toHaveBeenCalled();
    });

    describe('con las migraciones grandes encendidas (u6-12)', () => {
      useImportScope({ large_files: true });
      const ask = (file_name: string, size_bytes: number, mime = 'text/csv') => {
        const { service } = setup();
        return inContext(() => service.presignUpload(TARGET, { file_name, size_bytes, mime, sha256: 'c'.repeat(64) }));
      };
      it('un CSV de 500 MB y un Excel de 200 MB se suben; un byte más, no; una foto sigue con su tope', async () => {
        const xlsx = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
        await expect(ask('ventas.csv', 500 * MB)).resolves.toBeDefined();
        await expect(ask('libro.xlsx', 200 * MB, xlsx)).resolves.toBeDefined();
        await expectVendix(ask('ventas.csv', 500 * MB + 1), 'DOCUMENT_TOO_LARGE', 413);
        await expectVendix(ask('libro.xlsx', 200 * MB + 1, xlsx), 'DOCUMENT_TOO_LARGE', 413);
        await expectVendix(ask('foto.jpg', 16 * MB, 'image/jpeg'), 'DOCUMENT_TOO_LARGE', 413);
      });
    });

    it('rejects a size over the cap of the declared type and an invalid type', async () => {
      const { service, s3 } = setup();
      const sign = jest.spyOn(s3, 'getPresignedPutUrl');
      const tooBig = await expectVendix(
        inContext(() =>
          service.presignUpload(TARGET, {
            file_name: 'foto.jpg',
            size_bytes: IMPORT_LIMITS.maxBytesByFormat.image + 1,
            mime: 'image/jpeg',
            sha256: 'c'.repeat(64),
          }),
        ),
        'DOCUMENT_TOO_LARGE',
        413,
      );
      expect(tooBig.message).toContain('15 MB');
      // A 30 MB spreadsheet is over its 25 MB cap (§12.1): only PDF/ZIP reach 30 MB.
      const sheet = await expectVendix(
        inContext(() =>
          service.presignUpload(TARGET, {
            file_name: 'inventario.xlsx',
            size_bytes: 30 * MB,
            mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            sha256: 'c'.repeat(64),
          }),
        ),
        'DOCUMENT_TOO_LARGE',
        413,
      );
      expect(sheet.message).toContain('25 MB');
      await expectVendix(
        inContext(() =>
          service.presignUpload(TARGET, {
            file_name: 'a.csv',
            size_bytes: 6 * MB,
            mime: 'text/csv\r\nx-amz-acl: public-read',
            sha256: 'c'.repeat(64),
          }),
        ),
        'SYS_VALIDATION_001',
        422,
      );
      expect(sign).not.toHaveBeenCalled();
    });

    it('refuses a run of another store than the caller (404, nothing signed)', async () => {
      const { service, s3 } = setup();
      const sign = jest.spyOn(s3, 'getPresignedPutUrl');
      await expectVendix(
        inContext(() =>
          service.presignUpload(
            { ...TARGET, store_id: 21 },
            { file_name: 'a.csv', size_bytes: 6 * MB, mime: 'text/csv', sha256: 'c'.repeat(64) },
          ),
        ),
        'IMPORT_RUN_NOT_FOUND',
        404,
      );
      await expectVendix(
        RequestContextService.runIsolated({ is_super_admin: false, is_owner: false }, () =>
          service.presignUpload(TARGET, {
            file_name: 'a.csv',
            size_bytes: 6 * MB,
            mime: 'text/csv',
            sha256: 'c'.repeat(64),
          }),
        ),
        'IMPORT_RUN_NOT_FOUND',
        404,
      );
      expect(sign).not.toHaveBeenCalled();
    });
  });

  describe('acceptance · 30 MB by signed URL, stored with AES256, altered sha256 rejected', () => {
    it('a 30 MB file PUT to the signed URL verifies: AES256, version and sha256 recomputed by hashObject', async () => {
      const { service, s3, bucket } = setup();
      const file = Buffer.alloc(30 * MB, 7);
      const hash = sha(file);
      const signed = await inContext(() =>
        service.presignUpload(TARGET, { file_name: 'compras.pdf', size_bytes: file.length, mime: 'application/pdf', sha256: hash }),
      );
      bucket.presignedPut(signed.s3_key, signed.headers, file);

      const hashSpy = jest.spyOn(s3, 'hashObject');
      const verified = await inContext(() =>
        service.verifyStoredSource(TARGET, { s3_key: signed.s3_key, sha256: hash, size_bytes: file.length }),
      );
      expect(verified).toEqual({
        s3_key: `${PREFIX}${hash}`,
        sha256: hash,
        size_bytes: file.length,
        s3_version_id: 'v1',
        server_side_encryption: 'AES256',
        content_type: 'application/pdf',
      });
      expect(hashSpy).toHaveBeenCalledWith(signed.s3_key, 'v1');
      expect(bucket.versionsOf(signed.s3_key)[0].sse).toBe('AES256');
    });

    it('bytes that do not match the announced sha256 are rejected with a clear error', async () => {
      const { service, bucket } = setup();
      const announced = Buffer.alloc(30 * MB, 7);
      const altered = Buffer.from(announced);
      altered[123] = 8;
      const hash = sha(announced);
      const signed = await inContext(() =>
        service.presignUpload(TARGET, { file_name: 'compras.pdf', size_bytes: announced.length, mime: 'application/pdf', sha256: hash }),
      );
      bucket.presignedPut(signed.s3_key, signed.headers, altered);

      const res = await expectVendix(
        inContext(() => service.verifyStoredSource(TARGET, { s3_key: signed.s3_key, sha256: hash })),
        'IMPORT_SOURCE_HASH_INVALID',
        422,
      );
      expect(res.message).toBe(
        'El archivo subido no coincide con el anunciado (su huella sha256 es distinta). Súbelo de nuevo.',
      );
    });

    it('a PUT of another size fails the signature (S3 refuses it)', async () => {
      const { service, bucket } = setup();
      const hash = 'd'.repeat(64);
      const signed = await inContext(() =>
        service.presignUpload(TARGET, { file_name: 'a.csv', size_bytes: 6 * MB, mime: 'text/csv', sha256: hash }),
      );
      expect(() => bucket.presignedPut(signed.s3_key, signed.headers, Buffer.alloc(7 * MB))).toThrow(
        'SignatureDoesNotMatch',
      );
    });
  });

  describe('verifyStoredSource', () => {
    it('a key of another store or run is refused without touching S3', async () => {
      const { service, s3 } = setup();
      const head = jest.spyOn(s3, 'headObjectMeta');
      const hash = 'e'.repeat(64);
      for (const key of [
        `imports/10/21/${TARGET.public_id}/${hash}`,
        `imports/10/20/11111111-2222-4333-8444-555555555555/${hash}`,
        `ai-attachments/20/${hash}`,
        `imports/10/20/${TARGET.public_id}/${'f'.repeat(64)}`,
      ]) {
        await expectVendix(
          inContext(() => service.verifyStoredSource(TARGET, { s3_key: key, sha256: hash })),
          'IMPORT_SOURCE_NOT_FOUND',
          404,
        );
      }
      expect(head).not.toHaveBeenCalled();
    });

    it('a source not uploaded yet answers IMPORT_SOURCE_NOT_FOUND', async () => {
      const { service } = setup();
      const hash = 'e'.repeat(64);
      await expectVendix(
        inContext(() => service.verifyStoredSource(TARGET, { s3_key: `${PREFIX}${hash}`, sha256: hash })),
        'IMPORT_SOURCE_NOT_FOUND',
        404,
      );
    });

    it('an object stored without AES256 is rejected', async () => {
      const { service, bucket } = setup();
      const file = Buffer.from('a,b\n');
      const key = `${PREFIX}${sha(file)}`;
      bucket.seed(key, file, 'text/csv'); // no encryption recorded
      await expectVendix(
        inContext(() => service.verifyStoredSource(TARGET, { s3_key: key, sha256: sha(file) })),
        'IMPORT_SOURCE_HASH_INVALID',
        422,
      );
    });

    it('a size different from the announced one is rejected before hashing', async () => {
      const { service, s3 } = setup();
      const file = Buffer.from('a,b\n1,2\n');
      const stored = await inContext(() => service.storeSmallSource(TARGET, { buffer: file, mime: 'text/csv' }));
      const hashSpy = jest.spyOn(s3, 'hashObject');
      await expectVendix(
        inContext(() =>
          service.verifyStoredSource(TARGET, { s3_key: stored.s3_key, sha256: stored.sha256, size_bytes: file.length + 1 }),
        ),
        'IMPORT_SOURCE_HASH_INVALID',
        422,
      );
      expect(hashSpy).not.toHaveBeenCalled();
    });
  });

  describe('storeSmallSource (multipart path, ≤ 5 MB)', () => {
    it('stores under the run prefix with AES256 and the sha256 of the bytes', async () => {
      const { service, bucket } = setup();
      const file = Buffer.from('sku,nombre\nA1,Café\n');
      const stored = await inContext(() =>
        service.storeSmallSource(TARGET, { buffer: file, mime: 'text/csv', sha256: sha(file) }),
      );
      expect(stored).toEqual({
        s3_key: `${PREFIX}${sha(file)}`,
        sha256: sha(file),
        size_bytes: file.length,
        s3_version_id: 'v1',
        server_side_encryption: 'AES256',
      });
      expect(bucket.versionsOf(stored.s3_key)[0].sse).toBe('AES256');
      expect(bucket.writtenKeys).toEqual([stored.s3_key]);
    });

    it('rejects a declared sha256 that does not match the bytes and writes nothing', async () => {
      const { service, bucket } = setup();
      await expectVendix(
        inContext(() =>
          service.storeSmallSource(TARGET, { buffer: Buffer.from('x'), mime: 'text/plain', sha256: 'a'.repeat(64) }),
        ),
        'IMPORT_SOURCE_HASH_INVALID',
        422,
      );
      expect(bucket.writtenKeys).toEqual([]);
    });

    it('refuses more than 5 MB (that size goes by presigned PUT) and an empty file', async () => {
      const { service, bucket } = setup();
      await expectVendix(
        inContext(() =>
          service.storeSmallSource(TARGET, {
            buffer: Buffer.alloc(IMPORT_LIMITS.presignedUploadAboveBytes + 1),
            mime: 'text/csv',
          }),
        ),
        'DOCUMENT_TOO_LARGE',
        413,
      );
      await expectVendix(
        inContext(() => service.storeSmallSource(TARGET, { buffer: Buffer.alloc(0), mime: 'text/csv' })),
        'SYS_VALIDATION_001',
        422,
      );
      expect(bucket.writtenKeys).toEqual([]);
    });
  });

  describe('copyVexAttachment', () => {
    const pdf = Buffer.from('%PDF-1.7 factura proveedor');
    const ROWS: AttachmentRow[] = [
      {
        id: 41,
        store_id: 20,
        user_id: 5,
        s3_key: 'organizations/10/stores/20/ai-attachments/2026/12/factura.pdf',
        mime_type: 'application/pdf',
        size_bytes: pdf.length,
        original_name: 'factura.pdf',
        stored_file_id: null,
      },
      {
        id: 77,
        store_id: 99,
        user_id: 5,
        s3_key: 'organizations/10/stores/99/ai-attachments/2026/12/ajeno.pdf',
        mime_type: 'application/pdf',
        size_bytes: pdf.length,
        original_name: 'ajeno.pdf',
        stored_file_id: null,
      },
    ];

    it('copies the attachment through VexiAttachmentsService; no object is left outside the run prefix', async () => {
      const { service, bucket, attachments } = setup(ROWS);
      bucket.seed(ROWS[0].s3_key, pdf, 'application/pdf');
      bucket.writtenKeys.length = 0;
      const access = jest.spyOn(attachments, 'findAttachmentForAgent');

      const copied = await inContext(() => service.copyVexAttachment(TARGET, 'att_41'));

      expect(access).toHaveBeenCalledWith(41);
      expect(copied).toEqual({
        s3_key: `${PREFIX}${sha(pdf)}`,
        sha256: sha(pdf),
        size_bytes: pdf.length,
        s3_version_id: 'v2',
        server_side_encryption: 'AES256',
        mime: 'application/pdf',
        original_name: 'factura.pdf',
        origin_ref: 'vex_attachment:41',
      });
      expect(bucket.writtenKeys.length).toBeGreaterThan(0);
      expect(bucket.writtenKeys.every((k) => k.startsWith(PREFIX))).toBe(true);
      expect(bucket.versionsOf(copied.s3_key)[0].sse).toBe('AES256');
      // The chat attachment itself is untouched (D5/SP22 decide its fate later).
      expect(bucket.liveKeys()).toEqual(expect.arrayContaining([ROWS[0].s3_key, copied.s3_key]));
      // Never through the ai-scans staging of the shared ingest.
      expect(bucket.writtenKeys.some((k) => k.includes('ai-scans/'))).toBe(false);
    });

    it('accepts a bare numeric id like the rest of the attachment tools', async () => {
      const { service, bucket } = setup(ROWS);
      bucket.seed(ROWS[0].s3_key, pdf, 'application/pdf');
      await expect(inContext(() => service.copyVexAttachment(TARGET, '41'))).resolves.toEqual(
        expect.objectContaining({ origin_ref: 'vex_attachment:41' }),
      );
    });

    it('an attachment of another store answers 404 IMPORT_ATTACHMENT_NOT_FOUND and copies nothing', async () => {
      const { service, bucket } = setup(ROWS);
      bucket.seed(ROWS[1].s3_key, pdf, 'application/pdf');
      bucket.writtenKeys.length = 0;
      await expectVendix(
        inContext(() => service.copyVexAttachment(TARGET, 'att_77')),
        'IMPORT_ATTACHMENT_NOT_FOUND',
        404,
      );
      expect(bucket.writtenKeys).toEqual([]);
    });

    it('an attachment of another person, a missing one or a malformed handle answers 404', async () => {
      const { service, bucket } = setup(ROWS);
      bucket.seed(ROWS[0].s3_key, pdf, 'application/pdf');
      bucket.writtenKeys.length = 0;
      for (const [handle, ctx] of [
        ['att_41', { ...CONTEXT, user_id: 6 }],
        ['att_999', CONTEXT],
        ['att_x', CONTEXT],
        ['', CONTEXT],
      ] as const) {
        await expectVendix(
          inContext(() => service.copyVexAttachment(TARGET, handle), ctx),
          'IMPORT_ATTACHMENT_NOT_FOUND',
          404,
        );
      }
      expect(bucket.writtenKeys).toEqual([]);
    });

    it('refuses a run of another store than the caller before reading the attachment', async () => {
      const { service, attachments } = setup(ROWS);
      const access = jest.spyOn(attachments, 'findAttachmentForAgent');
      await expectVendix(
        inContext(() => service.copyVexAttachment({ ...TARGET, store_id: 99 }, 'att_77')),
        'IMPORT_RUN_NOT_FOUND',
        404,
      );
      expect(access).not.toHaveBeenCalled();
    });
  });
});

describe('ImportIngestService · formatos encendidos en B1 (§16.1)', () => {
  const PROSE = Buffer.from('Hola, te mando la lista de clientes que me pediste ayer en la tarde.\nGracias', 'utf8');
  const TABLE = Buffer.from('Nombre\tTeléfono\nAna\t3001234567\nLuis\t3109876543\n', 'utf8');
  const PDF = Buffer.from('%PDF-1.7 factura proveedor');

  async function refused(promise: Promise<unknown>, reason: string, message: RegExp) {
    const body = (await expectVendix(promise, 'DOCUMENT_TYPE_NOT_ALLOWED', 415)) as { message: string; details?: unknown };
    expect(body.message).toMatch(message);
    expect(body.details).toEqual({ reason });
  }

  it.each([
    ['compras.pdf', 'application/pdf', /Todavía no leemos PDF\. Expórtalo a Excel o CSV y súbelo/],
    // The type gives it away when the name does not.
    ['compras.csv', 'application/pdf', /no leemos PDF/],
    ['foto.jpg', 'image/jpeg', /no leemos fotos/],
    ['todo.zip', 'application/zip', /no leemos archivos ZIP/],
    ['contrato.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', /no leemos documentos de Word/],
    ['base.accdb', 'application/octet-stream', /no leemos este tipo de archivo/],
  ])('upload-url: %s (%s) → 415 y nada firmado', async (file_name, mime, message) => {
    const { service, s3 } = setup();
    const sign = jest.spyOn(s3, 'getPresignedPutUrl');
    await refused(
      inContext(() => service.presignUpload(TARGET, { file_name, size_bytes: 6 * MB, mime, sha256: 'c'.repeat(64) })),
      'format_off',
      message,
    );
    expect(sign).not.toHaveBeenCalled();
  });

  it('sources: un PDF con nombre de CSV y un párrafo pegado se rechazan por sus bytes, sin guardar nada', async () => {
    const { service, bucket } = setup();
    await refused(
      inContext(() => service.storeSmallSource(TARGET, { buffer: PDF, mime: 'text/csv', file_name: 'compras.csv' })),
      'format_off',
      /no leemos PDF/,
    );
    await refused(
      inContext(() => service.storeSmallSource(TARGET, { buffer: PROSE, mime: 'text/plain', file_name: 'texto-pegado.txt' })),
      'text_without_columns',
      /^Pega una tabla con columnas, por ejemplo copiada de Excel/,
    );
    expect(bucket.writtenKeys).toEqual([]);
  });

  it('sources: la tabla pegada con columnas sí se guarda', async () => {
    const { service, bucket } = setup();
    await inContext(() => service.storeSmallSource(TARGET, { buffer: TABLE, mime: 'text/plain', file_name: 'texto-pegado.txt' }));
    expect(bucket.writtenKeys).toHaveLength(1);
  });

  it('vex-attachment: el PDF y la nota del chat se rechazan sin copiarlos; el CSV se copia', async () => {
    const row = (id: number, original_name: string, mime_type: string): AttachmentRow => ({
      id,
      store_id: 20,
      user_id: 5,
      s3_key: `organizations/10/stores/20/ai-attachments/2026/12/${id}`,
      mime_type,
      size_bytes: 10,
      original_name,
      stored_file_id: null,
    });
    const rows = [row(1, 'factura.pdf', 'application/pdf'), row(2, 'nota.txt', 'text/plain'), row(3, 'clientes.csv', 'text/csv')];
    const { service, bucket } = setup(rows);
    [PDF, PROSE, TABLE].forEach((bytes, i) => bucket.seed(rows[i].s3_key, bytes, rows[i].mime_type));
    bucket.writtenKeys.length = 0;
    await refused(inContext(() => service.copyVexAttachment(TARGET, 'att_1')), 'format_off', /no leemos PDF/);
    await refused(inContext(() => service.copyVexAttachment(TARGET, 'att_2')), 'text_without_columns', /tabla con columnas/);
    expect(bucket.writtenKeys).toEqual([]);
    await inContext(() => service.copyVexAttachment(TARGET, 'att_3'));
    expect(bucket.writtenKeys.length).toBeGreaterThan(0);
  });
});
