import { PATH_METADATA } from '@nestjs/common/constants';
import { AnalyticsController } from './analytics.controller';
import { ResponseService } from '../../../common/responses/response.service';

describe('AnalyticsController reservation fees report (QUI-1015)', () => {
  it('expone los endpoints de lista y export con permiso de lectura', () => {
    expect(Reflect.getMetadata(PATH_METADATA, AnalyticsController.prototype.getReservationFeesRetained)).toBe('sales/reservation-fees');
    expect(Reflect.getMetadata(PATH_METADATA, AnalyticsController.prototype.exportReservationFeesRetained)).toBe('sales/reservation-fees/export');
  });

  it('la lista devuelve las filas del servicio', async () => {
    const rows = [{ order_number: 'GR-1' }];
    const service = { getRetainedFees: jest.fn().mockResolvedValue({ rows, summary: {} }) };
    const controller = new AnalyticsController(
      null!, null!, null!, null!, null!, null!, null!, null!, null!, null!,
      new ResponseService(), null!, service as never, null!, { describe: jest.fn().mockResolvedValue([]) } as any);
    const res = await controller.getReservationFeesRetained({} as never);
    expect(res.data).toEqual(rows);
  });
});
