import { BadRequestException, NotFoundException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { DispatchNotesService } from './dispatch-notes.service';
import { UpdateDispatchNoteCourierDto } from './dto';

/**
 * QUI-1023 — corrección del domiciliario (`PATCH /store/dispatch-notes/:id/courier`).
 * El scoping por tienda lo hace StorePrismaService: una remisión de otra
 * tienda no aparece en `findFirst` y responde "no encontrada".
 */
describe('DispatchNotesService.updateCourierName (QUI-1023)', () => {
  let prismaMock: any;
  let service: DispatchNotesService;

  const noteWith = (status: string) => ({
    id: 5,
    status,
    courier_name: 'Viejo',
    customer_name: 'Ana',
    customer: null,
  });

  beforeEach(() => {
    prismaMock = {
      dispatch_notes: {
        findFirst: jest.fn(),
        update: jest
          .fn()
          .mockImplementation(({ data }: any) =>
            Promise.resolve({ id: 5, ...data }),
          ),
      },
    };
    service = new DispatchNotesService(
      prismaMock,
      {} as any,
      {} as any,
      { emit: jest.fn() } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      undefined,
    );
  });

  it.each(['delivered', 'invoiced'])(
    'remisión %s: guarda el nombre recortado',
    async (status) => {
      prismaMock.dispatch_notes.findFirst.mockResolvedValue(noteWith(status));

      const result: any = await service.updateCourierName(5, {
        courier_name: '  Juan Pérez  ',
      });

      expect(prismaMock.dispatch_notes.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 5 },
          data: expect.objectContaining({ courier_name: 'Juan Pérez' }),
        }),
      );
      expect(result.courier_name).toBe('Juan Pérez');
      expect(prismaMock.dispatch_notes.update.mock.calls[0][0].data).not.toHaveProperty('status');
    },
  );

  it.each([[''], ['   '], [null]])(
    'vacío (%p) borra el domiciliario (null)',
    async (value) => {
      prismaMock.dispatch_notes.findFirst.mockResolvedValue(noteWith('delivered'));

      await service.updateCourierName(5, { courier_name: value as any });

      expect(prismaMock.dispatch_notes.update.mock.calls[0][0].data.courier_name).toBeNull();
    },
  );

  it('anulada: rechaza y no escribe', async () => {
    prismaMock.dispatch_notes.findFirst.mockResolvedValue(noteWith('voided'));

    await expect(
      service.updateCourierName(5, { courier_name: 'Juan' }),
    ).rejects.toThrow(
      new BadRequestException(
        'No se puede cambiar el domiciliario de una remisión anulada',
      ),
    );
    expect(prismaMock.dispatch_notes.update).not.toHaveBeenCalled();
  });

  it.each(['draft', 'confirmed', 'received'])(
    'remisión %s: rechaza (se registra al entregar) y no escribe',
    async (status) => {
      prismaMock.dispatch_notes.findFirst.mockResolvedValue(noteWith(status));

      await expect(
        service.updateCourierName(5, { courier_name: 'Juan' }),
      ).rejects.toThrow(/regístralo al entregarla/);
      expect(prismaMock.dispatch_notes.update).not.toHaveBeenCalled();
    },
  );

  it('remisión de otra tienda (no visible en el scope): no encontrada', async () => {
    prismaMock.dispatch_notes.findFirst.mockResolvedValue(null);

    await expect(
      service.updateCourierName(99, { courier_name: 'Juan' }),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(prismaMock.dispatch_notes.update).not.toHaveBeenCalled();
  });
});

describe('UpdateDispatchNoteCourierDto (QUI-1023)', () => {
  const check = async (body: Record<string, unknown>) => {
    const dto = plainToInstance(UpdateDispatchNoteCourierDto, body);
    return { dto, errors: await validate(dto) };
  };

  it('recorta antes de validar', async () => {
    const { dto, errors } = await check({ courier_name: '  Juan  ' });
    expect(errors).toHaveLength(0);
    expect(dto.courier_name).toBe('Juan');
  });

  it('acepta null', async () => {
    const { errors } = await check({ courier_name: null });
    expect(errors).toHaveLength(0);
  });

  it('rechaza más de 255 caracteres y valores no texto', async () => {
    expect((await check({ courier_name: 'x'.repeat(256) })).errors).toHaveLength(1);
    expect((await check({ courier_name: 123 })).errors).toHaveLength(1);
  });
});
