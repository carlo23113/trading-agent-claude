import tailwindcss from '@tailwindcss/vite';

export default defineNuxtConfig({
  compatibilityDate: '2026-12-01',
  modules: ['@pinia/nuxt'],
  css: ['~/assets/css/main.css'],
  telemetry: false,
  devtools: { enabled: false },
  typescript: { strict: true },
  vite: { plugins: [tailwindcss()] },
  // Server-only. Nothing in this app may be placed under runtimeConfig.public.
  runtimeConfig: { apiBaseUrl: 'http://127.0.0.1:4000' },
  app: { head: { htmlAttrs: { lang: 'en' }, title: 'XAUUSD desk' } },
});
