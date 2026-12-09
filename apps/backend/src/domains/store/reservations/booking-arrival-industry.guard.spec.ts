import { ExecutionContext, Logger } from '@nestjs/common';
import { BookingArrivalIndustryGuard } from './booking-arrival-industry.guard';

describe('BookingArrivalIndustryGuard', () => {
  const stores = { findUnique: jest.fn() };
  const contextFor = (user: unknown) =>
    ({ switchToHttp: () => ({ getRequest: () => ({ user }) }) }) as unknown as ExecutionContext;
  const guard = new BookingArrivalIndustryGuard({ stores } as any);

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  it.each([[['service']], [['retail', 'restaurant', 'service']], [['hospitality']], [['restaurant', 'hospitality']]])(
    'allows stores with service or hospitality %j',
    async (industries) => {
      stores.findUnique.mockResolvedValue({ industries });
      await expect(guard.canActivate(contextFor({ store_id: 106 }))).resolves.toBe(true);
      expect(stores.findUnique).toHaveBeenCalledWith({ where: { id: 106 }, select: { industries: true } });
    },
  );

  it.each([[[]], [['retail']], [['retail', 'restaurant']], [['gym', 'construction']]])(
    'rejects stores without service nor hospitality %j with 403 BOOKING_ARRIVAL_INDUSTRY_001',
    async (industries) => {
      stores.findUnique.mockResolvedValue({ industries });
      const error = await guard.canActivate(contextFor({ store_id: 3 })).catch((value) => value);
      expect(error.getStatus()).toBe(403);
      expect(error.errorCode).toBe('BOOKING_ARRIVAL_INDUSTRY_001');
    },
  );

  it('passes through without store context or with an unknown store (other layers own those errors)', async () => {
    await expect(guard.canActivate(contextFor(undefined))).resolves.toBe(true);
    expect(stores.findUnique).not.toHaveBeenCalled();
    stores.findUnique.mockResolvedValue(null);
    await expect(guard.canActivate(contextFor({ store_id: 9 }))).resolves.toBe(true);
  });
});
