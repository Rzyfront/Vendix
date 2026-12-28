import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';

import { RequestContextService } from '@common/context/request-context.service';
import { OrgTransfersService } from '../../../organization/inventory/transfers/org-transfers.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import type { ReceiveTransferDto } from './dto/transfer-advanced.dto';
import { StockTransfersService } from './stock-transfers.service';
import type {
  RecoverItem,
  ResendItem,
  ShortageDecision,
} from './transfer-shortage';

/**
 * QUI-1452 — recepción y faltantes de un traslado desde el panel de la tienda.
 *
 * El flujo es uno solo y vive en `OrgTransfersService`: aquí se comprueba qué
 * lado del traslado es esta tienda y qué puede hacer desde ahí. Las consultas
 * con alcance de tienda no ven la bodega ni los productos de la otra tienda, por
 * eso un traslado entre tiendas no puede recibirse con ellas.
 */
@Injectable()
export class StoreTransferShortageService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly stockTransfers: StockTransfersService,
    private readonly orgTransfers: OrgTransfersService,
  ) {}

  async receive(id: number, dto: ReceiveTransferDto) {
    const sides = await this.sidesOf(id);
    // Entre bodegas de la misma tienda y sin decidir nada: como siempre.
    if (sides.from === sides.to && !dto.shortages?.length) {
      await this.stockTransfers.receive(id, dto.items, dto.notes);
      return this.stockTransfers.findOne(id);
    }
    this.assertReceiver(sides);
    await this.orgTransfers.receive(id, {
      items: dto.items.map((item) => ({
        stock_transfer_item_id: item.id,
        quantity_received: item.quantity_received,
        expected_pending: item.expected_pending,
      })),
      shortages: dto.shortages,
      notes: dto.notes,
    });
    return this.stockTransfers.findOne(id);
  }

  async resolveShortage(id: number, decisions: ShortageDecision[]) {
    const sides = await this.sidesOf(id);
    if (sides.store !== sides.receiver) {
      // La que envía responde por lo suyo: no puede cobrarle a la otra tienda
      // ni pedirse a sí misma un reenvío.
      const own = decisions.every(
        (decision) =>
          decision.action === 'returned' ||
          (decision.action === 'lost' && decision.loss_bearer === 'sender'),
      );
      if (!own) {
        throw new ForbiddenException(
          'Tu tienda envió este traslado: solo puede decir que nunca salió o asumir la pérdida',
        );
      }
    }
    await this.orgTransfers.resolveShortage(id, decisions);
    return this.stockTransfers.findOne(id);
  }

  async resendShortage(id: number, items: ResendItem[]) {
    const sides = await this.sidesOf(id);
    if (sides.store !== sides.sender) {
      throw new ForbiddenException(
        'Solo la tienda que envió el traslado puede hacer el envío de ajuste',
      );
    }
    await this.orgTransfers.resendShortage(id, items);
    return this.stockTransfers.findOne(id);
  }

  async recoverLoss(id: number, items: RecoverItem[]) {
    this.assertReceiver(await this.sidesOf(id));
    await this.orgTransfers.recoverLoss(id, items);
    return this.stockTransfers.findOne(id);
  }

  private assertReceiver(sides: { store: number; receiver: number | null }) {
    if (sides.store !== sides.receiver) {
      throw new ForbiddenException(
        'Solo la tienda que recibe el traslado puede confirmar lo que llegó',
      );
    }
  }

  /** Una bodega central no tiene tienda: su lado lo atiende la otra. */
  private async sidesOf(id: number) {
    const store = RequestContextService.getStoreId();
    const organization_id = RequestContextService.getOrganizationId();
    if (!store || !organization_id) {
      throw new BadRequestException('Se requiere una tienda');
    }
    const transfer = await this.prisma
      .withoutScope()
      .stock_transfers.findFirst({
        where: {
          id,
          organization_id,
          OR: [
            { from_location: { store_id: store } },
            { to_location: { store_id: store } },
          ],
        },
        select: {
          from_location: { select: { store_id: true } },
          to_location: { select: { store_id: true } },
        },
      });
    if (!transfer) {
      throw new NotFoundException(`Transferencia #${id} no encontrada`);
    }
    const from = transfer.from_location?.store_id ?? null;
    const to = transfer.to_location ? transfer.to_location.store_id : from;
    return { store, from, to, sender: from ?? to, receiver: to ?? from };
  }
}
