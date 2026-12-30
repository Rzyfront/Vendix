import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { LoyaltySettingsService } from '../settings/loyalty-settings.service';
import { colombiaDay, daysLeft, expiryStage, longColombiaDay } from './issuer-expiry';
import { IssuerHealthService, type StoredIssuer } from './issuer-health.service';
import { safeReason } from './pass-platform';
import { PassSyncJob } from './pass-sync.job';

/** Desde aquí el aviso sale como urgente. */
const URGENT_DAYS = 7;

/**
 * QUI-1492 — cada mañana prueba la clave de los emisores activos y avisa a Vendix si
 * está por vencer, si falla o si la billetera la rechazó. Con la tarjeta de fidelidad o
 * Google Wallet apagados no toca los emisores: solo avisa si quedan borrados en espera.
 */
@Injectable()
export class IssuerWatchJob {
  private readonly logger = new Logger(IssuerWatchJob.name);

  constructor(
    private readonly settings: LoyaltySettingsService,
    private readonly health: IssuerHealthService,
    private readonly queue: PassSyncJob,
  ) {}

  @Cron('0 8 * * *', { timeZone: 'America/Bogota' })
  async handle(): Promise<void> {
    try {
      await this.run();
    } catch (error) {
      this.logger.error(`No se pudieron revisar los emisores: ${safeReason(error)}`);
    }
  }

  async run(now = new Date()): Promise<void> {
    const { enabled, google } = await this.settings.platform();
    if (enabled && google) await this.reviewIssuers(now);
    await this.queue.watchErasures();
  }

  private async reviewIssuers(now: Date): Promise<void> {
    for (const issuer of await this.health.withStatus('active')) {
      await this.each(issuer, async () => {
        await this.warnExpiry(issuer, now);
        await this.checkKey(issuer);
        await this.queue.closeRecovered(issuer.id);
      });
    }
    // Si el aviso del rechazo no salió ese día, sale hoy; si salió, no se repite.
    for (const issuer of await this.health.withStatus('revoked')) {
      await this.each(issuer, () => this.health.reportRevoked(issuer));
    }
  }

  /** La falla de un emisor no deja sin revisar a los demás. */
  private async each(issuer: StoredIssuer, review: () => Promise<void>): Promise<void> {
    try {
      await review();
    } catch (error) {
      this.logger.error(`Emisor ${issuer.id}: ${safeReason(error)}`);
    }
  }

  private async warnExpiry(issuer: StoredIssuer, now: Date): Promise<void> {
    const expires_at = issuer.cert_expires_at;
    if (!expires_at) return;
    const days = daysLeft(expires_at, now);
    const stage = expiryStage(days);
    if (stage === null) return;
    const when =
      days < 0 ? 'ya venció' : days === 0 ? 'vence hoy' : `vence en ${days} ${days === 1 ? 'día' : 'días'}`;
    await this.health.report(issuer, {
      // Con la fecha: una clave nueva vuelve a avisar desde el principio.
      dedupeKey: `loyalty-issuer-expiry:${issuer.id}:${colombiaDay(expires_at)}:${stage}`,
      severity: days <= URGENT_DAYS ? 'critical' : 'warning',
      title: `La clave de Google Wallet de «${issuer.label}» ${when}`,
      summary:
        `Fecha de vencimiento: ${longColombiaDay(expires_at)}. Vencida, las tarjetas guardadas dejan de actualizarse; ` +
        'las ventas, los sellos y la tarjeta por enlace siguen igual. ' +
        'Sube una clave nueva en Sistema › Tarjeta de fidelidad.',
    });
  }

  private async checkKey(issuer: StoredIssuer): Promise<void> {
    const dedupeKey = `loyalty-issuer-check:${issuer.id}`;
    const result = await this.health.check(issuer);
    if (result.ok) return this.health.recovered(dedupeKey);
    // El rechazo de la billetera ya avisó al detener el emisor.
    if (result.revoked) return;
    await this.health.report(issuer, {
      dedupeKey,
      severity: 'warning',
      title: `Falló la prueba diaria de Google Wallet: «${issuer.label}»`,
      summary: 'Revisa el emisor en Sistema › Tarjeta de fidelidad.',
      reason: result.reason,
    });
  }
}
