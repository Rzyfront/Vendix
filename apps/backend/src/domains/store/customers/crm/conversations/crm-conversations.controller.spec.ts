import { HTTP_CODE_METADATA } from '@nestjs/common/constants';
import { PERMISSIONS_KEY } from '../../../../auth/decorators/permissions.decorator';
import { CrmConversationsController } from './crm-conversations.controller';

/**
 * Permission per endpoint (S7). `assign` also widens visibility to the whole
 * store inside the service, so it must never guard anything else.
 */
describe('CrmConversationsController · permisos', () => {
  const permissionsOf = (handler: keyof CrmConversationsController) =>
    Reflect.getMetadata(
      PERMISSIONS_KEY,
      CrmConversationsController.prototype[handler],
    );

  it.each([
    ['list', 'store:crm_inbox:read'],
    ['stats', 'store:crm_inbox:read'],
    ['stream', 'store:crm_inbox:read'],
    ['findOne', 'store:crm_inbox:read'],
    ['messages', 'store:crm_inbox:read'],
    ['markRead', 'store:crm_inbox:read'],
    ['markAllRead', 'store:crm_inbox:read'],
    ['send', 'store:crm_inbox:manage'],
    ['uploadAttachment', 'store:crm_inbox:manage'],
    ['addNote', 'store:crm_inbox:manage'],
    ['close', 'store:crm_inbox:manage'],
    ['reopen', 'store:crm_inbox:manage'],
    ['assign', 'store:crm_inbox:assign'],
  ] as const)('%s exige %s', (handler, permission) => {
    expect(permissionsOf(handler)).toEqual([permission]);
  });

  it('enviar responde 202: el mensaje queda en cola, no enviado', () => {
    expect(
      Reflect.getMetadata(
        HTTP_CODE_METADATA,
        CrmConversationsController.prototype.send,
      ),
    ).toBe(202);
  });
});

describe('CrmConversationsController · nota interna (QUI-1254 r1 H2)', () => {
  it('pasa el client_request_id de la nota al servicio para no guardarla dos veces', async () => {
    const service = { addNote: jest.fn().mockResolvedValue({ id: 801 }) };
    const response = { created: jest.fn((data: unknown) => ({ data })) };
    const controller = new CrmConversationsController(
      service as never,
      response as never,
      {} as never,
    );

    await controller.addNote(1, { body: 'nota', client_request_id: 'req-note-0001' });
    await controller.addNote(1, { body: 'nota sin id' });

    expect(service.addNote.mock.calls).toEqual([
      [1, 'nota', 'req-note-0001'],
      [1, 'nota sin id', undefined],
    ]);
    expect(response.created).toHaveBeenCalledWith({ id: 801 });
  });
});
