import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { DeleteTrashItemDto, EmptyTrashDto, TrashQueryDto } from './dto/trash.dto';
import { blockedSentence, reasonOf } from './trash-references';
import { TrashController } from './trash.controller';
import { TrashService } from './trash.service';

const errorsOf = async (type: new () => object, value: object) =>
  (await validate(plainToInstance(type, value), { whitelist: true, forbidNonWhitelisted: true })).map((e) => e.property);

/** QUI-1530 — lo que no necesita base; el borrado se prueba en trash.postgres.integration.spec.ts. */
describe('Papelera de reciclaje', () => {
  it('sin escribir ELIMINAR no se elimina ni se vacía', async () => {
    for (const type of [DeleteTrashItemDto, EmptyTrashDto]) {
      expect(await errorsOf(type, {})).toEqual(['confirmation']);
      expect(await errorsOf(type, { confirmation: 'eliminar' })).toEqual(['confirmation']);
      expect(await errorsOf(type, { confirmation: 'ELIMINAR' })).toEqual([]);
    }
  });

  it('rechaza filtros y cursores que no existen', async () => {
    expect(await errorsOf(TrashQueryDto, { type: 'orders' })).toEqual(['type']);
    // Una receta archivada puede estar solo desactivada: tiene su propia «Eliminar definitiva».
    expect(await errorsOf(TrashQueryDto, { type: 'recipes' })).toEqual(['type']);
    expect(await errorsOf(TrashQueryDto, { page: '2', limit: '20', type: 'products', search: ' x ' })).toEqual([]);
    expect(await errorsOf(EmptyTrashDto, { confirmation: 'ELIMINAR', cursor: 'products;1' })).toEqual(['cursor']);
  });

  it('ver y eliminar piden permisos distintos', () => {
    const of = (name: keyof TrashController) => Reflect.getMetadata(PERMISSIONS_KEY, TrashController.prototype[name]);
    expect(of('list')).toEqual(['store:trash:read']);
    expect(of('deleteOne')).toEqual(['store:trash:delete']);
    expect(of('empty')).toEqual(['store:trash:delete']);
    expect(Reflect.getMetadata('__guards__', TrashController)).toContain(PermissionsGuard);
  });

  it('sin tienda en la sesión no lee nada', async () => {
    const prisma = { $queryRaw: jest.fn() };
    await expect(new TrashService(prisma as never, {} as never).list({ page: 1, limit: 20 })).rejects.toMatchObject({
      errorCode: 'STORE_CONTEXT_001',
    });
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('explica el bloqueo sin nombres de tablas', () => {
    expect(blockedSentence([reasonOf('order_items'), reasonOf('invoice_items'), reasonOf('algo_nuevo')])).toBe(
      'No se puede eliminar porque tiene facturas o documentos, ventas y otros registros que dependen de él.',
    );
    expect(blockedSentence([reasonOf('order_items'), reasonOf('orders')])).toBe('No se puede eliminar porque tiene ventas.');
  });
});
