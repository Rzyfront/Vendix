import {
  AgentProgressGuard,
  AgentTaskMemory,
  CARRIED_READ_MAX_AGE_MS,
  MAX_REPEATED_ROUNDS,
  MAX_ROUNDS_WITHOUT_NEWS,
  parseTaskMemory,
  REPEATED_READ_MAX_AGE_MS,
} from './agent-task-memory';

const NOW = Date.parse('2026-12-24T10:00:00Z');
const all = new Set(['find_products', 'get_order']);
const next = (memory: AgentTaskMemory, now = NOW) =>
  new AgentTaskMemory(
    parseTaskMemory(JSON.parse(JSON.stringify(memory.record(now)))),
    now,
  );

describe('AgentTaskMemory', () => {
  it('hands back the same read of this turn, whatever the order of its fields', () => {
    const memory = new AgentTaskMemory();
    memory.remember('get_order', { a: 1, b: 2 }, 'R', { x: 1 }, NOW);
    expect(memory.recall('get_order', { b: 2, a: 1 }, NOW)?.content).toBe('R');
    expect(memory.recall('get_order', { a: 2, b: 2 }, NOW)).toBeNull();
    expect(
      memory.recall(
        'get_order',
        { a: 1, b: 2 },
        NOW + REPEATED_READ_MAX_AGE_MS,
      ),
    ).toBeNull();
  });

  it('shows the next turn what was read, but reads it again if asked', () => {
    const first = new AgentTaskMemory();
    first.remember('get_order', { id: 1 }, 'total 5000', {}, NOW);
    const second = next(first);
    expect(second.render(all, NOW)).toContain('total 5000');
    expect(second.recall('get_order', { id: 1 }, NOW)).toBeNull();
  });

  it('hides what the person can no longer use, and old readings', () => {
    const first = new AgentTaskMemory();
    first.remember('get_order', { id: 1 }, 'total 5000', {}, NOW);
    expect(next(first).render(new Set(['find_products']), NOW)).toBeNull();
    const late = NOW + CARRIED_READ_MAX_AGE_MS;
    expect(
      new AgentTaskMemory(first.record(NOW), late).render(all, late),
    ).toBeNull();
  });

  it('checks earlier readings once per turn and drops them all after a write', () => {
    const first = new AgentTaskMemory();
    first.remember('get_order', { id: 1 }, 'R', {}, NOW);
    const second = next(first);
    expect(second.takeUnverified()).toHaveLength(1);
    expect(second.takeUnverified()).toHaveLength(0);
    second.remember('get_order', { id: 2 }, 'R', {}, NOW);
    second.forgetReadings();
    expect(second.record(NOW)).toBeNull();
  });

  it('spots an already asked question once, then lets it through', () => {
    const first = new AgentTaskMemory();
    first.noteAsked(['¿Queso es el rallado?']);
    expect(first.repeatedQuestions(['¿Queso es el rallado?'])).toEqual([]);
    expect(first.record(NOW)?.awaiting_answer).toBe(true);
    const second = next(first);
    expect(second.render(all, NOW)).toContain('¿Queso es el rallado?');
    const ask = ['queso es el RALLADO', '¿Qué harina?'];
    expect(second.repeatedQuestions(ask)).toEqual(['queso es el RALLADO']);
    expect(second.repeatedQuestions(ask)).toEqual([]);
    expect(second.record(NOW)?.awaiting_answer).toBe(false);
  });

  it('stays bounded, newest first, and never cuts an answer', () => {
    const memory = new AgentTaskMemory();
    memory.remember('get_order', { id: 0 }, 'x'.repeat(21_000), {}, NOW + 99);
    for (let id = 1; id <= 30; id++)
      memory.remember('get_order', { id }, 'x'.repeat(4000), {}, NOW + id);
    const { readings } = memory.record(NOW)!;
    expect(readings.map((r) => r.args.id)).toEqual([24, 25, 26, 27, 28, 29, 30]);
    expect(readings.every((r) => r.content.length === 4000)).toBe(true);
  });

  it('keeps a whole product list with doubts, the largest the model may see', () => {
    const memory = new AgentTaskMemory();
    const args = { items: Array.from({ length: 34 }, (_, n) => `producto ${n}`) };
    memory.remember('find_products', args, 'x'.repeat(16_000), {}, NOW);
    expect(next(memory).render(all, NOW)).toContain('x'.repeat(16_000));
  });

  it('remembers every question of the longest round', () => {
    const memory = new AgentTaskMemory();
    const questions = Array.from({ length: 50 }, (_, n) => `¿Duda ${n}?`);
    memory.noteAsked(questions);
    expect(next(memory).repeatedQuestions(questions)).toEqual(questions);
  });

  it('ignores a malformed stored row', () => {
    for (const bad of [null, 'x', {}, { schema_version: '2' }])
      expect(parseTaskMemory(bad)).toBeNull();
  });
});

describe('AgentProgressGuard', () => {
  const round = (args: object, content: object) => [
    {
      tool: 'get_order',
      args: JSON.stringify(args),
      content: JSON.stringify(content),
    },
  ];
  const run = (guard: AgentProgressGuard, times: number, make: (n: number) => any) =>
    Array.from({ length: times }, (_, n) => guard.recordRound(make(n)));

  it('never stops while something new arrives', () => {
    expect(
      run(new AgentProgressGuard(), 40, (n) => round({ n }, { data: n })),
    ).not.toContain('stop');
    // The same query whose answer changes is following something, not a loop.
    expect(
      run(new AgentProgressGuard(), 40, (n) => round({}, { data: n })),
    ).not.toContain('stop');
  });

  it('warns and then stops a repeated query, ignoring per-call references', () => {
    const verdicts = run(new AgentProgressGuard(), 1 + MAX_REPEATED_ROUNDS, (n) =>
      round({}, { data: 1, evidence_refs: [`tool_call:${n}`] }),
    );
    expect(verdicts).toEqual(['ok', 'ok', 'warn', 'stop']);
  });

  it('compares the data of a summarized answer, not its reference', () => {
    const summarized = (hash: (n: number) => string) => (n: number) => [
      {
        ...round({}, { data: { artifact_ref: { result_id: `r${n}` } } })[0],
        data_hash: hash(n),
      },
    ];
    expect(
      run(new AgentProgressGuard(), 4, summarized(() => 'same')),
    ).toEqual(['ok', 'ok', 'warn', 'stop']);
    // The summary looks alike, but the data behind it is moving.
    expect(
      run(new AgentProgressGuard(), 40, summarized((n) => `h${n}`)),
    ).not.toContain('stop');
  });

  it('gives different queries with nothing new more room', () => {
    const verdicts = run(
      new AgentProgressGuard(),
      1 + MAX_ROUNDS_WITHOUT_NEWS,
      (n) => round({ n }, { data: [] }),
    );
    expect(verdicts.indexOf('stop')).toBe(MAX_ROUNDS_WITHOUT_NEWS);
    expect(verdicts).toContain('warn');
  });

  it('one new answer in the round starts the count again', () => {
    const guard = new AgentProgressGuard();
    run(guard, 3, () => round({}, { data: 1 }));
    expect(
      guard.recordRound([
        ...round({}, { data: 1 }),
        ...round({ id: 2 }, { data: 2 }),
      ]),
    ).toBe('ok');
    expect(guard.recordRound(round({}, { data: 1 }))).toBe('ok');
  });
});
