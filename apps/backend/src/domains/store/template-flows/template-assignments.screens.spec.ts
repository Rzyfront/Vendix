import { readFileSync } from 'fs';
import { join } from 'path';
import { RequestContextService } from '@common/context/request-context.service';
import { TemplateAssignmentsService } from './template-assignments.service';
import { AUTOMATIC_EMAIL_KEYS, ORDER_TEMPLATE_EVENTS } from './template-flows.types';

// QUI-1199 · E-C6 · «Guardar selección» from Configuración → Notificaciones
// (automatic emails) and Configuración → Ventas (order messages) must never
// answer TEMPLATE_ASSIGNMENT_INVALID: the keys those screens send are the keys
// the API accepts, for both channels, to choose, switch and remove.
const REPO_ROOT = join(__dirname, '../../../../../..');
const SETTINGS = 'apps/frontend/src/app/private/modules/store/settings/general/components';

function screenKeys(file: string, field: 'key' | 'event'): string[] {
  const source = readFileSync(join(REPO_ROOT, SETTINGS, file), 'utf8');
  return [...source.matchAll(new RegExp(`\\b${field}: '([a-z_]+)'`, 'g'))].map((match) => match[1]);
}

describe('TemplateAssignmentsService · pantallas de Notificaciones y Ventas (QUI-1199 · E-C6)', () => {
  const notifications = screenKeys(
    'automatic-email-templates-settings/automatic-email-templates-settings.component.ts',
    'key',
  );
  const sales = screenKeys(
    'order-email-templates-settings/order-email-templates-settings.component.ts',
    'event',
  );

  let store: { template_assignments: Record<string, jest.Mock>; $queryRaw: jest.Mock; $transaction: jest.Mock };
  let service: TemplateAssignmentsService;

  beforeEach(() => {
    store = {
      // r9 H11: the locked write runs on the same client (template row found).
      $queryRaw: jest.fn().mockResolvedValue([{ id: 9 }]),
      $transaction: jest.fn((fn: (tx: unknown) => unknown) => fn(store)),
      template_assignments: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation(({ data }) => Promise.resolve({ id: 1, ...data })),
        update: jest.fn().mockImplementation(({ data }) => Promise.resolve({ id: 1, ...data })),
        delete: jest.fn().mockResolvedValue({}),
      },
    };
    const global = {
      email_templates: { findFirst: jest.fn().mockResolvedValue({ id: 9 }) },
      crm_message_templates: { findFirst: jest.fn().mockResolvedValue({ status: 'APPROVED', components: [] }) },
    };
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 2 } as never);
    service = new TemplateAssignmentsService(store as never, global as never);
  });

  afterEach(() => jest.restoreAllMocks());

  it('las pantallas envían exactamente las claves que acepta la API', () => {
    expect([...notifications].sort()).toEqual([...AUTOMATIC_EMAIL_KEYS].sort());
    expect([...sales].sort()).toEqual([...ORDER_TEMPLATE_EVENTS].sort());
  });

  it.each([
    ...notifications.map((ref) => ['automatic_email', ref, 'email'] as const),
    ...sales.flatMap((ref) => [
      ['order_event', ref, 'email'] as const,
      ['order_event', ref, 'whatsapp'] as const,
    ]),
  ])('%s · %s · %s: elegir, encender y quitar guarda sin error', async (scope, ref, channel) => {
    await expect(service.upsert({ scope, scope_ref: ref, channel, template_id: 9 })).resolves.toMatchObject({
      enabled: false,
    });
    store.template_assignments.findFirst.mockResolvedValue({ id: 5, enabled: false });
    await expect(
      service.upsert({ scope, scope_ref: ref, channel, template_id: 9, enabled: true }),
    ).resolves.toMatchObject({ enabled: true });
    await expect(service.upsert({ scope, scope_ref: ref, channel, template_id: null })).resolves.toBeNull();
    expect(store.template_assignments.delete).toHaveBeenCalledWith({ where: { id: 5 } });
  });

  it('una clave que ninguna pantalla envía sigue respondiendo TEMPLATE_ASSIGNMENT_INVALID', async () => {
    await expect(
      service.upsert({ scope: 'automatic_email', scope_ref: 'order_created', channel: 'email', template_id: 9 }),
    ).rejects.toMatchObject({ errorCode: 'TEMPLATE_ASSIGNMENT_INVALID' });
  });
});
