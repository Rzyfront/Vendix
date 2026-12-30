import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from '../../../../../common/errors';
import { GlobalPrismaService } from '../../../../../prisma/services/global-prisma.service';
import { LoyaltyTurnService } from '../../cards/loyalty-turn.service';
import { IssuerHealthService } from '../issuer-health.service';
import { IssuerResolver } from '../issuer-resolver.service';
import { safeReason } from '../pass-platform';
import { PassSyncJob } from '../pass-sync.job';
import { googleClassId, googleObjectId } from './google-pass.content';
import { GoogleWalletClient } from './google-wallet.client';

/** Entre un envío y otro desde el botón: el ritmo hacia Google es de todas las tiendas. */
export const TAP_REST_MS = 20_000;

/** QUI-1492 — el botón «Agregar a la Billetera de Google». */
@Injectable()
export class GooglePassService {
  private readonly logger = new Logger(GooglePassService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly resolver: IssuerResolver,
    private readonly health: IssuerHealthService,
    private readonly queue: PassSyncJob,
    private readonly turns: LoyaltyTurnService,
    private readonly client: GoogleWalletClient,
  ) {}

  /** La tienda puede guardar tarjetas hoy: todo encendido y con un emisor activo. */
  async available(store_id: number): Promise<boolean> {
    return (await this.resolver.resolve('google', store_id)) !== null;
  }

  /** Crea o actualiza el pase en Google y da el enlace para guardarlo. */
  async saveUrl(card_id: number, store_id: number): Promise<string> {
    const issuer = await this.resolver.resolve('google', store_id);
    if (!issuer) throw new VendixHttpException(ErrorCodes.LOYALTY_WALLET_NOT_AVAILABLE);
    return this.turns.run(`save:${card_id}`, async () => {
      const pass_id = await this.open(card_id, issuer.id);
      // Insistir no repite el envío: lo que falte lo pone al día la cola.
      if (await this.turns.first(`google:${pass_id}:${issuer.id}`, TAP_REST_MS)) {
        await this.queue.syncNow(pass_id);
      }
      const pass = await this.prisma.loyalty_passes.findUniqueOrThrow({
        where: { id: pass_id },
        select: {
          issuer_id: true,
          object_ref: true,
          status: true,
          card: { select: { public_id: true, account: { select: { program: { select: { public_id: true } } } } } },
        },
      });
      const stored = await this.health.find(pass.issuer_id);
      // Con una versión anterior guardada basta: la cola la pone al día.
      const object_id = googleObjectId(stored?.issuer_id ?? '', pass.card.public_id);
      if (stored?.status !== 'active' || pass.status === 'voided' || pass.object_ref !== object_id) {
        throw new VendixHttpException(ErrorCodes.LOYALTY_WALLET_FAILED);
      }
      const url = this.sign(stored, {
        id: object_id,
        classId: googleClassId(stored.issuer_id ?? '', pass.card.account.program.public_id),
      });
      await this.lookAgain(pass_id);
      return url;
    }, ErrorCodes.LOYALTY_WALLET_FAILED);
  }

  private sign(...[issuer, ids]: [Parameters<IssuerHealthService['credentials']>[0], { id: string; classId: string }]) {
    try {
      return this.client.saveUrl(this.health.credentials(issuer), ids);
    } catch (error) {
      this.logger.error(`Emisor ${issuer.id}: no firmó el enlace: ${safeReason(error)}`);
      throw new VendixHttpException(ErrorCodes.LOYALTY_WALLET_FAILED);
    }
  }

  /**
   * El pase del enlace. Se queda con su emisor mientras siga activo; si no, pasa al que
   * hoy usa la tienda. Quien la había quitado de su celular la vuelve a tener.
   */
  private async open(card_id: number, issuer_id: number): Promise<number> {
    const key = { card_id_platform: { card_id, platform: 'google' } };
    const pass = await this.prisma.loyalty_passes.upsert({
      where: key,
      create: { card_id, platform: 'google', issuer_id, content_version: 1 },
      update: {},
      select: { id: true, issuer_id: true, status: true, issuer: { select: { status: true } } },
    });
    if (pass.issuer_id !== issuer_id && pass.issuer.status !== 'active') {
      await this.prisma.loyalty_passes.updateMany({
        where: { id: pass.id, issuer_id: pass.issuer_id, status: { not: 'voided' } },
        data: {
          issuer_id,
          object_ref: null,
          status: 'created',
          installed_at: null,
          removed_at: null,
          attempts: 0,
          next_attempt_at: null,
          last_error: null,
          content_version: { increment: 1 },
        },
      });
    } else if (pass.status === 'removed') {
      await this.prisma.loyalty_passes.updateMany({
        where: { id: pass.id, status: 'removed' },
        data: { status: 'created', removed_at: null, content_version: { increment: 1 } },
      });
    }
    return pass.id;
  }

  /** Google no avisa que la persona la guardó: se mira al minuto; `PassSyncJob` mira después. */
  private async lookAgain(pass_id: number): Promise<void> {
    await this.prisma.$executeRaw(Prisma.sql`
      UPDATE loyalty_passes
         SET content_version = content_version + 1,
             next_attempt_at = now() + interval '1 minute',
             updated_at = now()
       WHERE id = ${pass_id} AND status = 'created' AND synced_version >= content_version`);
  }
}
