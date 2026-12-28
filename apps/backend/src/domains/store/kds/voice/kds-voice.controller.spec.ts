import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { ResponseService } from '@common/responses/response.service';
import { IndustryModuleGuard } from '../../../../common/guards/industry-module.guard';
import { PERMISSIONS_KEY } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { VexiSpeechCache } from '../../vexi/vexi-speech.cache';
import { VexiModule } from '../../vexi/vexi.module';
import { KdsController } from '../kds.controller';
import { KdsService } from '../kds.service';
import { KdsVoiceController } from './kds-voice.controller';
import { KdsVoiceModule } from './kds-voice.module';
import { KdsVoiceService } from './kds-voice.service';

describe('KdsVoiceController (QUI-1272)', () => {
  let app: INestApplication;
  const kds = { findOne: jest.fn() };

  beforeAll(async () => {
    const pass = { canActivate: () => true };
    const module = await Test.createTestingModule({
      // Mismo orden que en `StoreModule`: `GET store/kds/:id` se registra antes.
      controllers: [KdsController, KdsVoiceController],
      providers: [
        ResponseService,
        { provide: KdsService, useValue: kds },
        { provide: KdsVoiceService, useValue: { status: async () => ({ enabled: true, mode: 'device' }) } },
      ],
    })
      .overrideGuard(PermissionsGuard)
      .useValue(pass)
      .overrideGuard(IndustryModuleGuard)
      .useValue(pass)
      .compile();
    app = module.createNestApplication();
    await app.init();
  });

  afterAll(() => app.close());

  it('GET store/kds/voice/status responde el interruptor y la voz, y no cae en store/kds/:id', async () => {
    const response = await request(app.getHttpServer()).get('/store/kds/voice/status').expect(200);
    expect(response.body.data).toEqual({ enabled: true, mode: 'device' });
    expect(kds.findOne).not.toHaveBeenCalled();
  });

  it('exige el mismo permiso con el que se ve el tablero', () => {
    expect(Reflect.getMetadata(PERMISSIONS_KEY, KdsVoiceController.prototype.status)).toEqual([
      'store:kds:read',
    ]);
  });

  it('la caché de audios del KDS es una instancia aparte de la de Vexi', () => {
    expect(Reflect.getMetadata('providers', KdsVoiceModule)).toContain(VexiSpeechCache);
    expect(Reflect.getMetadata('imports', KdsVoiceModule)).not.toContain(VexiModule);
  });
});
