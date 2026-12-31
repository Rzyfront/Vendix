import { NotFoundException } from '@nestjs/common';
import { ArticlesService } from './articles.service';

const article = (status: string) => ({
  id: 7, slug: 'tarjeta-de-fidelidad', status, content: 'Texto', cover_image_url: null, view_count: 3,
});

function setup(row: ReturnType<typeof article> | null) {
  const help_articles = { findUnique: jest.fn().mockResolvedValue(row), update: jest.fn() };
  const s3 = { signUrl: jest.fn(), signMarkdownContent: jest.fn(async (text: string) => text) };
  return { help_articles, service: new ArticlesService({ help_articles } as never, s3 as never) };
}

describe('Centro de ayuda · leer un artículo por su dirección', () => {
  it('publicado: se lee y cuenta la visita', async () => {
    const { service, help_articles } = setup(article('PUBLISHED'));
    await expect(service.findBySlug('tarjeta-de-fidelidad')).resolves.toMatchObject({ content: 'Texto', view_count: 4 });
    expect(help_articles.update).toHaveBeenCalledTimes(1);
  });

  it.each([['en borrador', article('DRAFT')], ['archivado', article('ARCHIVED')], ['que no existe', null]])(
    '%s: no se encuentra ni cuenta visitas',
    async (_, row) => {
      const { service, help_articles } = setup(row);
      await expect(service.findBySlug('tarjeta-de-fidelidad')).rejects.toBeInstanceOf(NotFoundException);
      expect(help_articles.update).not.toHaveBeenCalled();
    },
  );
});
