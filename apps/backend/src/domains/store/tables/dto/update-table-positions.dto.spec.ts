import { RequestMethod, ValidationPipe } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { PERMISSIONS_KEY } from '../../../auth/decorators/permissions.decorator';
import { TablesController } from '../tables.controller';
import { TABLE_POSITIONS_MAX, UpdateTablePositionsDto } from './table.dto';

// QUI-1387 — guardado conjunto de las posiciones del plano.
describe('PATCH /store/tables/positions', () => {
  const pipe = new ValidationPipe({
    transform: true,
    whitelist: true,
    forbidNonWhitelisted: true,
  });
  const validate = (positions: unknown) =>
    pipe.transform(
      { positions },
      { type: 'body', metatype: UpdateTablePositionsDto },
    );
  const at = (id: number) => ({ id, pos_x: 0, pos_y: 0 });

  it('accepts a full floor', async () => {
    const positions = Array.from({ length: TABLE_POSITIONS_MAX }, (_, i) =>
      at(i + 1),
    );
    await expect(validate(positions)).resolves.toEqual({ positions });
  });

  it.each([
    ['an empty list', []],
    ['a repeated table', [at(1), at(1)]],
    ['a missing coordinate', [{ id: 1, pos_x: 0 }]],
    ['decimals', [{ id: 1, pos_x: 0.5, pos_y: 0 }]],
    ['other table fields', [{ ...at(1), status: 'available' }]],
    ['a list that is too long', Array.from({ length: 501 }, (_, i) => at(i + 1))],
    ['something that is not a list', undefined],
  ])('rejects %s', async (_name, positions) => {
    await expect(validate(positions)).rejects.toBeDefined();
  });

  it('needs the edit-tables permission and is matched before :id', () => {
    const proto = TablesController.prototype;
    expect(Reflect.getMetadata(PERMISSIONS_KEY, proto.updatePositions)).toEqual(
      Reflect.getMetadata(PERMISSIONS_KEY, proto.update),
    );
    const patches = Object.getOwnPropertyNames(proto)
      .map((name) => (proto as unknown as Record<string, object>)[name])
      .filter(
        (handler) =>
          Reflect.getMetadata(METHOD_METADATA, handler) === RequestMethod.PATCH,
      )
      .map((handler) => Reflect.getMetadata(PATH_METADATA, handler));
    expect(patches).toContain('positions');
    expect(patches.indexOf('positions')).toBeLessThan(patches.indexOf(':id'));
  });
});
