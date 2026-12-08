import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'vite'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    // yt-dlp / backend escrevem em tmp — não reiniciar o Vite no meio do stream
    watch: {
      ignored: [
        '**/server/**',
        '**/tmp/**',
        '**/*.part',
        '**/*.ytdl',
        '**/*.frag*',
        '**/*.m4a.part*',
      ],
    },
    proxy: {
      // POST /api/token -> https://accounts.spotify.com/api/token
      '/api/token': {
        target: 'https://accounts.spotify.com',
        changeOrigin: true,
      },
      // Letras / stream / search → backend Azuri (porta 3001)
      '/api': {
        target: 'http://localhost:3001',
        changeOrigin: true,
      },
    },
  },
})