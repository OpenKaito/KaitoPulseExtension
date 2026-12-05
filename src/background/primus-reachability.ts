const IDENTITY_ORIGIN = 'https://api.padolabs.org/';
const DEFAULT_ATTESTOR_HOST = 'api2.padolabs.org';
const PROBE_TIMEOUT_MS = 8_000;

export type ProbeResult = 'ok' | 'unreachable' | 'slow';

export async function attestorOrigin(): Promise<string> {
  const stored = await chrome.storage.local.get('algorithmUrl').catch(() => undefined);
  let host = DEFAULT_ATTESTOR_HOST;
  try {
    const value = JSON.parse(String(stored?.algorithmUrl ?? '')) as {
      zkPadoUrl?: unknown;
      padoUrl?: unknown;
    };
    const url = typeof value?.zkPadoUrl === 'string' ? value.zkPadoUrl : value?.padoUrl;
    if (typeof url === 'string') {
      const parsed = new URL(url);
      if (/(^|\.)padolabs\.org$/.test(parsed.hostname)) host = parsed.hostname;
    }
  } catch {}
  return `https://${host}/`;
}

export async function probeOrigin(
  url: string,
  timeoutMs = PROBE_TIMEOUT_MS,
  fetchImpl: typeof fetch = fetch,
): Promise<ProbeResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    await fetchImpl(url, {
      method: 'HEAD',
      mode: 'no-cors',
      cache: 'no-store',
      credentials: 'omit',
      signal: controller.signal,
    });
    return 'ok';
  } catch (error) {
    return controller.signal.aborted || (error as Error)?.name === 'AbortError'
      ? 'slow'
      : 'unreachable';
  } finally {
    clearTimeout(timer);
  }
}

export async function checkPrimusReachable(
  probe: (url: string) => Promise<ProbeResult> = (url) => probeOrigin(url),
): Promise<void> {
  const attestor = await attestorOrigin();
  const failure = new Error(
    `primus_unreachable: ${new URL(IDENTITY_ORIGIN).hostname},${new URL(attestor).hostname} failed to connect`,
  );
  await new Promise<void>((resolve, reject) => {
    let refused = 0;
    for (const url of [IDENTITY_ORIGIN, attestor]) {
      probe(url).then(
        (result) => {
          if (result !== 'unreachable') resolve();
          else if (++refused === 2) reject(failure);
        },
        () => resolve(),
      );
    }
  });
}
