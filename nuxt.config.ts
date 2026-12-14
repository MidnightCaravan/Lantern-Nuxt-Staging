// https://nuxt.com/docs/api/configuration/nuxt-config
export default defineNuxtConfig({
  compatibilityDate: '2025-07-15',
  devtools: { enabled: true },
  // Keep generated Nuxt files and the CLI lock inside this worktree. The
  // shared node_modules directory may be read-only in linked worktrees.
  buildDir: process.env.LANTERN_NUXT_BUILD_DIR || '.nuxt',

  nitro: {
    preset: "cloudflare_module",

    cloudflare: {
      deployConfig: true,
      nodeCompat: true
    },
    output: {
      dir: process.env.LANTERN_NITRO_OUTPUT_DIR || '.output'
    },
  },

  modules: ["nitro-cloudflare-dev"]
})
