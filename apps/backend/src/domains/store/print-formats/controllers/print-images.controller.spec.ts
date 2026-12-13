import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { NextFunction, Request, Response } from 'express';
import * as request from 'supertest';
import { RequestContextService } from '@common/context/request-context.service';
import { ResponseService } from '@common/responses/response.service';
import { PrintImagesController } from './print-images.controller';
import { PrintImagesService } from '../services/print-images.service';
import { PRINT_IMAGE_MAX_BYTES } from '../lib/print-image';
import {
  OTHER_STORE,
  STORE,
  buildPrintImagesHarness,
  galleryRow,
  imageSection,
} from '../services/__tests__/print-images.fixture';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const sharp: typeof import('sharp').default = require('sharp');

/**
 * QUI-1200 P4 (S4) · API de imágenes de impresión, por HTTP y con el guard de
 * permisos real.
 *
 * Como administrador de plantillas de una tienda (sin permisos de Apps),
 * quiero subir, listar, renombrar y eliminar imágenes desde el editor de
 * formatos de impresión, para usarlas en mis tickets y documentos; y quien
 * solo puede ver plantillas no debe poder subir ni borrar.
 *
 * Pasos en pantalla: con un rol «Ver plantillas» abre la galería (se lista) y
 * pulsa «Subir imagen» (ves que no tienes permiso); con «Gestionar plantillas»
 * sube `firma.png` (aparece en la galería) e intenta borrar una imagen que usa
 * el Ticket de venta POS (ves la lista de formatos que la usan).
 */
const BASE = '/store/templates/print/images';

function permissions(names: string[]) {
  return names.map((name) => ({ name, status: 'active', path: '', method: '' }));
}

describe('PrintImagesController — HTTP (QUI-1200 P4)', () => {
  let app: INestApplication;
  let harness: ReturnType<typeof buildPrintImagesHarness>;
  let granted: string[];

  beforeEach(async () => {
    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(STORE);
    granted = ['store:templates:manage'];
    harness = buildPrintImagesHarness({
      media: [
        galleryRow({ id: 1, alt: 'Firma' }),
        galleryRow({ id: 2, alt: 'Sello' }),
        galleryRow({ id: 3, store_id: OTHER_STORE, alt: 'Ajena' }),
      ],
      configs: [{ store_id: STORE, format_type: 'pos_sale_ticket', overrides: { sections: [imageSection(1)] } }],
    });
    const moduleRef = await Test.createTestingModule({
      controllers: [PrintImagesController],
      providers: [ResponseService, { provide: PrintImagesService, useValue: harness.service }],
    }).compile();
    app = moduleRef.createNestApplication();
    app.use((req: Request & { user?: unknown }, _res: Response, next: NextFunction) => {
      req.user = { id: 5, roles: ['manager'], permissions: permissions(granted) };
      next();
    });
    app.useGlobalPipes(
      new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }),
    );
    await app.init();
  });

  afterEach(async () => {
    await app.close();
    jest.restoreAllMocks();
  });

  const pngBytes = () =>
    sharp({ create: { width: 300, height: 100, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 1 } } })
      .png()
      .toBuffer();

  describe('permisos', () => {
    it.each([
      ['store:templates:read'],
      ['store:settings:read'],
      ['store:templates:manage'],
      ['store:settings:update'],
    ])('lista con %s', async (permission) => {
      granted = [permission];
      const res = await request(app.getHttpServer()).get(BASE).expect(200);
      expect(res.body.data.data.map((item: { id: number }) => item.id)).toEqual([2, 1]);
    });

    it('sin permisos de plantillas (solo Apps) responde 403', async () => {
      granted = ['store:apps:manage'];
      await request(app.getHttpServer()).get(BASE).expect(403);
    });

    it('quien solo ve plantillas no puede subir, renombrar ni borrar', async () => {
      granted = ['store:templates:read', 'store:settings:read'];
      const server = app.getHttpServer();
      await request(server).post(BASE).attach('file', await pngBytes(), { filename: 'firma.png', contentType: 'image/png' }).expect(403);
      await request(server).patch(`${BASE}/2`).send({ alt: 'Sello' }).expect(403);
      await request(server).delete(`${BASE}/2`).expect(403);
      expect(harness.appMedia.uploadPreparedImage).not.toHaveBeenCalled();
      expect(harness.appMedia.updateAlt).not.toHaveBeenCalled();
      expect(harness.appMedia.remove).not.toHaveBeenCalled();
    });
  });

  describe('subir', () => {
    it('sube un PNG y responde 201 con la imagen y su URL firmada', async () => {
      const res = await request(app.getHttpServer())
        .post(BASE)
        .attach('file', await pngBytes(), { filename: 'firma.png', contentType: 'image/png' })
        .expect(201);
      expect(res.body.data).toMatchObject({ id: 99, width: 300, height: 100, in_use: [] });
      expect(res.body.data.url).toMatch(/^https:\/\/signed\.test\//);
    });

    it('rechaza con 415 un archivo de texto disfrazado de PNG', async () => {
      const res = await request(app.getHttpServer())
        .post(BASE)
        .attach('file', Buffer.from('<svg onload="alert(1)"/>'), { filename: 'firma.png', contentType: 'image/png' })
        .expect(415);
      expect(JSON.stringify(res.body)).toContain('PRINT_IMAGE_INVALID_001');
      expect(harness.appMedia.uploadPreparedImage).not.toHaveBeenCalled();
    });

    it('rechaza con 415 un SVG', async () => {
      await request(app.getHttpServer())
        .post(BASE)
        .attach('file', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), {
          filename: 'logo.svg',
          contentType: 'image/svg+xml',
        })
        .expect(415);
    });

    it('rechaza con 413 un archivo de más de 5 MB', async () => {
      const big = Buffer.concat([await pngBytes(), Buffer.alloc(PRINT_IMAGE_MAX_BYTES)]);
      const res = await request(app.getHttpServer())
        .post(BASE)
        .attach('file', big, { filename: 'enorme.png', contentType: 'image/png' })
        .expect(413);
      expect(JSON.stringify(res.body)).toContain('PRINT_IMAGE_TOO_LARGE_001');
      expect(harness.appMedia.uploadPreparedImage).not.toHaveBeenCalled();
    });

    it('un archivo muy grande (más de 10 MB) responde 413 con el mismo mensaje legible, no el de Multer (r2 N6)', async () => {
      const huge = Buffer.concat([await pngBytes(), Buffer.alloc(PRINT_IMAGE_MAX_BYTES * 2 + 1024)]);
      const res = await request(app.getHttpServer())
        .post(BASE)
        .attach('file', huge, { filename: 'enorme.png', contentType: 'image/png' })
        .expect(413);
      expect(JSON.stringify(res.body)).toContain('PRINT_IMAGE_TOO_LARGE_001');
      expect(JSON.stringify(res.body)).not.toContain('File too large');
      expect(harness.appMedia.uploadPreparedImage).not.toHaveBeenCalled();
    });
  });

  describe('renombrar y borrar', () => {
    it('renombra una imagen propia y valida el largo del texto alternativo', async () => {
      const server = app.getHttpServer();
      const res = await request(server).patch(`${BASE}/2`).send({ alt: 'Sello de la tienda' }).expect(200);
      expect(res.body.data).toMatchObject({ id: 2, alt: 'Sello de la tienda' });
      await request(server).patch(`${BASE}/2`).send({ alt: 'x'.repeat(121) }).expect(400);
    });

    it('la imagen de otra tienda responde 404 al renombrarla o borrarla', async () => {
      const server = app.getHttpServer();
      await request(server).patch(`${BASE}/3`).send({ alt: 'Mía' }).expect(404);
      await request(server).delete(`${BASE}/3`).expect(404);
      expect(harness.appMedia.remove).not.toHaveBeenCalled();
    });

    it('borrar una imagen en uso responde 409 con los formatos que la usan', async () => {
      const res = await request(app.getHttpServer()).delete(`${BASE}/1`).expect(409);
      expect(JSON.stringify(res.body)).toContain('PRINT_IMAGE_IN_USE_001');
      expect(JSON.stringify(res.body)).toContain('Formato «Ticket de Venta POS»');
      expect(harness.appMedia.remove).not.toHaveBeenCalled();
    });

    it('borra una imagen sin usos', async () => {
      await request(app.getHttpServer()).delete(`${BASE}/2`).expect(200);
      expect(harness.appMedia.remove).toHaveBeenCalledWith(2);
    });
  });
});
