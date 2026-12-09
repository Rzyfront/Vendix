import { VendixHttpException } from '../../../common/errors/vendix-http.exception';
import { ErrorCodes } from '../../../common/errors/error-codes';
import { replayFailureFrame } from './chat-stream-replay';

/**
 * QUI-1199 r8 H10 · The AI balance can run out in the middle of a turn (the
 * engine checks it on every provider call). The frame keeps that code, so the
 * design panels offer a better plan instead of a generic interruption.
 */
describe('replayFailureFrame', () => {
  const logger = { error: jest.fn() };

  beforeEach(() => logger.error.mockClear());

  it('keeps AI_POOL_001 with its message', () => {
    const frame = replayFailureFrame(new VendixHttpException(ErrorCodes.AI_POOL_001), logger);

    expect(frame.type).toBe('error');
    expect(frame.error_code).toBe('AI_POOL_001');
    expect(frame.error).toBeTruthy();
    expect(frame.error).not.toContain('se interrumpió');
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('any other fault stays the generic interruption, logged', () => {
    const frame = replayFailureFrame(new Error('boom'), logger);

    expect(frame).toEqual({
      type: 'error',
      error: 'La respuesta se interrumpió. Consulta el objetivo o la conversación antes de reintentar.',
    });
    expect(logger.error).toHaveBeenCalled();
  });
});
