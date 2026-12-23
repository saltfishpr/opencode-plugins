export const MAX_RETRIES = 4;
export const retryDelay = (attempt: number) => Math.min(8, 0.5 * 2 ** (attempt - 1));
