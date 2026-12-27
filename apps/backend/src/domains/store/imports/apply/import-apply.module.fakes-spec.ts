/* The REAL `BulkImportModule` graph for specs (u6-25). `-spec.ts`: out of the
 * production build and out of jest's test match, like `import-apply.fakes-spec.ts`. */
import { EventEmitter } from 'events';
import { BullModule } from '@nestjs/bullmq';
import { CacheModule } from '@nestjs/cache-manager';
import { Global, Module, type Type } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { Test, type TestingModule } from '@nestjs/testing';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import { PlaybookLoaderService } from '../../../../ai-engine/playbooks/playbook-loader.service';
import { PrismaModule } from '../../../../prisma/prisma.module';
import { BulkImportModule } from '../../bulk-import/bulk-import.module';
import { FakeRedis } from './import-apply.fakes-spec';

/** `FakeRedis` for the services that also open a subscriber connection. */
class GraphRedis extends FakeRedis {
  duplicate = () =>
    Object.assign(new EventEmitter(), {
      subscribe: async () => 0,
      quit: async () => 'OK',
      disconnect: () => undefined,
    });
  on = () => this;
  publish = async () => 0;
  keys = async () => [];
}

@Global()
@Module({
  providers: [{ provide: REDIS_CLIENT, useValue: new GraphRedis() }],
  exports: [REDIS_CLIENT],
})
class SpecRedisModule {}

/** A service outside the graph: any method answers nothing. */
const outside = () =>
  new Proxy(
    {},
    {
      get: (_target, method) =>
        typeof method === 'symbol' || method === 'then' || method.startsWith('on') ? undefined : async () => null,
    },
  );

/**
 * The module as the application mounts it, with its `onModuleInit` run (the
 * import targets register there). Doubles: Redis, the queues (the spec mocks
 * `bullmq` with `bullmqDouble`) and what lives outside the graph; `mocked`
 * lists the names of the latter. `outer`: global modules of the application the
 * spec needs for real.
 */
export async function bulkImportApp(outer: Type<unknown>[] = []): Promise<{ app: TestingModule; mocked: string[] }> {
  const mocked: string[] = [];
  const app = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
      EventEmitterModule.forRoot(),
      CacheModule.register({ isGlobal: true }),
      BullModule.forRoot({ connection: {} }),
      PrismaModule,
      SpecRedisModule,
      ...outer,
      BulkImportModule,
    ],
  })
    // Its boot check needs the tools of every module of the application.
    .overrideProvider(PlaybookLoaderService)
    .useValue(outside())
    .useMocker((token) => {
      if (typeof token !== 'function' || token === Object) return undefined;
      mocked.push(token.name);
      return outside();
    })
    .compile();
  await app.init();
  return { app, mocked: [...new Set(mocked)] };
}
