<script setup lang="ts">
const email = ref('');
const password = ref('');
const code = ref('');
/** The password was right and a code is needed as well. */
const second = ref(false);
const error = ref('');
const busy = ref(false);

async function signIn(): Promise<void> {
  busy.value = true;
  error.value = '';
  try {
    await $fetch('/api/v1/auth/login', {
      method: 'POST',
      body: {
        email: email.value,
        password: password.value,
        ...(second.value ? { code: code.value } : {}),
      },
    });
    await navigateTo('/');
  } catch (cause) {
    const { statusCode: status, data } = cause as {
      statusCode?: number;
      data?: { code?: string; message?: string };
    };
    code.value = '';
    // The password is kept for the second step, and only in this page's memory.
    if (data?.code === 'MFA_REQUIRED') {
      second.value = true;
      return;
    }
    if (data?.code && ['WRONG_CODE', 'CODE_USED', 'CODES_LOCKED'].includes(data.code)) {
      error.value = `${data.message}.`;
      return;
    }
    startOver();
    error.value =
      status === 401 || status === 422
        ? 'That email or password is incorrect.'
        : status === 429
          ? 'Too many attempts. Wait a minute, then try again.'
          : 'Sign-in is unavailable. Check that the API is running.';
  } finally {
    busy.value = false;
  }
}
function startOver(): void {
  password.value = '';
  code.value = '';
  second.value = false;
}
</script>

<template>
  <main class="mx-auto max-w-sm px-6 py-16">
    <h1 class="mb-6 text-2xl font-semibold">Sign in</h1>
    <form class="grid gap-4" @submit.prevent="signIn">
      <label v-if="second" class="grid gap-1">
        Code from your authenticator app, or a recovery code
        <input
          v-model="code"
          autocomplete="one-time-code"
          required
          autofocus
          class="rounded border border-line bg-panel px-3 py-2 focus-visible:outline-2 focus-visible:outline-gold"
        />
      </label>
      <label v-if="!second" class="grid gap-1">
        Email
        <input
          v-model="email"
          type="email"
          autocomplete="username"
          required
          class="rounded border border-line bg-panel px-3 py-2 focus-visible:outline-2 focus-visible:outline-gold"
        />
      </label>
      <label v-if="!second" class="grid gap-1">
        Password
        <input
          v-model="password"
          type="password"
          autocomplete="current-password"
          required
          class="rounded border border-line bg-panel px-3 py-2 focus-visible:outline-2 focus-visible:outline-gold"
        />
      </label>
      <p v-if="error" role="alert" class="text-bad">{{ error }}</p>
      <button
        type="submit"
        :disabled="busy"
        class="rounded bg-ink px-4 py-2 text-page focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-gold disabled:opacity-60"
      >
        {{ busy ? 'Signing in…' : 'Sign in' }}
      </button>
      <button
        v-if="second"
        type="button"
        class="text-muted hover:text-ink focus-visible:outline-2 focus-visible:outline-gold"
        @click="startOver"
      >
        Use another account
      </button>
    </form>
  </main>
</template>
