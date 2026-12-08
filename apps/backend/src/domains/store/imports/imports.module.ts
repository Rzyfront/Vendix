import { Module } from '@nestjs/common';
import { ImportTargetRegistry } from './registry/import-target-registry';

/**
 * Universal importer (odd/tasks/importador-universal.md, S4 · S7).
 *
 * F0 skeleton: owns the `ImportTargetRegistry`. Target adapters (products,
 * customers, …) register themselves on it in `onModuleInit`; runs, endpoints
 * and queues are added by later units.
 *
 * `StorePrismaService` comes from the `@Global()` `PrismaModule`, so it is not
 * redeclared here (prisma-singleton audit).
 */
@Module({
  providers: [ImportTargetRegistry],
  exports: [ImportTargetRegistry],
})
export class ImportsModule {}
