import {
  INestApplication,
  Injectable,
  OnModuleInit,
  Logger,
} from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';

@Injectable()
export abstract class BasePrismaService implements OnModuleInit {
  protected readonly logger = new Logger(this.constructor.name);
  protected readonly baseClient: PrismaClient;

  constructor() {
    const connectionString = process.env.DATABASE_URL!;
    const parsedMax = parseInt(process.env.DATABASE_POOL_MAX ?? '', 10);
    const max = Number.isFinite(parsedMax) && parsedMax > 0 ? parsedMax : 20;
    const pool = new Pool({ connectionString, max });
    const adapter = new PrismaPg(pool);

    this.baseClient = new PrismaClient<Prisma.PrismaClientOptions>({
      adapter,
      log: ['error', 'warn'],
      // Columnas internas: no viajan en ninguna respuesta. Quien la necesita la
      // pide con `omit: { ai_summary_fingerprint: false }`.
      omit: { cash_register_sessions: { ai_summary_fingerprint: true } },
    });
  }

  async onModuleInit() {
    await this.baseClient.$connect();
  }

  async enableShutdownHooks(app: INestApplication) {
    process.on('beforeExit', async () => {
      await this.baseClient.$disconnect();
      await app.close();
    });
  }

  // Métodos especiales delegados al baseClient
  $on: (...args: any[]) => any = (...args) => {
    return (this.baseClient as any).$on(...args);
  };

  $transaction(...args: any[]): any {
    return (this.baseClient as any).$transaction(...args);
  }

  $connect() {
    return this.baseClient.$connect();
  }

  $disconnect() {
    return this.baseClient.$disconnect();
  }

  // Raw SQL still bypasses scope extensions; callers must bind tenant predicates.
  $queryRaw<T = unknown>(query: Prisma.Sql): Promise<T> {
    return this.baseClient.$queryRaw<T>(query);
  }

  $executeRaw(query: Prisma.Sql): Promise<number> {
    return this.baseClient.$executeRaw(query);
  }

  $queryRawUnsafe<T = unknown>(query: string, ...values: any[]): Promise<T> {
    return (this.baseClient as any).$queryRawUnsafe(query, ...values);
  }

  $executeRawUnsafe(query: string, ...values: any[]): Promise<number> {
    return (this.baseClient as any).$executeRawUnsafe(query, ...values);
  }

  /**
   * Ejecuta queries sin scope (útil para jobs, seeders, migraciones)
   */
  withoutScope() {
    return this.baseClient;
  }
}
