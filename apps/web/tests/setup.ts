import { computed, ref, watch } from 'vue';

// Nuxt auto-imports these; plain Vitest does not.
Object.assign(globalThis, { computed, ref, watch });
