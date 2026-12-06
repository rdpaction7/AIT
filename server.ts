import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { createServer as createViteServer } from 'vite';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function isBlockedHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host === '::1' ||
    host === 'metadata.google.internal' ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return true;
  }

  // Block IPv4 loopback, link-local, and RFC1918 private addresses
  const ipv4Match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4Match) {
    const [, a, b] = ipv4Match.map(Number);
    if (
      a === 127 ||
      a === 10 ||
      a === 0 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    ) {
      return true;
    }
  }

  // Block IPv6 link-local / unique local
  if (host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) {
    return true;
  }

  return false;
}

function validatePublicUrl(rawUrl: string, requireHttps = false): URL {
  const parsed = new URL(rawUrl);
  if (requireHttps && parsed.protocol !== 'https:') {
    throw new Error('Only HTTPS endpoints are permitted.');
  }
  if (!requireHttps && parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only HTTP and HTTPS protocols are permitted.');
  }
  if (isBlockedHost(parsed.hostname)) {
    throw new Error('Target host is restricted for security reasons.');
  }
  return parsed;
}

async function startServer() {
  const app = express();
  const PORT = Number(process.env.PORT) || 3000;

  app.use(express.json({ limit: '1mb' }));

  // Health check
  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok', service: 'ait-media-platform' });
  });

  // NVIDIA AI Proxy (forwards real API calls without browser CORS blocking)
  app.post('/api/nvidia/chat', async (req, res) => {
    try {
      const { endpoint, model, apiKey, messages, temperature = 0.2, max_tokens = 1024 } = req.body ?? {};

      if (typeof endpoint !== 'string' || typeof model !== 'string' || !Array.isArray(messages)) {
        res.status(400).json({ error: 'Invalid request payload: endpoint, model, and messages are required.' });
        return;
      }

      const parsedEndpoint = validatePublicUrl(endpoint, true);

      const clientKey = typeof apiKey === 'string' && apiKey !== 'YOUR_NVIDIA_API_KEY_HERE' ? apiKey.trim() : '';
      const serverKey = (process.env.NVIDIA_API_KEY || '').trim();
      const effectiveKey = clientKey || serverKey;

      if (!effectiveKey) {
        res.status(400).json({
          error: 'NVIDIA API key is not configured. Add your key in NVIDIA_AI_CONFIG inside src/App.tsx or configure NVIDIA_API_KEY.',
        });
        return;
      }

      const upstream = await fetch(parsedEndpoint.toString(), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Authorization: `Bearer ${effectiveKey}`,
        },
        body: JSON.stringify({
          model,
          messages,
          temperature: typeof temperature === 'number' ? Math.min(Math.max(temperature, 0), 1.5) : 0.2,
          max_tokens: typeof max_tokens === 'number' ? Math.min(Math.max(max_tokens, 64), 2048) : 1024,
          stream: false,
        }),
      });

      const responseText = await upstream.text();
      let responseJson: unknown;
      try {
        responseJson = JSON.parse(responseText);
      } catch {
        responseJson = { raw: responseText };
      }

      if (!upstream.ok) {
        res.status(upstream.status).json({
          error: `NVIDIA API returned ${upstream.status}`,
          details: responseJson,
        });
        return;
      }

      res.json(responseJson);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to reach NVIDIA AI endpoint.';
      res.status(502).json({ error: message });
    }
  });

  // Jellyfin Public Server Proxy (for external Jellyfin servers without CORS headers)
  app.post('/api/jellyfin/proxy', async (req, res) => {
    try {
      const { serverUrl, apiPath, method = 'GET', headers = {}, body } = req.body ?? {};

      if (typeof serverUrl !== 'string' || typeof apiPath !== 'string') {
        res.status(400).json({ error: 'serverUrl and apiPath are required.' });
        return;
      }

      if (!apiPath.startsWith('/') || apiPath.includes('..') || apiPath.includes('://')) {
        res.status(400).json({ error: 'Invalid Jellyfin API path.' });
        return;
      }

      const safeMethod = method === 'POST' ? 'POST' : 'GET';
      const base = validatePublicUrl(serverUrl.replace(/\/+$/, ''), false);
      const targetUrl = new URL(`${base.origin}${base.pathname.replace(/\/+$/, '')}${apiPath}`);

      if (targetUrl.origin !== base.origin) {
        res.status(400).json({ error: 'Origin mismatch detected.' });
        return;
      }

      const forwardHeaders: Record<string, string> = {
        Accept: 'application/json',
      };
      if (typeof headers['Content-Type'] === 'string') {
        forwardHeaders['Content-Type'] = headers['Content-Type'];
      }
      if (typeof headers['X-Emby-Authorization'] === 'string') {
        forwardHeaders['X-Emby-Authorization'] = headers['X-Emby-Authorization'];
      }
      if (typeof headers['X-Emby-Token'] === 'string') {
        forwardHeaders['X-Emby-Token'] = headers['X-Emby-Token'];
      }

      const upstream = await fetch(targetUrl.toString(), {
        method: safeMethod,
        headers: forwardHeaders,
        body: safeMethod === 'POST' && body ? JSON.stringify(body) : undefined,
      });

      const text = await upstream.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { raw: text };
      }

      if (!upstream.ok) {
        res.status(upstream.status).json({ error: `Jellyfin server returned ${upstream.status}`, details: parsed });
        return;
      }

      res.json(parsed);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Failed to connect to Jellyfin server.';
      res.status(502).json({ error: message });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`AIT server listening on port ${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start AIT server:', err);
  process.exit(1);
});
