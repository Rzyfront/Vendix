import { Global, INestApplication, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MODULE_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import * as jwt from 'jsonwebtoken';
import request = require('supertest');
import { AppModule } from '../../../app.module';
import { AILoggingService } from '../../../ai-engine/ai-logging.service';
import { AIToolRegistry } from '../../../ai-engine/tools/ai-tool-registry';
import { REDIS_CLIENT } from '../../../common/redis/redis.module';
import { EmailModule } from '../../../email/email.module';
import { PrismaModule } from '../../../prisma/prisma.module';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { VendixWhatsappModule } from '../../../vendix-whatsapp/vendix-whatsapp.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { OrdersModule } from '../orders/orders.module';
import { SettingsModule } from '../settings/settings.module';
import { WithholdingTaxModule } from '../withholding-tax/withholding-tax.module';
import { McpModule } from './mcp.module';

/**
 * QUI-1385: la conexión MCP inicial está retirada.
 *
 * Recorre el grafo real de `AppModule`, monta por HTTP los módulos que
 * publiquen algo bajo `/mcp` y comprueba que ninguna dirección anterior
 * responde. La única que existe es la nueva, `POST /api/mcp`, y no acepta la
 * sesión de nadie: solo una llave de conexión. Otro módulo u otra ruta bajo
 * `/mcp` aparece aquí y falla.
 */
const JWT_SECRET = 'spec-secret';

const ROUTES: Array<[string, Record<string, unknown>]> = [
  ['initialize', {}],
  ['resources/list', {}],
  ['resources/read', { uri: 'vendix://products/1' }],
  ['tools/list', {}],
  ['tools/call', { name: 'spec_tool', arguments: {} }],
  ['prompts/list', {}],
  ['prompts/get', { name: 'spec_prompt' }],
];

const ROLES = ['super_admin', 'owner', 'admin', 'cashier', 'customer'];

type ModuleClass = new (...args: unknown[]) => unknown;

/** Desenvuelve `forwardRef`, módulos dinámicos y promesas de módulo. */
async function resolveModule(
  entry: any,
): Promise<{ type?: ModuleClass; imports: any[]; controllers: any[] }> {
  const awaited = await entry;
  const ref = awaited?.forwardRef ? awaited.forwardRef() : awaited;
  const type = ref?.module ?? ref;
  const meta = (key: string): any[] =>
    typeof type === 'function' ? (Reflect.getMetadata(key, type) ?? []) : [];
  return {
    type,
    imports: [...meta(MODULE_METADATA.IMPORTS), ...(ref?.imports ?? [])],
    controllers: [
      ...meta(MODULE_METADATA.CONTROLLERS),
      ...(ref?.controllers ?? []),
    ],
  };
}

function controllerPaths(controller: object): string[] {
  const path = Reflect.getMetadata(PATH_METADATA, controller) ?? '';
  return (Array.isArray(path) ? path : [path]).map((p: string) =>
    p.replace(/^\/+/, ''),
  );
}

async function scanApp() {
  const seen = new Set<unknown>();
  const paths: string[] = [];
  const mcpPaths: string[] = [];
  const mcpModules: ModuleClass[] = [];
  const queue: any[] = [AppModule];
  while (queue.length) {
    const { type, imports, controllers } = await resolveModule(queue.shift());
    if (!type || seen.has(type)) continue;
    seen.add(type);
    queue.push(...imports);
    const own = controllers.flatMap(controllerPaths);
    paths.push(...own);
    const mcp = own.filter((p) => /^mcp(\/|$)/.test(p));
    mcpPaths.push(...mcp);
    if (mcp.length) mcpModules.push(type);
  }
  return { modules: [...seen], paths, mcpPaths, mcpModules };
}

const rows = [{ id: 1, key: 'spec_prompt', name: 'spec' }];
const model = {
  findMany: async () => rows,
  findUnique: async () => rows[0],
};

const STUBS = [
  { provide: ConfigService, useValue: { get: () => JWT_SECRET } },
  {
    provide: REDIS_CLIENT,
    useValue: { incr: async () => 1, expire: async () => 1 },
  },
  {
    provide: AILoggingService,
    useValue: { logRequest: async () => undefined },
  },
  {
    provide: AIToolRegistry,
    useValue: {
      canonicalName: (name: string) => name,
      getAvailableDefinitions: () => [],
      executeTool: async () => 'ok',
    },
  },
  { provide: StorePrismaService, useValue: { products: model } },
  {
    provide: GlobalPrismaService,
    useValue: { users: model, ai_engine_applications: model },
  },
];

@Global()
@Module({ providers: STUBS, exports: STUBS.map((stub) => stub.provide) })
class StubsModule {}

@Module({})
class EmptyModule {}

describe('Conexión MCP inicial retirada (QUI-1385)', () => {
  let app: INestApplication;
  let scan: Awaited<ReturnType<typeof scanApp>>;

  beforeAll(async () => {
    scan = await scanApp();
    const builder = Test.createTestingModule({
      imports: [StubsModule, ThrottlerModule.forRoot([]), ...scan.mcpModules],
    })
      .overrideModule(PrismaModule)
      .useModule(EmptyModule)
      .overrideModule(EmailModule)
      .useModule(EmptyModule);
    // Solo aplican los cambios ya aprobados; traen colas que aquí no arrancan.
    for (const heavy of [
      NotificationsModule,
      OrdersModule,
      SettingsModule,
      WithholdingTaxModule,
      VendixWhatsappModule,
    ]) {
      builder.overrideModule(heavy).useModule(EmptyModule);
    }
    const moduleRef = await builder
      // Lo demás no se usa: una sesión se rechaza antes de leer nada.
      .useMocker(() => ({}))
      .compile();
    app = moduleRef.createNestApplication({ logger: false });
    app.setGlobalPrefix('api');
    await app.init();
  }, 120_000);

  afterAll(async () => {
    await app?.close();
  });

  it('el recorrido ve la aplicación real, con Vex, Vexi y el chat de IA', () => {
    expect(scan.paths.length).toBeGreaterThan(100);
    expect(scan.paths).toEqual(
      expect.arrayContaining(['store/vex', 'store/vexi', 'store/ai-chat']),
    );
  });

  it('bajo /mcp solo está la conexión nueva, en una única dirección', () => {
    expect(scan.mcpModules).toEqual([McpModule]);
    expect(scan.mcpPaths).toEqual(['mcp']);
  });

  it('la aplicación no monta rutas bajo /test ni /email', () => {
    expect(scan.modules).toContain(EmailModule);
    expect(scan.paths.filter((p) => /^(test|email)(\/|$)/.test(p))).toEqual([]);
  });

  describe.each(ROLES)('sesión %s', (role) => {
    const token = jwt.sign(
      { sub: 1, organization_id: 1, store_id: 1, roles: [role] },
      JWT_SECRET,
    );

    it.each(ROUTES)('POST /api/mcp/%s no existe', async (route, body) => {
      const byHeader = await request(app.getHttpServer())
        .post(`/api/mcp/${route}`)
        .set('Authorization', `Bearer ${token}`)
        .send(body);
      const byQuery = await request(app.getHttpServer())
        .post(`/api/mcp/${route}`)
        .query({ token })
        .send(body);

      expect([byHeader.status, byQuery.status]).toEqual([404, 404]);
    });

    it('POST /api/mcp no acepta la sesión, ni en el encabezado ni en la dirección', async () => {
      const body = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
      const byHeader = await request(app.getHttpServer())
        .post('/api/mcp')
        .set('Authorization', `Bearer ${token}`)
        .send(body);
      const byQuery = await request(app.getHttpServer())
        .post('/api/mcp')
        .query({ token })
        .send(body);

      expect([byHeader.status, byQuery.status]).toEqual([401, 401]);
    });
  });
});
