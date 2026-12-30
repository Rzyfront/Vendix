import { readFileSync } from 'fs';
import { join } from 'path';
import { seedPermissionsAndRoles } from '../../../prisma/seeds/permissions-roles.seed';
import { fakeSeedClient } from '../../testing/fake-seed-client';
import {
  LEARNING_INDUSTRIES,
  LEARNING_LIMITS,
  LEARNING_ROLES,
  isLearningHref,
  isLearningImageKey,
  isLearningKey,
  learningPublishIssues,
  readLearningContent,
  readLearningExam,
  type LearningSlideInput,
} from './learning-routes.contract';
import { learningScriptHash } from './script-hash';

const ROOT = join(__dirname, '../../../../..');
const read = (path: string) => readFileSync(join(ROOT, path));

const slide = (over: Partial<LearningSlideInput> = {}): LearningSlideInput => ({
  key: '11111111-1111-4111-8111-111111111111',
  kind: 'text',
  title: 'Bienvenida',
  content: {
    version: 1,
    theme: 'brand_dark',
    blocks: [{ id: 'a', type: 'title', text: 'Bienvenidos' }],
  },
  layout: 'image_right',
  effect: 'fade',
  advance: 'auto',
  image_key: null,
  image_alt: '',
  video_id: null,
  script: '',
  ...over,
});
const question = (id: string) => ({
  id,
  question: '¿Cómo se abre una mesa?',
  options: ['Tocándola', 'Apagando la caja'],
  correct: 0,
  explanation: 'Se toca en el plano.',
});

describe('Contrato de rutas de aprendizaje (QUI-1503)', () => {
  it('las tres copias son idénticas', () => {
    const canonical = read('libs/shared-types/learning-routes.ts');
    for (const path of [
      'apps/backend/src/common/learning-routes/learning-routes.contract.ts',
      'apps/frontend/src/app/shared/learning-routes/learning-routes.contract.ts',
    ])
      expect({ path, equal: read(path).equals(canonical) }).toEqual({ path, equal: true });
  });

  it('industrias y roles son los que existen en Vendix', async () => {
    const schema = read('apps/backend/prisma/schema.prisma').toString();
    const values = /enum industry_enum \{([^}]+)\}/.exec(schema)?.[1].trim().split(/\s+/);
    expect([...LEARNING_INDUSTRIES]).toEqual(values);
    const fake = fakeSeedClient();
    await seedPermissionsAndRoles(fake.client as never);
    // El equipo de Vendix y los clientes no aprenden en el panel de una tienda.
    const staff = fake.roles
      .map((role) => role.name as string)
      .filter((name) => name !== 'super_admin' && name !== 'customer');
    expect(LEARNING_ROLES.map(({ key }) => key as string).sort()).toEqual(staff.sort());
  });

  it('al leer una diapositiva solo queda lo que el contrato conoce', () => {
    const result = readLearningContent({
      version: 1,
      theme: 'brand',
      extra: true,
      blocks: [
        { id: 'a', type: 'text', text: '<b>hola</b>', onclick: 'x', style: { size: 900, color: 'red' } },
        { id: 'b', type: 'image', image_key: 'global/learning-routes/images/a.webp', alt: '', image_url: 'https://x' },
      ],
    });
    expect(result).toEqual({
      ok: true,
      content: {
        version: 1,
        theme: 'brand',
        blocks: [
          { id: 'a', type: 'text', text: '<b>hola</b>', style: { size: 96 } },
          { id: 'b', type: 'image', image_key: 'global/learning-routes/images/a.webp', alt: '' },
        ],
      },
    });
  });

  it.each([
    ['otra versión', { version: 2, theme: 'brand', blocks: [] }],
    ['un fondo inventado', { version: 1, theme: '#fff', blocks: [] }],
    ['un bloque desconocido', { version: 1, theme: 'brand', blocks: [{ id: 'a', type: 'html' }] }],
    [
      'bloques repetidos',
      { version: 1, theme: 'brand', blocks: [1, 2].map(() => ({ id: 'a', type: 'text', text: '' })) },
    ],
    [
      'la imagen de una tienda',
      { version: 1, theme: 'brand', blocks: [{ id: 'a', type: 'image', image_key: 'organizations/x/a.webp', alt: '' }] },
    ],
    [
      'un enlace peligroso',
      { version: 1, theme: 'brand', blocks: [{ id: 'a', type: 'button', label: 'Ir', action: 'link', href: 'javascript:alert(1)' }] },
    ],
  ])('rechaza %s', (_label, content) => {
    expect(readLearningContent(content).ok).toBe(false);
  });

  it('enlaces, imágenes y llaves', () => {
    expect(['/admin/pos', 'https://vendix.online/x'].map(isLearningHref)).toEqual([true, true]);
    expect(
      ['//otro.com', '/administrador', 'http://x.com', 'https://a@b.com', '/admin\\x'].map(isLearningHref),
    ).toEqual([false, false, false, false, false]);
    expect(isLearningImageKey('global/learning-routes/../../secreto')).toBe(false);
    expect(isLearningImageKey('global/video-library/thumbnails/1-a.webp')).toBe(true);
    expect(isLearningKey('1')).toBe(false);
  });

  it('un borrador puede tener el examen a medias; publicar no', () => {
    const half = { enabled: true, questions: [question('1')] };
    expect(readLearningExam(half).ok).toBe(true);
    const route = { title: 'Meseros', slides: [slide()] };
    expect(learningPublishIssues({ ...route, exam: half }, new Set())).toHaveLength(1);
    expect(
      learningPublishIssues({ ...route, exam: { ...half, enabled: false } }, new Set()),
    ).toEqual([]);
    const full = { enabled: true, questions: ['1', '2', '3'].map(question) };
    expect(learningPublishIssues({ ...route, exam: full }, new Set())).toEqual([]);
    const unexplained = ['1', '2', '3'].map((id) => ({ ...question(id), explanation: ' ' }));
    expect(
      learningPublishIssues({ ...route, exam: { enabled: true, questions: unexplained } }, new Set()),
    ).toHaveLength(3);
    const tooMany = Array.from({ length: LEARNING_LIMITS.exam_max_questions + 1 }, (_, i) => question(`${i}`));
    expect(readLearningExam({ enabled: true, questions: tooMany }).ok).toBe(false);
    expect(readLearningExam({ enabled: true, questions: [{ ...question('1'), correct: 2 }] }).ok).toBe(false);
  });

  it('para publicar, cada video debe estar publicado y ninguna diapositiva vacía', () => {
    const exam = { enabled: false, questions: [] };
    const empty = slide({ content: { version: 1, theme: 'brand', blocks: [] } });
    const video = slide({ kind: 'video', video_id: 9 });
    expect(learningPublishIssues({ title: ' ', slides: [], exam }, new Set())).toHaveLength(2);
    expect(learningPublishIssues({ title: 'x', slides: [empty], exam }, new Set())).toHaveLength(1);
    expect(learningPublishIssues({ title: 'x', slides: [video], exam }, new Set())).toHaveLength(1);
    expect(learningPublishIssues({ title: 'x', slides: [video], exam }, new Set([9]))).toEqual([]);
  });

  it('la huella del guion no cambia por espacios, sí por una palabra', () => {
    expect(learningScriptHash(' Hola,\n mesero ')).toBe(learningScriptHash('Hola, mesero'));
    expect(learningScriptHash('Hola, mesera')).not.toBe(learningScriptHash('Hola, mesero'));
  });
});
