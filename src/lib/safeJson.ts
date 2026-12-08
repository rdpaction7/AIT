function looksRateLimited(status: number, text: string): boolean {
  if (status === 429) return true;
  const lower = text.trim().toLowerCase();
  return (
    lower.includes('rate exceeded') ||
    lower.includes('too many requests') ||
    lower.includes('rate limit')
  );
}

export async function fetchWith429Retry(
  input: RequestInfo | URL,
  init?: RequestInit,
  maxRetries = 1
): Promise<Response> {
  let attempt = 0;
  while (true) {
    const res = await fetch(input, init);
    if (res.status !== 429 || attempt >= maxRetries) {
      return res;
    }
    await res.body?.cancel().catch(() => {});
    const delayMs = 950 * (attempt + 1) + Math.floor(Math.random() * 250);
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    attempt += 1;
  }
}

export async function safeParseJsonResponse<T>(
  res: Response,
  fallbackError: string
): Promise<T> {
  const raw = await res.text();
  const trimmed = raw.trim();

  if (trimmed) {
    try {
      return JSON.parse(trimmed) as T;
    } catch {
      if (looksRateLimited(res.status, trimmed)) {
        throw new Error('Server rate limit reached. Please wait a few seconds and try again.');
      }
      if (!res.ok) {
        throw new Error(`${fallbackError} (HTTP ${res.status})`);
      }
      throw new Error(fallbackError);
    }
  }

  if (res.status === 429) {
    throw new Error('Server rate limit reached. Please wait a few seconds and try again.');
  }
  if (!res.ok) {
    throw new Error(`${fallbackError} (HTTP ${res.status})`);
  }
  return {} as T;
}
