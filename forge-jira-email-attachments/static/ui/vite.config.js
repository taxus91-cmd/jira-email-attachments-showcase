import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  // Relative base path is required for Atlassian Forge Custom UI static assets
  base: './',
  build: {
    outDir: 'dist',
    emptyOutDir: true
  }
});
