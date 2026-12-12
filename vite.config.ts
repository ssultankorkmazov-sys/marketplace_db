import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwind from '@tailwindcss/vite'

export default defineConfig({
    plugins: [react(), tailwind()],
    base: process.env.VITE_BASE_PATH || '/marketplace_db/',
    server: { proxy: { '/api': { target: 'http://localhost:3001', ws: true } } },
})
