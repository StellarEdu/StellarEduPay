const DEFAULT_DEVELOPMENT_ORIGIN = "http://localhost:3000";

/**
 * Return the canonical site origin for generated robots and sitemap URLs.
 * Production must configure NEXT_PUBLIC_SITE_URL; request headers are never
 * used as a fallback because Host and X-Forwarded-Proto may be attacker-set.
 */
export function getSiteOrigin() {
  const configuredUrl = process.env.NEXT_PUBLIC_SITE_URL;
  if (!configuredUrl) {
    if (process.env.NODE_ENV === "production") {
      throw new Error("NEXT_PUBLIC_SITE_URL must be configured in production");
    }
    return DEFAULT_DEVELOPMENT_ORIGIN;
  }

  let url;
  try {
    url = new URL(configuredUrl);
  } catch {
    throw new Error("NEXT_PUBLIC_SITE_URL must be a valid absolute URL");
  }

  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password
  ) {
    throw new Error("NEXT_PUBLIC_SITE_URL must be an HTTP(S) URL without credentials");
  }

  return url.origin;
}
