import { defineConfig } from 'vite';

// Relative base so the build works at https://<user>.github.io/Polar-Puppy/ (or any sub-path).
export default defineConfig({
  base: './',
  build: { target: 'es2022', chunkSizeWarningLimit: 2000 },
  worker: { format: 'es' },
});
