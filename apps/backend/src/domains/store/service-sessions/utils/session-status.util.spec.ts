import { service_session_status_enum } from '@prisma/client';
import { ACTIVE_SERVICE_SESSION_STATUSES } from './session-status.util';

describe('ACTIVE_SERVICE_SESSION_STATUSES (QUI-1192, revisión r5)', () => {
  it('solo usa valores del enum de Prisma (un valor fuera del enum rompe la consulta en runtime)', () => {
    const valid = Object.values(service_session_status_enum) as string[];
    for (const status of ACTIVE_SERVICE_SESSION_STATUSES) expect(valid).toContain(status);
    expect(ACTIVE_SERVICE_SESSION_STATUSES).toEqual(['open', 'paused']);
  });
});
