import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { CreateOfficialUvtDto, UpdateOfficialUvtDto } from './dto';

/** Colombia no tiene horario de verano: UTC-5 todo el año. */
const BOGOTA_OFFSET_MS = 5 * 60 * 60 * 1000;

/**
 * Años cuya UVT oficial hay que cargar ya: el año en curso siempre, y el
 * siguiente desde diciembre (la DIAN lo publica antes del 1 de enero).
 */
export function missingUvtYears(now: Date, registered: number[]): number[] {
  const bogota = new Date(now.getTime() - BOGOTA_OFFSET_MS);
  const year = bogota.getUTCFullYear();
  const due = bogota.getUTCMonth() === 11 ? [year, year + 1] : [year];
  return due.filter((y) => !registered.includes(y));
}

@Injectable()
export class OfficialUvtService {
  constructor(private readonly globalPrisma: GlobalPrismaService) {}

  async findAll() {
    const rows = await this.globalPrisma.official_uvt_values.findMany({
      orderBy: { year: 'desc' },
    });
    return {
      values: rows.map((row) => ({ ...row, value_cop: Number(row.value_cop) })),
      missing_years: missingUvtYears(
        new Date(),
        rows.map((row) => row.year),
      ),
    };
  }

  async create(dto: CreateOfficialUvtDto, user_id: number | null) {
    // Un año errado (2072 por 2027) no se puede borrar desde la pantalla.
    const max_year =
      new Date(Date.now() - BOGOTA_OFFSET_MS).getUTCFullYear() + 1;
    if (dto.year > max_year) {
      throw new VendixHttpException(
        ErrorCodes.OFFICIAL_UVT_YEAR_INVALID,
        `Solo se puede registrar la UVT hasta el año ${max_year}.`,
      );
    }

    try {
      return await this.globalPrisma.official_uvt_values.create({
        data: {
          year: dto.year,
          value_cop: new Prisma.Decimal(dto.value_cop),
          // Art. 868 ET: la UVT rige por año gravable completo.
          effective_from: new Date(Date.UTC(dto.year, 0, 1)),
          source_ref: dto.source_ref?.trim() || null,
          updated_by: user_id,
        },
      });
    } catch (error) {
      if ((error as { code?: string })?.code === 'P2002') {
        throw new VendixHttpException(
          ErrorCodes.OFFICIAL_UVT_EXISTS,
          `La UVT ${dto.year} ya está registrada. Edítala para cambiar su valor.`,
        );
      }
      throw error;
    }
  }

  async update(year: number, dto: UpdateOfficialUvtDto, user_id: number | null) {
    const { count } = await this.globalPrisma.official_uvt_values.updateMany({
      where: { year },
      data: {
        value_cop: new Prisma.Decimal(dto.value_cop),
        ...(dto.source_ref !== undefined
          ? { source_ref: dto.source_ref.trim() || null }
          : {}),
        updated_by: user_id,
        updated_at: new Date(),
      },
    });
    if (count === 0) {
      throw new VendixHttpException(
        ErrorCodes.OFFICIAL_UVT_NOT_FOUND,
        `La UVT ${year} no está registrada.`,
      );
    }
    return this.globalPrisma.official_uvt_values.findUnique({ where: { year } });
  }
}
