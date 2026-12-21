/**
 * Dynamic robots.txt — generated server-side so it always references the
 * deployment's real origin (NEXT_PUBLIC_SITE_URL env var) rather than a
 * hard-coded placeholder domain.
 *
 * Authenticated routes and sensitive token-bearing path patterns come from the
 * shared navigation config; a regression test checks coverage of guarded routes.
 *
 * Issue #1582: replace the static public/robots.txt with this server-rendered
 * version to fix the hard-coded example.com domain and stale path entries.
 */

import { ADMIN_ROUTES } from '../config/navigation';
import { getSiteOrigin } from '../utils/siteOrigin';

export default function RobotsTxt() {
  // Never rendered — getServerSideProps sends the raw text response.
  return null;
}

export function getServerSideProps({ res }) {
  const siteUrl = getSiteOrigin();

  const disallowLines = ADMIN_ROUTES.map((route) => `Disallow: ${route}`).join('\n');

  const robots = [
    '# Robots.txt — generated at runtime by StellarEduPay',
    'User-agent: *',
    disallowLines,
    '',
    '# Allow public pages',
    'Allow: /',
    'Allow: /pay-fees',
    '',
    `# Sitemap location`,
    `Sitemap: ${siteUrl}/sitemap.xml`,
  ].join('\n');

  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  // Cache for 1 hour; CDNs / proxies may cache up to 24 hours.
  res.setHeader('Cache-Control', 'public, max-age=3600, s-maxage=86400');
  res.write(robots);
  res.end();

  return { props: {} };
}
