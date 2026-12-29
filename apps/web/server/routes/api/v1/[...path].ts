/** Same-origin proxy: the browser never learns the API address and cookies stay first-party. */
export default defineEventHandler((event) => {
  const { apiBaseUrl } = useRuntimeConfig(event);
  const { pathname, search } = getRequestURL(event);
  return proxyRequest(event, new URL(pathname + search, apiBaseUrl).toString());
});
