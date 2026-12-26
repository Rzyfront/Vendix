import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { Test, TestingModule } from '@nestjs/testing';
import { AppController } from './app.controller';
import { AppService } from './app.service';

describe('AppController', () => {
  let appController: AppController;

  beforeEach(async () => {
    const app: TestingModule = await Test.createTestingModule({
      controllers: [AppController],
      providers: [AppService],
    }).compile();

    appController = app.get<AppController>(AppController);
  });

  it('GET / devuelve la página de estado', () => {
    expect(appController.getHello()).toContain('Vendix Backend');
  });

  it('solo expone GET /', () => {
    const prototype = AppController.prototype as unknown as Record<
      string,
      object
    >;
    const routes = Object.getOwnPropertyNames(prototype)
      .filter((name) => Reflect.hasMetadata(METHOD_METADATA, prototype[name]))
      .map((name) => {
        const method = Reflect.getMetadata(
          METHOD_METADATA,
          prototype[name],
        ) as RequestMethod;
        const path = Reflect.getMetadata(
          PATH_METADATA,
          prototype[name],
        ) as string;
        return `${RequestMethod[method]} ${path}`;
      });

    expect(routes).toEqual(['GET /']);
  });
});
