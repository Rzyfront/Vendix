import {
  assertStoreWhatsappUsernameFree,
  saveStoreWhatsappUsername,
} from './store-whatsapp-username';

interface Link {
  id: number;
  store_id: number;
  user_id: number;
  whatsapp_username: string | null;
  user: { state: string };
}

const STORE_A = 10;
const STORE_B = 20;
const link = (
  id: number,
  store_id: number,
  user_id: number,
  whatsapp_username: string | null,
  state = 'active',
): Link => ({ id, store_id, user_id, whatsapp_username, user: { state } });

function setup(links: Link[]) {
  const db = {
    store_users: {
      findFirst: jest.fn(
        async ({ where }: any) =>
          links.find(
            (row) =>
              row.store_id === where.store_id &&
              row.whatsapp_username === where.whatsapp_username &&
              row.user_id !== where.user_id?.not,
          ) ?? null,
      ),
      update: jest.fn(async ({ where, data }: any) => {
        const key = where.store_id_user_id;
        const row = links.find((item) =>
          key ? item.store_id === key.store_id && item.user_id === key.user_id : item.id === where.id,
        )!;
        return Object.assign(row, data);
      }),
    },
  };
  return { db: db as never, update: db.store_users.update, links };
}

const TAKEN = { errorCode: 'CUST_WHATSAPP_USER_001' };

describe('WhatsApp user of a person in a store (QUI-1257)', () => {
  it('two people of the same store never share it', async () => {
    const t = setup([link(1, STORE_A, 1, 'laura.g'), link(2, STORE_A, 2, null)]);
    await expect(assertStoreWhatsappUsernameFree(t.db, STORE_A, null, 'laura.g')).rejects.toMatchObject(TAKEN);
    await expect(saveStoreWhatsappUsername(t.db, STORE_A, 2, 'laura.g')).rejects.toMatchObject(TAKEN);
    expect(t.update).not.toHaveBeenCalled();
  });

  it('another store may use the same one', async () => {
    const t = setup([link(1, STORE_A, 1, 'laura.g'), link(2, STORE_B, 2, null)]);
    await saveStoreWhatsappUsername(t.db, STORE_B, 2, 'laura.g');
    expect(t.links.map((row) => row.whatsapp_username)).toEqual(['laura.g', 'laura.g']);
  });

  it('saving your own again is not a conflict, and null removes it', async () => {
    const t = setup([link(1, STORE_A, 1, 'laura.g')]);
    await expect(saveStoreWhatsappUsername(t.db, STORE_A, 1, 'laura.g')).resolves.toBeUndefined();
    await saveStoreWhatsappUsername(t.db, STORE_A, 1, null);
    expect(t.links[0].whatsapp_username).toBeNull();
  });

  it('an archived customer gives it up', async () => {
    const t = setup([link(1, STORE_A, 1, 'laura.g', 'archived'), link(2, STORE_A, 2, null)]);
    await assertStoreWhatsappUsernameFree(t.db, STORE_A, 2, 'laura.g');
    await saveStoreWhatsappUsername(t.db, STORE_A, 2, 'laura.g');
    expect(t.links.map((row) => row.whatsapp_username)).toEqual([null, 'laura.g']);
  });

  it('two saves at once: the index answers with the same readable error', async () => {
    const t = setup([link(2, STORE_A, 2, null)]);
    t.update.mockRejectedValueOnce(
      Object.assign(new Error('Unique constraint failed'), {
        code: 'P2002',
        meta: {
          driverAdapterError: {
            cause: { constraint: { index: 'store_users_store_id_whatsapp_username_key' } },
          },
        },
      }),
    );
    await expect(saveStoreWhatsappUsername(t.db, STORE_A, 2, 'laura.g')).rejects.toMatchObject(TAKEN);
  });
});
