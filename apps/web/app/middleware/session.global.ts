/** Convenience only: the API checks the session on every request. */
export default defineNuxtRouteMiddleware(async (to) => {
  const request = useRequestFetch();
  const signedIn = await request('/api/v1/auth/me').then(
    () => true,
    () => false,
  );
  if (!signedIn && to.path !== '/login') return navigateTo('/login');
  if (signedIn && to.path === '/login') return navigateTo('/');
});
