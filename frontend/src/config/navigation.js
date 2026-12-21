/**
 * Canonical list of routes that must not be indexed or crawled.
 *
 * Authenticated routes are kept in sync with config/routes.js. Sensitive
 * token-bearing routes use wildcard patterns so both robots.txt and the
 * server-side response headers cover every token/identifier value.
 */
const ADMIN_ROUTES = [
  '/dashboard',
  '/students',
  '/payments',
  '/reports',
  '/fees',
  '/fee-adjustments',
  '/analytics',
  '/refunds',
  '/reminders',
  '/webhooks',
  '/source-validation-rules',
  '/audit-logs',
  '/disputes',
  '/settings',
  '/security',
  '/login',
  '/mfa-setup',
  '/set-password',
  '/reset-password',
  '/unsubscribe',
  '/parent',
  '/parent/*',
  '/pay/*',
];

function isNoIndexRoute(pathname) {
  return ADMIN_ROUTES.some((route) =>
    route.endsWith('/*')
      ? pathname.startsWith(route.slice(0, -1))
      : pathname === route
  );
}

module.exports = { ADMIN_ROUTES, isNoIndexRoute };
