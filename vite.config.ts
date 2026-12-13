import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Vite handles the development server and production build.
// The React plugin lets Vite understand JSX/TSX files and enables Fast Refresh.
//
// The backend is the Worker at /api. For local work, run it alongside Vite:
//   npm run dev:api   (wrangler dev on port 8787, local D1)
//   npm run dev       (this server, which passes /api through to it)
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/api': { target: 'http://127.0.0.1:8787', ws: true },
    },
  },
});
