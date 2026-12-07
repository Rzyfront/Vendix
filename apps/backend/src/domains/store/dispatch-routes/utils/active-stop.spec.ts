import {
  INACTIVE_STOP_STATUSES,
  activeStopWhere,
  isActiveStop,
} from './active-stop';

describe('active-stop (QUI-1130)', () => {
  it('a released or rejected stop no longer reserves the remisión', () => {
    expect(isActiveStop({ status: 'released' })).toBe(false);
    expect(isActiveStop({ status: 'rejected' })).toBe(false);
  });

  it('pending, in_progress, delivered and partial stops still reserve it', () => {
    for (const status of ['pending', 'in_progress', 'delivered', 'partial']) {
      expect(isActiveStop({ status })).toBe(true);
    }
  });

  it('the Prisma filter mirrors the partial unique index', () => {
    expect(INACTIVE_STOP_STATUSES).toEqual(['released', 'rejected']);
    expect(activeStopWhere()).toEqual({
      status: { notIn: ['released', 'rejected'] },
    });
  });
});
