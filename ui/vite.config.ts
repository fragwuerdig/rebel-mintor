import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    // Same relative /v1 paths as production: forward to `wrangler dev` (worker/).
    proxy: { '/v1': 'http://localhost:8787' },
  },
})
