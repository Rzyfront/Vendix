import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { NotificationsSettingsDto } from './settings-schemas.dto';
import { getDefaultStoreSettings } from '../defaults/default-store-settings';

const invalid = async (payload: Record<string, unknown>) =>
  (await validate(plainToInstance(NotificationsSettingsDto, payload))).map((e) => e.property);

describe('NotificationsSettingsDto · recordatorios de tareas (F1)', () => {
  it('acepta los extremos de los rangos', async () => {
    expect(await invalid({ task_due_soon_minutes: 5, daily_digest_hour: 0 })).toEqual([]);
    expect(await invalid({ task_due_soon_minutes: 1440, daily_digest_hour: 23 })).toEqual([]);
  });

  it('rechaza minutos fuera de 5-1440 o con decimales', async () => {
    expect(await invalid({ task_due_soon_minutes: 4 })).toEqual(['task_due_soon_minutes']);
    expect(await invalid({ task_due_soon_minutes: 1441 })).toEqual(['task_due_soon_minutes']);
    expect(await invalid({ task_due_soon_minutes: 30.5 })).toEqual(['task_due_soon_minutes']);
  });

  it('rechaza una hora fuera de 0-23', async () => {
    expect(await invalid({ daily_digest_hour: -1 })).toEqual(['daily_digest_hour']);
    expect(await invalid({ daily_digest_hour: 24 })).toEqual(['daily_digest_hour']);
  });

  it('una tienda nueva arranca con 60 minutos y resumen a las 7', () => {
    expect(getDefaultStoreSettings().notifications).toMatchObject({
      task_due_soon_minutes: 60,
      daily_digest_hour: 7,
    });
  });
});

describe('NotificationsSettingsDto · días de anticipación de membresías (QUI-1196)', () => {
  it('acepta de 1 a 30 días', async () => {
    expect(await invalid({ membership_expiring_days: 1 })).toEqual([]);
    expect(await invalid({ membership_expiring_days: 30 })).toEqual([]);
  });

  it('rechaza 0, más de 30 o decimales', async () => {
    expect(await invalid({ membership_expiring_days: 0 })).toEqual(['membership_expiring_days']);
    expect(await invalid({ membership_expiring_days: 31 })).toEqual(['membership_expiring_days']);
    expect(await invalid({ membership_expiring_days: 2.5 })).toEqual(['membership_expiring_days']);
  });

  it('una tienda arranca con los 3 días que el aviso usaba fijos', () => {
    expect(getDefaultStoreSettings().notifications?.membership_expiring_days).toBe(3);
  });
});
