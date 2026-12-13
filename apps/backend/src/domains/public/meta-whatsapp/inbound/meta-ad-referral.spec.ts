import { captureMetaAdReferral, parseMetaAdReferral } from './meta-ad-referral';

describe('parseMetaAdReferral (QUI-1216)', () => {
  it('reads the ad of a «Click to WhatsApp» referral', () => {
    expect(
      parseMetaAdReferral({
        referral: {
          source_type: 'ad',
          source_id: ' 1202 ',
          headline: 'Promo',
          source_url: 'https://fb.me/x',
          ctwa_clid: 'clid',
        },
      }),
    ).toEqual({
      source_id: '1202',
      source_type: 'ad',
      headline: 'Promo',
      body: null,
      source_url: 'https://fb.me/x',
      ctwa_clid: 'clid',
    });
  });

  it('ignores messages without referral, page posts and referrals without ad id', () => {
    expect(parseMetaAdReferral({ text: { body: 'hola' } })).toBeNull();
    expect(parseMetaAdReferral(null)).toBeNull();
    expect(
      parseMetaAdReferral({ referral: { source_type: 'post', source_id: '9' } }),
    ).toBeNull();
    expect(parseMetaAdReferral({ referral: { source_type: 'ad' } })).toBeNull();
  });

  it('keeps the ad link only when it is http or https', () => {
    const urlOf = (source_url: unknown) =>
      parseMetaAdReferral({ referral: { source_type: 'ad', source_id: '1', source_url } })
        ?.source_url;
    expect(urlOf('http://fb.me/x')).toBe('http://fb.me/x');
    expect(urlOf('javascript:alert(1)')).toBeNull();
    expect(urlOf('data:text/html,hola')).toBeNull();
    expect(urlOf('fb.me/sin-esquema')).toBeNull();
  });
});

describe('captureMetaAdReferral (QUI-1216)', () => {
  function prismaMock(chatCount = 1) {
    return {
      crm_ads: { upsert: jest.fn().mockResolvedValue({ id: 8 }) },
      crm_ad_chats: { createMany: jest.fn().mockResolvedValue({ count: chatCount }) },
      crm_conversations: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      store_users: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
    };
  }
  const at = new Date('2026-12-10T15:00:00Z');
  const input = {
    store_id: 4,
    conversation_id: 11,
    customer_id: null,
    provider_message_id: 'wamid.1',
    new_contact: true,
    at,
    referral: {
      source_id: '55',
      source_type: 'ad',
      headline: null,
      body: null,
      source_url: null,
      ctwa_clid: null,
    },
  };

  it('never blanks the stored texts of a known ad and skips the customer when there is none', async () => {
    const prisma = prismaMock();

    const result = await captureMetaAdReferral(prisma as never, input);

    expect(result).toEqual({ ad_id: 8, chat_created: true });
    expect(prisma.crm_ads.upsert.mock.calls[0][0].update).toEqual({
      last_seen_at: at,
    });
    expect(prisma.store_users.updateMany).not.toHaveBeenCalled();
  });

  it('reports a duplicate chat (same ad, same conversation) as not created', async () => {
    const prisma = prismaMock(0);

    const result = await captureMetaAdReferral(prisma as never, input);

    expect(result.chat_created).toBe(false);
    expect(prisma.crm_ad_chats.createMany.mock.calls[0][0]).toMatchObject({
      skipDuplicates: true,
    });
  });
});
