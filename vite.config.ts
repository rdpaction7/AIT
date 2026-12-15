import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import {build as esbuild} from 'esbuild';
import fs from 'fs';
import path from 'path';
import {defineConfig} from 'vite';

export default defineConfig(() => {
  return {
    plugins: [
      react(),
      tailwindcss(),
      // Copies src/assets into dist/ so root-relative URLs like
      // "/src/assets/images/..." (e.g. generate_image output) still resolve
      // in production builds. Do not remove.
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build',
        async closeBundle(error?: Error): Promise<void> {
          if (error) {
            return;
          }
          const distDir = path.resolve(__dirname, 'dist');
          const srcAssets = path.resolve(__dirname, 'src/assets');
          const distAssets = path.resolve(distDir, 'src/assets');
          if (fs.existsSync(distDir) && fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, {recursive: true, force: true});
          }

          // Generate static HTML route entries for SPA hosts like Vercel
          const indexPath = path.resolve(distDir, 'index.html');
          if (fs.existsSync(indexPath)) {
            const indexHtml = fs.readFileSync(indexPath, 'utf8');

            const privacyDir = path.resolve(distDir, 'privacy');
            fs.mkdirSync(privacyDir, {recursive: true});
            fs.writeFileSync(path.resolve(privacyDir, 'index.html'), indexHtml, 'utf8');
            fs.writeFileSync(path.resolve(distDir, 'privacy.html'), indexHtml, 'utf8');

            const termsDir = path.resolve(distDir, 'terms');
            fs.mkdirSync(termsDir, {recursive: true});
            fs.writeFileSync(path.resolve(termsDir, 'index.html'), indexHtml, 'utf8');
            fs.writeFileSync(path.resolve(distDir, 'terms.html'), indexHtml, 'utf8');
          }

          // Bundle unified Cloudflare Edge Worker directly into dist/_worker.js + dist/_routes.json
          // so Cloudflare Pages (including dist-only deploys) routes /api/* and /proxy_m3u8 cleanly.
          const edgeWorkerEntry = path.resolve(__dirname, 'workers/edge-worker.ts');
          if (fs.existsSync(distDir) && fs.existsSync(edgeWorkerEntry)) {
            await esbuild({
              entryPoints: [edgeWorkerEntry],
              outfile: path.resolve(distDir, '_worker.js'),
              bundle: true,
              format: 'esm',
              platform: 'browser',
              target: 'es2022',
              logLevel: 'silent',
            });

            fs.writeFileSync(
              path.resolve(distDir, '_routes.json'),
              JSON.stringify(
                {
                  version: 1,
                  include: ['/api/*', '/proxy_m3u8'],
                  exclude: [],
                },
                null,
                2
              ),
              'utf8'
            );
          }
        },
      },
    ],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
