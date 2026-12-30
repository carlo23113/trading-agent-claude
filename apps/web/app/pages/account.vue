<script setup lang="ts">
import { grouped, qrPath, type Mfa, type MfaSetup, type RecoveryCodes } from '~/utils/account';

const mfa = ref<Mfa | null>(null);
const setup = ref<MfaSetup | null>(null);
const recoveryCodes = ref<string[]>([]);
const password = ref('');
const code = ref('');
const problem = ref('');
const busy = ref(false);
const qr = computed(() => (setup.value ? qrPath(setup.value.uri) : null));

async function load(): Promise<void> {
  mfa.value = await $fetch<Mfa>('/api/v1/auth/mfa').catch(() => null);
}
async function send<T>(path: string, body: object): Promise<T | null> {
  busy.value = true;
  problem.value = '';
  try {
    return await $fetch<T>(`/api/v1/auth/mfa/${path}`, { method: 'POST', body, retry: 0 });
  } catch (error) {
    const message = (error as { data?: { message?: string } }).data?.message;
    problem.value = message ? `${message}.` : 'The server did not answer. Try again.';
    return null;
  } finally {
    code.value = '';
    busy.value = false;
  }
}
async function begin(): Promise<void> {
  setup.value = await send<MfaSetup>('setup', { password: password.value });
  password.value = '';
}
async function enable(): Promise<void> {
  const answer = await send<RecoveryCodes>('enable', { code: code.value });
  if (!answer) return;
  recoveryCodes.value = answer.recoveryCodes;
  setup.value = null;
  await load();
}
async function disable(): Promise<void> {
  await send('disable', { password: password.value, code: code.value });
  password.value = '';
  if (!problem.value) recoveryCodes.value = [];
  await load();
}
onMounted(load);
const button =
  'rounded border border-line px-3 py-1.5 hover:border-gold focus-visible:outline-2 focus-visible:outline-gold disabled:opacity-60';
const field =
  'rounded border border-line bg-page px-3 py-1.5 focus-visible:outline-2 focus-visible:outline-gold';
</script>

<template>
  <main class="mx-auto flex max-w-3xl flex-col gap-6 px-6 py-8">
    <h1 class="text-2xl font-semibold">Account</h1>
    <section class="rounded border border-line bg-panel p-5" aria-labelledby="mfa">
      <h2 id="mfa" class="font-semibold">Two-step sign-in</h2>
      <p class="mt-1 text-muted">
        Asks for a code from an authenticator app when you sign in, start entries, review a halt or
        change limits. Pausing and halting never need one.
      </p>
      <p v-if="problem" role="alert" class="mt-3 text-bad">{{ problem }}</p>
      <p v-if="!mfa" class="mt-3 text-muted">The current setting is unknown.</p>

      <template v-else-if="recoveryCodes.length">
        <p class="mt-3">
          Two-step sign-in is on. Save these recovery codes somewhere safe now, as they are not
          shown again. Each one signs you in once if you lose your phone.
        </p>
        <ul class="mt-3 grid gap-1 font-mono sm:grid-cols-2" data-testid="recovery-codes">
          <li v-for="c in recoveryCodes" :key="c">{{ c }}</li>
        </ul>
        <button type="button" class="mt-4" :class="button" @click="recoveryCodes = []">
          I have saved them
        </button>
      </template>

      <template v-else-if="mfa.enabled">
        <p class="mt-3" data-testid="mfa-state">
          On. {{ mfa.recoveryCodesLeft }} of 10 recovery codes are left.
          <template v-if="mfa.recoveryCodesLeft < 3">
            To get new ones, turn this off and on again.
          </template>
        </p>
        <form class="mt-4 grid max-w-xs gap-3" @submit.prevent="disable">
          <label class="flex flex-col gap-1">
            <span class="text-sm text-muted">Your password</span>
            <input
              v-model="password"
              type="password"
              required
              autocomplete="current-password"
              :class="field"
            />
          </label>
          <label class="flex flex-col gap-1">
            <span class="text-sm text-muted">Authenticator or recovery code</span>
            <input v-model="code" required autocomplete="one-time-code" :class="field" />
          </label>
          <button
            type="submit"
            class="justify-self-start text-bad"
            :class="button"
            :disabled="busy"
          >
            Turn off
          </button>
        </form>
      </template>

      <form v-else-if="setup && qr" class="mt-4 grid gap-3" @submit.prevent="enable">
        <p>Scan this with your authenticator app, then enter the code it shows.</p>
        <!-- Always dark on white: many cameras cannot read the reverse. -->
        <svg
          :viewBox="`0 0 ${qr.size} ${qr.size}`"
          class="size-52 rounded bg-white"
          role="img"
          aria-label="QR code for your authenticator app"
          shape-rendering="crispEdges"
        >
          <path :d="qr.path" fill="#000" />
        </svg>
        <p class="text-sm text-muted">
          Or type this key into the app:
          <span class="font-mono text-ink" data-testid="mfa-secret">{{
            grouped(setup.secret)
          }}</span>
        </p>
        <label class="flex max-w-xs flex-col gap-1">
          <span class="text-sm text-muted">Code from the app</span>
          <input
            v-model="code"
            required
            inputmode="numeric"
            autocomplete="one-time-code"
            :class="field"
          />
        </label>
        <div class="flex gap-2">
          <button type="submit" :class="button" :disabled="busy">Turn on</button>
          <button type="button" :class="button" @click="setup = null">Cancel</button>
        </div>
      </form>

      <form v-else class="mt-4 grid max-w-xs gap-3" @submit.prevent="begin">
        <p data-testid="mfa-state">Off. Only your password is needed.</p>
        <label class="flex flex-col gap-1">
          <span class="text-sm text-muted">Your password</span>
          <input
            v-model="password"
            type="password"
            required
            autocomplete="current-password"
            :class="field"
          />
        </label>
        <button type="submit" class="justify-self-start" :class="button" :disabled="busy">
          Set up
        </button>
      </form>
    </section>
  </main>
</template>
