import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

const target = process.env.API_URL ?? 'http://localhost:8080';
export default defineConfig({
  root: path.resolve(__dirname),
  base: './', // relative assets: works behind a reverse proxy at any sub-path
  plugins: [react()],
  build: { outDir: path.resolve(__dirname, '../dist/web'), emptyOutDir: true },
  server: { port: 5173, host: true, proxy: { '/api': target } },
});
