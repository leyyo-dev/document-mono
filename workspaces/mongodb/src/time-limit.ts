import { DocumentTimeoutError } from '@leyyo/document';

/**
 * Ends a call of the store at its limit. The driver of MongoDB 7 has no limit of a whole operation
 * (its `timeoutMS` has no effect), `socketTimeoutMS` bounds one wait for the server, and a
 * retryable read or write waits that long twice. So the call races a timer: past it the caller gets
 * its error and what the driver still answers is dropped.
 * @param limitMs the limit in milliseconds; none without it.
 * @param params what the error carries.
 * @throws {DocumentTimeoutError} When it runs out of time.
 */
export async function withinLimit<T>(
  limitMs: number | undefined,
  params: () => Readonly<Record<string, unknown>>,
  work: () => Promise<T>,
): Promise<T> {
  if (limitMs === undefined) {
    return work();
  }
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new DocumentTimeoutError({ ...params(), timeoutMs: limitMs }));
        }, limitMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
