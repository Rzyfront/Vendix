import {
  TEMPLATES_ANY_READ_PERMISSION,
  TEMPLATES_MANAGE_PERMISSIONS,
  TEMPLATES_READ_PERMISSIONS,
} from './templates-module.constant';

describe('templates-module.constant permissions (QUI-1199 H7)', () => {
  it('print also opens for reading with invoicing:read, the permission its old API accepted', () => {
    expect(TEMPLATES_READ_PERMISSIONS.print).toContain('invoicing:read');
    expect(TEMPLATES_READ_PERMISSIONS.email).not.toContain('invoicing:read');
  });

  it('WhatsApp also opens for reading with store:crm_campaigns:send', () => {
    expect(TEMPLATES_READ_PERMISSIONS.whatsapp).toContain('store:crm_campaigns:send');
    expect(TEMPLATES_READ_PERMISSIONS.print).not.toContain('store:crm_campaigns:send');
  });

  it('those permissions never manage', () => {
    for (const permissions of Object.values(TEMPLATES_MANAGE_PERMISSIONS)) {
      expect(permissions).not.toContain('invoicing:read');
      expect(permissions).not.toContain('store:crm_campaigns:send');
    }
  });

  it('the sidebar entry opens with any of them', () => {
    expect(TEMPLATES_ANY_READ_PERMISSION).toEqual(
      jasmine.arrayContaining(['invoicing:read', 'store:crm_campaigns:send']),
    );
  });

  it('r6 H10: managing a channel also opens its tab for reading, as its API accepts', () => {
    for (const channel of ['print', 'email', 'whatsapp'] as const) {
      expect(TEMPLATES_READ_PERMISSIONS[channel]).toEqual(jasmine.arrayContaining([...TEMPLATES_MANAGE_PERMISSIONS[channel]]));
    }
    expect(TEMPLATES_ANY_READ_PERMISSION).toContain('store:templates:manage');
  });
});
