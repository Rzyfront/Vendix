import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../testing/destructive-e2e.guard';
import { IMAGE_REFERENCE_COLUMNS, UNSAVED_IMAGE_DAYS, UnsavedImagesService } from './unsaved-images.service';

/**
 * Como dueño de tienda, quiero que se limpien solo las fotos que nunca guardé,
 * para no perder una foto en uso.
 *
 * Un doble no prueba la consulta que decide qué se borra: aquí corre en Postgres
 * sobre todas las columnas de la lista.
 */
describeDestructiveE2E('Limpieza de fotos sin guardar contra Postgres real', () => {
  jest.setTimeout(60_000);
  const prisma = new GlobalPrismaService();
  const run = Date.now();
  const folder = `organizations/acme-1/stores/centro-94/products/${run}`;
  const s3 = { deleteFile: jest.fn(async (_key: string) => undefined) };
  const service = new UnsavedImagesService(prisma, s3 as any, { get: () => undefined } as any);
  const old = new Date(run - (UNSAVED_IMAGE_DAYS + 1) * 24 * 60 * 60 * 1000);
  let organizationId: number;

  /** Enlace firmado por la librería de AWS, sin conexión: codifica a su manera. */
  const presign = (Key: string) =>
    getSignedUrl(
      new S3Client({ region: 'us-east-1', credentials: { accessKeyId: 'x', secretAccessKey: 'x' } }),
      new GetObjectCommand({ Bucket: 'b', Key }),
    );

  const note = (source_key: string, created_at = old) =>
    prisma.unsaved_image_uploads.create({ data: { source_key, created_at } });

  beforeAll(async () => {
    assertDisposableDatabase();
    await prisma.$connect();
  });

  afterEach(async () => {
    s3.deleteFile.mockClear();
    await prisma.unsaved_image_uploads.deleteMany({ where: { source_key: { startsWith: folder } } });
  });

  afterAll(async () => {
    if (organizationId) await prisma.organizations.delete({ where: { id: organizationId } });
    await prisma.$disconnect();
  });

  it('recorre todas las columnas y borra solo la que nadie usa', async () => {
    const inText = `${folder}-logo.webp`;
    const inJson = `${folder}-piña config.webp`;
    const signedByAws = `${folder}-combo (2) pan & queso, l'uva.webp`;
    const loose = `${folder}-suelta.webp`;
    const recent = `${folder}-reciente.webp`;
    const organization = await prisma.organizations.create({
      data: {
        name: `Fotos ${run}`,
        slug: `fotos-${run}`,
        email: `fotos-${run}@example.com`,
        logo_url: inText,
      },
    });
    organizationId = organization.id;
    // Un enlace firmado dentro de un JSON: la ruta va codificada.
    await prisma.platform_settings.create({
      data: { key: `fotos-${run}`, value: {
          fotos: [
            { url: `https://b.s3.amazonaws.com/${encodeURI(inJson)}?X-Amz=1` },
            { url: await presign(signedByAws) },
          ],
        } },
    });
    for (const key of [inText, inJson, signedByAws, loose]) await note(key);
    await note(recent, new Date(run));

    const queries = jest.spyOn(prisma, '$queryRaw');
    try {
      expect(await service.cleanup(run)).toEqual({ kept: 3, removed: 1 });
      // Ninguna columna de la lista da error de SQL.
      expect(queries).toHaveBeenCalledTimes(IMAGE_REFERENCE_COLUMNS.length);
    } finally {
      queries.mockRestore();
      await prisma.platform_settings.deleteMany({ where: { key: `fotos-${run}` } });
    }
    expect(s3.deleteFile.mock.calls.map(([key]) => key)).toEqual([
      loose.replace(/[^/]+$/, 'thumb_$&'),
      loose,
    ]);
    const left = await prisma.unsaved_image_uploads.findMany({ where: { source_key: { startsWith: folder } } });
    expect(left.map((row) => row.source_key)).toEqual([recent]);
  });
});
