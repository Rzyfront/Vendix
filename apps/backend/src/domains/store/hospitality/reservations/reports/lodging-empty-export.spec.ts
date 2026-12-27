import type { Response } from 'express';
import { ResponseService } from '@common/responses/response.service';
import { LodgingCancellationsController } from './cancellations.controller';
import { LodgingFonturController } from './fontur.controller';

/** QUI-1354 — an empty hospitality report warns instead of downloading a blank file. */
describe('hospitality exports without data', () => {
  const response = () => ({ set: jest.fn(), end: jest.fn(), send: jest.fn() });
  const totals = { cancellations: 0, no_shows: 0, lost_amount: 0, penalty_amount: 0 };

  it('refuses cancellations without rows', async () => {
    const get = jest.fn().mockResolvedValue({ rows: [], totals, timezone: 'America/Bogota' });
    const controller = new LodgingCancellationsController({ get } as never, new ResponseService());
    const res = response();
    await expect(controller.export({} as never, res as unknown as Response)).rejects.toMatchObject({
      errorCode: 'REPORT_EXPORT_EMPTY',
    });
    expect(res.end).not.toHaveBeenCalled();
    expect(res.send).not.toHaveBeenCalled();
  });

  it('refuses a Fontur quarter without documents nor base', async () => {
    const get = jest.fn().mockResolvedValue({
      lines: [], totals: { documents: 0, base: 0 }, quarter: 1, year: 2026, timezone: 'America/Bogota',
    });
    const controller = new LodgingFonturController({ get } as never, new ResponseService());
    const res = response();
    await expect(controller.export({} as never, res as unknown as Response)).rejects.toMatchObject({
      errorCode: 'REPORT_EXPORT_EMPTY',
    });
    expect(res.end).not.toHaveBeenCalled();
    expect(res.send).not.toHaveBeenCalled();
  });
});
