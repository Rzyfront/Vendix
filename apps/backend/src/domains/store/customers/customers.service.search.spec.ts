import { user_state_enum } from '@prisma/client';
import { CustomersService } from './customers.service';

/**
 * QUI-1067: el buscador de clientes (selector de huésped de reservas, POS y
 * listado de Clientes) debe encontrar a un cliente por nombre y apellido
 * juntos. La condición nueva se AGREGA al OR existente: lo que hoy se
 * encuentra se sigue encontrando y el scope base no cambia.
 */
describe('CustomersService.findAll — búsqueda por nombre completo', () => {
  const STORE = 7;

  function build() {
    const users = {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
    };
    const service = new CustomersService({ users } as never, {} as never);
    return { service, users };
  }

  async function whereFor(search?: string) {
    const { service, users } = build();
    await service.findAll(STORE, { search } as never);
    const where = users.findMany.mock.calls[0][0].where;
    expect(users.count.mock.calls[0][0].where).toBe(where);
    return where;
  }

  function expectBaseScope(where: any) {
    expect(where.store_users).toEqual({ some: { store_id: STORE } });
    expect(where.user_roles).toEqual({
      some: { roles: { name: 'customer' } },
    });
    expect(where.state).toEqual({ not: user_state_enum.archived });
  }

  const wordsCondition = (words: string[]) => ({
    AND: words.map((word) => ({
      OR: [
        { first_name: { contains: word, mode: 'insensitive' } },
        { last_name: { contains: word, mode: 'insensitive' } },
      ],
    })),
  });

  it('con «Sebastián Torres» el OR incluye el AND de palabras sobre nombre/apellido', async () => {
    const where = await whereFor('Sebastián Torres');

    expect(where.OR).toContainEqual(wordsCondition(['Sebastián', 'Torres']));
    // Las condiciones de hoy siguen ahí, con la cadena completa.
    expect(where.OR).toContainEqual({
      first_name: { contains: 'Sebastián Torres', mode: 'insensitive' },
    });
    expect(where.OR).toContainEqual({
      email: { contains: 'Sebastián Torres', mode: 'insensitive' },
    });
    expect(where.OR).toHaveLength(8);
    expectBaseScope(where);
  });

  it('separa por cualquier cantidad de espacios e ignora los de los extremos', async () => {
    const where = await whereFor('  torres   sebastián ');

    expect(where.OR).toContainEqual(wordsCondition(['torres', 'sebastián']));
  });

  it('con una sola palabra busca también el usuario de WhatsApp en ESTA tienda, sin el AND de palabras', async () => {
    const where = await whereFor('Torres');

    expect(where.OR).toHaveLength(8);
    expect(where.OR).toContainEqual({
      store_users: {
        some: { store_id: STORE, whatsapp_username: { contains: 'torres' } },
      },
    });
    expect(where.OR.some((c: any) => 'AND' in c)).toBe(false);
    expect(where.OR[0]).toEqual({
      first_name: { contains: 'Torres', mode: 'insensitive' },
    });
    expectBaseScope(where);
  });

  it('sin búsqueda no hay OR y el scope base sigue presente', async () => {
    const where = await whereFor(undefined);

    expect(where.OR).toBeUndefined();
    expect(where.AND).toBeUndefined();
    expectBaseScope(where);
  });
});
