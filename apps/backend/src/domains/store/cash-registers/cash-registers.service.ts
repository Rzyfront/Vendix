import {
  Injectable,
  NotFoundException,
  ConflictException,
} from '@nestjs/common';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from '../../../common/errors';
import { CreateCashRegisterDto } from './dto/create-cash-register.dto';
import { UpdateCashRegisterDto } from './dto/update-cash-register.dto';

@Injectable()
export class CashRegistersService {
  constructor(private readonly prisma: StorePrismaService) {}

  private get storeId(): number {
    const context = RequestContextService.getContext();
    const store_id = context?.store_id;
    if (!store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    return store_id;
  }

  /**
   * Defense-in-depth: ensure the warehouse override belongs to the current
   * store. The FK to inventory_locations does not guarantee store isolation
   * (a malicious or buggy payload could reference another store's warehouse).
   */
  private async assertLocationBelongsToStore(
    location_id: number,
  ): Promise<void> {
    const location = await this.prisma.inventory_locations.findFirst({
      where: { id: location_id, store_id: this.storeId },
      select: { id: true },
    });
    if (!location) {
      throw new VendixHttpException(
        ErrorCodes.INV_LOC_001,
        'Bodega no encontrada para esta tienda',
      );
    }
  }

  async findAll(options: { include_inactive?: boolean } = {}) {
    return this.prisma.cash_registers.findMany({
      where: options.include_inactive ? {} : { is_active: true },
      include: {
        location: { select: { id: true, name: true, is_default: true } },
        sessions: {
          where: { status: 'open' },
          include: {
            opened_by_user: {
              select: { id: true, first_name: true, last_name: true },
            },
          },
          take: 1,
        },
      },
      orderBy: { name: 'asc' },
    });
  }

  async findOne(id: number) {
    const register = await this.prisma.cash_registers.findFirst({
      where: { id },
      include: {
        location: { select: { id: true, name: true, is_default: true } },
        sessions: {
          where: { status: 'open' },
          include: {
            opened_by_user: {
              select: { id: true, first_name: true, last_name: true },
            },
          },
          take: 1,
        },
      },
    });

    if (!register) {
      throw new NotFoundException('Caja registradora no encontrada');
    }

    return register;
  }

  async create(dto: CreateCashRegisterDto) {
    await this.assertCodeAvailable(dto.code);

    // Validate warehouse override belongs to this store (multi-tenant guard)
    if (dto.location_id != null) {
      await this.assertLocationBelongsToStore(dto.location_id);
    }

    return this.prisma.cash_registers.create({
      data: {
        name: dto.name,
        code: dto.code,
        description: dto.description,
        is_active: dto.is_active ?? true,
        default_opening_amount: dto.default_opening_amount,
        location_id: dto.location_id ?? null,
      },
    });
  }

  async update(id: number, dto: UpdateCashRegisterDto) {
    await this.findOne(id);

    if (dto.code) await this.assertCodeAvailable(dto.code, id);

    // Validate warehouse override belongs to this store (multi-tenant guard)
    if (dto.location_id != null) {
      await this.assertLocationBelongsToStore(dto.location_id);
    }

    if (dto.is_active === false) {
      await this.deactivate(id, dto);
    } else {
      const updated = await this.prisma.cash_registers.updateMany({
        where: { id },
        data: dto,
      });
      if (updated.count !== 1) {
        throw new NotFoundException('Caja registradora no encontrada');
      }
    }

    return this.findOne(id);
  }

  async remove(id: number) {
    // Soft delete — deactivate instead of deleting
    await this.deactivate(id, { is_active: false });
    return this.findOne(id);
  }

  /** El código es único por tienda, también entre las desactivadas. */
  private async assertCodeAvailable(
    code: string,
    except_id?: number,
  ): Promise<void> {
    const existing = await this.prisma.cash_registers.findFirst({
      where: { code, ...(except_id != null && { id: { not: except_id } }) },
      select: { id: true, name: true, is_active: true },
    });
    if (!existing) return;
    if (existing.is_active) {
      throw new ConflictException(
        `Ya existe una caja registradora con el código "${code}"`,
      );
    }
    throw new VendixHttpException(
      ErrorCodes.CASH_REGISTER_CODE_INACTIVE_001,
      `El código "${code}" es de la caja "${existing.name}", que está desactivada. Actívala de nuevo o usa otro código.`,
      { register_id: existing.id, register_name: existing.name },
    );
  }

  /**
   * QUI-1509 — una caja con turno abierto no se desactiva. El candado de la fila
   * choca con el de `openSession` (`FOR SHARE`): quien llega segundo ve lo que
   * dejó el primero, así que no puede quedar un turno en una caja desactivada.
   */
  private async deactivate(
    id: number,
    data: UpdateCashRegisterDto,
  ): Promise<void> {
    const store_id = this.storeId;
    await this.prisma.$transaction(async (tx: any) => {
      const locked: { id: number; name: string }[] = await tx.$queryRaw`
        SELECT id, name FROM cash_registers
        WHERE id = ${id} AND store_id = ${store_id}
        FOR UPDATE
      `;
      if (!locked.length) {
        throw new NotFoundException('Caja registradora no encontrada');
      }

      const session = await tx.cash_register_sessions.findFirst({
        where: { cash_register_id: id, store_id, status: 'open' },
        select: {
          id: true,
          opened_by_user: { select: { first_name: true, last_name: true } },
        },
      });
      if (session) {
        const opened_by =
          [session.opened_by_user?.first_name, session.opened_by_user?.last_name]
            .filter(Boolean)
            .join(' ') || null;
        throw new VendixHttpException(
          ErrorCodes.CASH_REGISTER_OPEN_SESSION_001,
          `La caja "${locked[0].name}" tiene un turno abierto${opened_by ? ` de ${opened_by}` : ''}. Ciérralo antes de desactivarla.`,
          { session_id: session.id, opened_by },
        );
      }

      await tx.cash_registers.updateMany({ where: { id, store_id }, data });
    });
  }
}
