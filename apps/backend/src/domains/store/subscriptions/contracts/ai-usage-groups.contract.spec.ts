import {
  AI_USAGE_GROUPS,
  USAGE_GROUP_QUOTA,
  resolveUsageGroup,
} from './ai-usage-groups.contract';

describe('USAGE_GROUP_QUOTA', () => {
  it('la búsqueda semántica no muestra cupo: los embeddings no se cobran ni se topan', () => {
    expect(AI_USAGE_GROUPS).toContain('semantic_search');
    expect(USAGE_GROUP_QUOTA.semantic_search).toBeNull();
  });

  it('las apps de embeddings se agrupan en búsqueda semántica, sin cupo', () => {
    expect(resolveUsageGroup('agent_knowledge_embeddings', 'rag_embeddings')).toBe(
      'semantic_search',
    );
    expect(USAGE_GROUP_QUOTA.semantic_search).toBeNull();
  });

  it('trabajos y voz salen del saldo único de IA, sin cupo propio (QUI-1477)', () => {
    expect(USAGE_GROUP_QUOTA.jobs).toBeNull();
    expect(USAGE_GROUP_QUOTA.voice).toBeNull();
  });

  it('el asistente y los textos conservan su barra de cupo', () => {
    expect(USAGE_GROUP_QUOTA.assistant).toEqual({
      feature: 'streaming_chat',
      unit: 'messages',
    });
    expect(USAGE_GROUP_QUOTA.text_generation).toEqual({
      feature: 'text_generation',
      unit: 'tokens',
    });
  });
});
