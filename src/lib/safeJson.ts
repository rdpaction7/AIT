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
  maxRetries = 3
): Promise<Response> {
  let attempt = 0;
  while (true) {
    const res = await fetch(input, init);

    if (res.status === 429) {
      if (attempt >= maxRetries) {
        return res;
      }
      await res.body?.cancel().catch(() => {});
      const delayMs = 900 * (attempt + 1) + Math.floor(Math.random() * 300);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      attempt += 1;
      continue;
    }

    // Google Front End (GFE) / Cloud Run sometimes returns HTTP 403 or 503 with plain text 'Rate exceeded.'
    if ((res.status === 403 || res.status === 502 || res.status === 503) && attempt < maxRetries) {
      try {
        const cloned = res.clone();
        const text = await cloned.text();
        if (looksRateLimited(res.status, text)) {
          await res.body?.cancel().catch(() => {});
          const delayMs = 1000 * (attempt + 1) + Math.floor(Math.random() * 300);
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          attempt += 1;
          continue;
        }
      } catch {
        // Non-fatal, return res as-is
      }
    }

    return res;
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
