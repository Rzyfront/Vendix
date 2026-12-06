import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Observable, throwError } from 'rxjs';

import { RoutePositionPublisherService } from './route-position-publisher.service';
import { RouteTrackingService } from './route-tracking.service';
import { PublishPositionPoint } from '../interfaces/route-tracking.interface';

/**
 * FQ2 · P1-1 — the global filter now answers escaped Prisma errors with 409/404
 * (they were 500). The publisher stops the driver's GPS on a 404/409 from the
 * route; a data safety-net code must keep retrying, as the 500 did.
 */
describe('RoutePositionPublisherService — stop conditions (FQ2 · P1-1)', () => {
  let service: RoutePositionPublisherService;
  let onFix: (pos: GeolocationPosition) => void;

  const fix = (i: number): GeolocationPosition =>
    ({
      coords: { latitude: 4.6 + i / 1000, longitude: -74.08, accuracy: 5, heading: null, speed: null },
      timestamp: Date.now(),
    }) as unknown as GeolocationPosition;

  const failWith = (status: number, error_code?: string) => (): Observable<unknown> =>
    throwError(() => ({ status, error: { statusCode: status, ...(error_code ? { error_code } : {}) } }));

  async function settle(): Promise<void> {
    for (let i = 0; i < 12; i++) await Promise.resolve();
  }

  async function publishBatch(publishFn: (batch: PublishPositionPoint[]) => Observable<unknown>): Promise<void> {
    service.start(7, publishFn);
    for (let i = 0; i < 20; i++) onFix(fix(i));
    await settle();
  }

  beforeEach(() => {
    spyOn(navigator.geolocation, 'watchPosition').and.callFake(((ok: PositionCallback) => {
      onFix = ok;
      return 1;
    }) as unknown as Geolocation['watchPosition']);
    spyOn(navigator.geolocation, 'clearWatch');
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: RouteTrackingService, useValue: {} },
      ],
    });
    service = TestBed.inject(RoutePositionPublisherService);
  });

  afterEach(() => service.stop());

  it('409 without code (route no longer the driver’s) still stops publishing', async () => {
    await publishBatch(failWith(409));
    expect(service.state()).toBe('idle');
    expect(service.currentRouteId).toBeNull();
  });

  it('404 without code still stops publishing', async () => {
    await publishBatch(failWith(404));
    expect(service.state()).toBe('idle');
  });

  it('409 SYS_DUPLICATE_001 keeps the GPS on and the route active (retry on next tick)', async () => {
    await publishBatch(failWith(409, 'SYS_DUPLICATE_001'));
    expect(service.state()).toBe('active');
    expect(service.currentRouteId).toBe(7);
  });

  it('404 SYS_RECORD_MISSING_001 keeps the GPS on and the route active', async () => {
    await publishBatch(failWith(404, 'SYS_RECORD_MISSING_001'));
    expect(service.state()).toBe('active');
    expect(service.currentRouteId).toBe(7);
  });

  it('403 still stops publishing', async () => {
    await publishBatch(failWith(403, 'SYS_DUPLICATE_001'));
    expect(service.state()).toBe('idle');
  });
});
