import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    // Pin the dev port so the origin always matches the backend CORS allow-list
    // and the SameSite=Lax auth cookie. strictPort makes Vite fail loudly if
    // 5173 is occupied instead of silently drifting to 5174 (which broke the
    // CORS preflight and caused the 401 "Connection lost" loop).
    port: 5173,
    strictPort: true,
  },
})
