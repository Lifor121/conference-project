import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { noiseSuppressionAudioWorkletVitePlugin } from '@workadventure/noise-suppression/vite'

export default defineConfig({
  plugins: [react(), noiseSuppressionAudioWorkletVitePlugin()],
  server: {
    host: true, // нужен 0.0.0.0 для доступа к dev-серверу снаружи контейнера
    port: 5173,
    proxy: {
      // проксируем /api и /ws, чтобы в dev совпадали origin и пути с prod-nginx
      '/api': {
        target: 'http://backend:8000',
        changeOrigin: true,
      },
      '/ws': {
        target: 'http://media:4443',
        ws: true,
        changeOrigin: true
      },
    },
  },
})
