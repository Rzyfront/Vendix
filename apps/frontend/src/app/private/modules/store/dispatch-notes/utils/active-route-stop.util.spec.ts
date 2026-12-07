import { isActiveRouteStop } from './active-route-stop.util';

describe('isActiveRouteStop (QUI-1130)', () => {
  it('a released or rejected stop no longer holds the remisión', () => {
    expect(isActiveRouteStop({ status: 'released' })).toBe(false);
    expect(isActiveRouteStop({ status: 'rejected' })).toBe(false);
  });

  it('pending, in_progress, delivered and partial stops still hold it', () => {
    for (const status of ['pending', 'in_progress', 'delivered', 'partial']) {
      expect(isActiveRouteStop({ status })).toBe(true);
    }
  });
});
