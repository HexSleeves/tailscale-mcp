export async function withHttpTimeout<T>(
  operation: string,
  timeoutMs: number,
  request: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    return await request(signal);
  } catch (error) {
    if (signal.aborted) {
      throw new Error(`${operation} timed out after ${timeoutMs} ms`);
    }
    throw error;
  }
}
