import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { LoyaltySettingsService } from '../settings/loyalty-settings.service';
import { IssuerHealthService, type StoredIssuer } from './issuer-health.service';
import {
  type IssuerCredentials,
  PassIssuerRevokedError,
  PassProgramRejectedError,
  type PassToSync,
  safeReason,
  type WalletPlatform,
} from './pass-platform';

export const PASS_SYNC_BATCH = 10;
export const PASS_SYNC_TIMEOUT_MS = 10_000;
/** Un lote entero cabe una vez: hasta 20 s por pase, 10 de turno y 10 de envío. */
export const PASS_SYNC_LEASE_MINUTES = 5;
/** Espera después de cada falla (minutos). La última se repite: un pase nunca se abandona. */
export const PASS_SYNC_BACKOFF_MINUTES = [1, 5, 30, 120, 360];
/** En esta falla seguida se avisa a Vendix, una vez por emisor. */
export const ATTEMPTS_TO_REPORT = PASS_SYNC_BACKOFF_MINUTES.length;
const CYCLE_BUDGET_MS = 50_000;

const stuckKey = (issuer_id: number) => `loyalty-pass-sync:${issuer_id}`;
const rejectedKey = (program_id: number) => `loyalty-pass-rejected:${program_id}`;

/** El emisor de un lote; sin `credentials`, dejó de estar activo y sus pases esperan. */
interface BatchIssuer {
  issuer: StoredIssuer | null;
  credentials?: IssuerCredentials;
}

/**
 * QUI-1492 — cola `loyalty-pass-sync`: pone al día en la billetera los pases cuya
 * tarjeta cambió (`synced_version < content_version`). Corre solo en el worker, con el
 * patrón de `NotificationDeliveriesJob`: `FOR UPDATE SKIP LOCKED` y tiempo apartado.
 *
 * Solo toma pases de emisores activos: si uno se detiene, los suyos esperan y los demás
 * siguen. Nada de la venta ni del sello pasa por aquí.
 */
@Injectable()
export class PassSyncJob {
  private readonly logger = new Logger('loyalty-pass-sync');
  private running = false;

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly settings: LoyaltySettingsService,
    private readonly health: IssuerHealthService,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE)
  async handle(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const startedAt = Date.now();
      while ((await this.runBatch()) > 0 && Date.now() - startedAt < CYCLE_BUDGET_MS);
    } catch (error) {
      this.logger.error(`No se pudo revisar la cola: ${safeReason(error)}`);
    } finally {
      this.running = false;
    }
  }

  /** Devuelve cuántos pases tomó. */
  async runBatch(): Promise<number> {
    const connected = this.health.connected();
    if (!connected.length) return 0;
    const vendix = await this.settings.platform();
    const platforms = connected.filter((platform) => vendix.enabled && vendix[platform]);
    if (!platforms.length) return 0;

    await this.lookAgain(platforms);
    const passes = await this.claim(platforms);
    const issuers = new Map<number, BatchIssuer>();
    for (const pass of passes) {
      try {
        const batch = issuers.get(pass.issuer_id) ?? (await this.open(pass.issuer_id));
        issuers.set(pass.issuer_id, batch);
        await this.sync(pass, batch);
      } catch (error) {
        await this.fail(pass, error);
      }
    }
    return passes.length;
  }

  /**
   * Pone al día un pase ahora, porque la persona tocó el botón. No lo aparta ni gasta un
   * intento: si falla, la cola sigue con su turno y su espera de siempre.
   */
  async syncNow(pass_id: number): Promise<void> {
    const vendix = await this.settings.platform();
    const platforms = this.health.connected().filter((platform) => vendix.enabled && vendix[platform]);
    if (!platforms.length) return;
    const [pass] = await this.prisma.$queryRaw<PassToSync[]>(Prisma.sql`
      SELECT p.id, p.issuer_id, p.platform, p.content_version, p.attempts
        FROM loyalty_passes p
       WHERE p.id = ${pass_id}::int AND ${this.pending(platforms)}`);
    if (!pass) return;
    try {
      await this.sync(pass, await this.open(pass.issuer_id), false);
    } catch (error) {
      const last_error = safeReason(error);
      this.logger.warn(`Pase ${pass.id}, desde el botón: ${last_error}`);
      await this.prisma.loyalty_passes.updateMany({ where: { id: pass.id }, data: { last_error } });
    }
  }

  /**
   * Tarjetas eliminadas cuyo nombre sigue en Google porque su emisor está detenido o
   * porque Vendix apagó la función: la cola no las puede vencer hasta que todo vuelva a
   * estar encendido. Se avisa a Vendix una vez.
   */
  async watchErasures(): Promise<void> {
    const { enabled, google } = await this.settings.platform();
    const off = !enabled || !google;
    const rows = await this.prisma.$queryRaw<Array<{ id: number; label: string; waiting: number }>>(Prisma.sql`
      SELECT i.id, i.label,
             (COUNT(p.id) FILTER (WHERE ${off}::boolean OR i.status <> 'active'))::int AS waiting
        FROM loyalty_wallet_issuers i
        LEFT JOIN loyalty_passes p
          ON p.issuer_id = i.id AND p.status = 'voided'
         AND p.object_ref IS NOT NULL AND p.synced_version < p.content_version
       WHERE i.platform = 'google'
       GROUP BY i.id
       ORDER BY i.id`);
    for (const { id, label, waiting } of rows) {
      const dedupeKey = `loyalty-pass-erase:${id}`;
      if (!waiting) {
        await this.health.recovered(dedupeKey);
        continue;
      }
      await this.health.report({ id, label }, {
        dedupeKey,
        severity: 'warning',
        title: `Hay tarjetas eliminadas que siguen en Google Wallet: «${label}»`,
        summary:
          `${waiting === 1 ? 'Una persona eliminó su tarjeta' : `${waiting} personas eliminaron su tarjeta`} ` +
          `y su nombre sigue en Google porque ${off ? 'la función está apagada en Vendix' : 'este emisor está detenido'}. ` +
          'Para que se borre, en Sistema › Tarjeta de fidelidad deben estar encendidas la tarjeta y ' +
          '«Guardar en Google Wallet», y este emisor activo.',
      });
    }
  }

  /** Cierra el aviso del emisor si ya no le quedan pases atascados. */
  async closeRecovered(issuer_id: number): Promise<void> {
    // Un pase que se pone al día vuelve a cero intentos.
    const stuck = await this.prisma.loyalty_passes.count({
      where: { issuer_id, status: { not: 'removed' }, attempts: { gte: ATTEMPTS_TO_REPORT } },
    });
    if (!stuck) await this.health.recovered(stuckKey(issuer_id));
  }

  /** Le falta algo por enviar. */
  private pending(platforms: WalletPlatform[]): Prisma.Sql {
    return Prisma.sql`p.platform IN (${Prisma.join(platforms)})
           AND p.synced_version < p.content_version
           AND p.status <> 'removed'`;
  }

  /**
   * La billetera no avisa que la persona guardó su tarjeta: a los 10 minutos y al día del
   * primer toque se vuelve a mirar. No usa `next_attempt_at`: haría esperar a una compra.
   */
  private async lookAgain(platforms: WalletPlatform[]): Promise<void> {
    await this.prisma.$executeRaw(Prisma.sql`
      UPDATE loyalty_passes p
         SET content_version = content_version + 1, updated_at = now()
       WHERE p.platform IN (${Prisma.join(platforms)})
         AND p.status = 'created' AND p.object_ref IS NOT NULL
         AND p.synced_version >= p.content_version
         AND EXISTS (
           SELECT 1 FROM (VALUES (interval '10 minutes'), (interval '1 day')) AS look(after)
            WHERE p.created_at + look.after <= now() AND p.updated_at < p.created_at + look.after)`);
  }

  private claim(platforms: WalletPlatform[]): Promise<PassToSync[]> {
    return this.prisma.$queryRaw<PassToSync[]>(Prisma.sql`
      UPDATE loyalty_passes SET
        attempts = attempts + 1,
        next_attempt_at = now() + make_interval(mins => ${PASS_SYNC_LEASE_MINUTES}::int),
        updated_at = now()
      WHERE id IN (
        SELECT p.id FROM loyalty_passes p
          JOIN loyalty_wallet_issuers i ON i.id = p.issuer_id AND i.status = 'active'
         WHERE ${this.pending(platforms)}
           AND (p.next_attempt_at IS NULL OR p.next_attempt_at <= now())
         ORDER BY p.next_attempt_at NULLS FIRST, p.id
         LIMIT ${PASS_SYNC_BATCH}::int
         FOR UPDATE OF p SKIP LOCKED
      )
      RETURNING id, issuer_id, platform, content_version, attempts`);
  }

  private async open(issuer_id: number): Promise<BatchIssuer> {
    const issuer = await this.health.find(issuer_id);
    return issuer?.status === 'active'
      ? { issuer, credentials: this.health.credentials(issuer) }
      : { issuer };
  }

  /** `claimed`: lo tomó la cola y gastó un intento. */
  private async sync(pass: PassToSync, batch: BatchIssuer, claimed = true): Promise<void> {
    const wallet = this.health.wallet(pass.platform);
    if (!batch.credentials || !wallet) return claimed ? this.release(pass) : undefined;
    try {
      await wallet.sync(pass, batch.credentials, AbortSignal.timeout(PASS_SYNC_TIMEOUT_MS));
    } catch (error) {
      if (!(error instanceof PassIssuerRevokedError) || !batch.issuer) throw error;
      batch.credentials = undefined;
      if (claimed) await this.release(pass);
      await this.health.revoke(batch.issuer, safeReason(error));
      return;
    }
    // Si la tarjeta cambió mientras tanto, sigue pendiente con su versión nueva.
    await this.prisma.loyalty_passes.updateMany({
      where: { id: pass.id, synced_version: { lt: pass.content_version } },
      data: {
        synced_version: pass.content_version,
        attempts: 0,
        next_attempt_at: null,
        last_error: null,
      },
    });
    if (pass.attempts > (claimed ? 1 : 0)) await this.accepted(pass.id);
  }

  /** Un pase que fallaba ya entró: si la billetera rechazaba a su tienda, se cierra ese aviso. */
  private async accepted(id: number): Promise<void> {
    // Vencer un pase no dice nada de la tarjeta de la tienda.
    const pass = await this.prisma.loyalty_passes.findFirst({
      where: { id, status: { not: 'voided' } },
      select: { card: { select: { account: { select: { program_id: true } } } } },
    });
    if (pass) await this.health.recovered(rejectedKey(pass.card.account.program_id));
  }

  /** Vuelve a la cola sin gastar un intento: la falla no es de este pase. */
  private async release(pass: PassToSync): Promise<void> {
    await this.prisma.loyalty_passes.updateMany({
      where: { id: pass.id, attempts: pass.attempts },
      data: { attempts: { decrement: 1 }, next_attempt_at: null },
    });
  }

  private async fail(pass: PassToSync, error: unknown): Promise<void> {
    const reason = safeReason(error);
    const wait =
      PASS_SYNC_BACKOFF_MINUTES[Math.min(pass.attempts, PASS_SYNC_BACKOFF_MINUTES.length) - 1];
    this.logger.warn(`Pase ${pass.id}, intento ${pass.attempts}: ${reason}`);
    try {
      await this.prisma.loyalty_passes.updateMany({
        where: { id: pass.id, attempts: pass.attempts },
        data: { last_error: reason, next_attempt_at: new Date(Date.now() + wait * 60_000) },
      });
      const rejected = error instanceof PassProgramRejectedError ? error.program : null;
      if (!rejected && pass.attempts !== ATTEMPTS_TO_REPORT) return;
      const issuer = await this.health.find(pass.issuer_id);
      if (!issuer) return;
      if (rejected) {
        // Esperar no lo arregla: se avisa desde la primera vez, un aviso por programa.
        await this.health.report(issuer, {
          dedupeKey: rejectedKey(rejected.id),
          severity: 'warning',
          title: `Google Wallet rechazó la tarjeta de «${rejected.store_name}»`,
          summary:
            'Sus clientes no pueden guardarla y las guardadas no se actualizan hasta cambiar el nombre o el logo. ' +
            'Las ventas, los sellos y la tarjeta por enlace siguen igual, y las demás tiendas también.',
          reason,
          store: rejected.store_name,
        });
        return;
      }
      await this.health.report(issuer, {
        dedupeKey: stuckKey(issuer.id),
        severity: 'warning',
        title: `Hay tarjetas que no se actualizan en Google Wallet: «${issuer.label}»`,
        summary: 'Se sigue intentando. Las ventas, los sellos y la tarjeta por enlace siguen igual.',
        reason,
      });
    } catch (e) {
      // El pase vuelve a la cola al terminar su tiempo apartado.
      this.logger.error(`Pase ${pass.id}: no se anotó la falla (${safeReason(e)})`);
    }
  }
}
