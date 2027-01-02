import { type ParsedApiError, parseApiErrorAsync } from '../../../../../../../core/utils/parse-api-error';

/** Refusals the server explains in words for the person; anything else is a failure to try again. */
const EXPLAINED: readonly number[] = [400, 403, 404, 409, 422];
/** A failure of ours the server also explains; any other 503 is of the way there. */
const EXPLAINED_CODE = 'IMPORT_INFRA_UNAVAILABLE';

/** What the server says of the refusal, or `fallback`, and its details. */
export async function archiveError(error: unknown, fallback: string): Promise<{ text: string; details: ParsedApiError['details'] }> {
  const status = (error as { status?: number })?.status ?? 0;
  const { devMessage, details, errorCode } = await parseApiErrorAsync(error);
  const explained = EXPLAINED.includes(status) || errorCode === EXPLAINED_CODE;
  return { text: explained && typeof devMessage === 'string' && devMessage ? devMessage : fallback, details };
}

/** What the server says of the refusal, or `fallback`. */
export const archiveErrorText = async (error: unknown, fallback: string): Promise<string> =>
  (await archiveError(error, fallback)).text;
