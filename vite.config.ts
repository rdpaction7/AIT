import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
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
        closeBundle(error?: Error): void {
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
