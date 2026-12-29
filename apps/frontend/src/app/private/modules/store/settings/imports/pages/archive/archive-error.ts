import { parseApiErrorAsync } from '../../../../../../../core/utils/parse-api-error';

/** Refusals the server explains in words for the person; anything else is a failure to try again. */
const EXPLAINED: readonly number[] = [400, 403, 404, 409, 422];

/** What the server says of the refusal, or `fallback`. */
export async function archiveErrorText(error: unknown, fallback: string): Promise<string> {
  const status = (error as { status?: number })?.status ?? 0;
  const { devMessage } = await parseApiErrorAsync(error);
  return EXPLAINED.includes(status) && typeof devMessage === 'string' && devMessage ? devMessage : fallback;
}
