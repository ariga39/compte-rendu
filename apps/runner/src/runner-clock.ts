export const currentIso = () => new Date().toISOString();

export const currentEpochMillis = () => Date.now();

export const delayMillis = (millis: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, millis);
  });

const networkRetryDelays = [2_000, 5_000];

export const waitForNetworkRetry = async (retry: number, signal?: AbortSignal) => {
  const delay = networkRetryDelays[retry];
  if (delay === undefined || signal?.aborted) return false;
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(
      () => {
        signal?.removeEventListener('abort', cancel);
        resolve(true);
      },
      delay + Math.random() * 500,
    );
    const cancel = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal?.addEventListener('abort', cancel, { once: true });
  });
};
