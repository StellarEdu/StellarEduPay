# ── Stage 1: build ────────────────────────────────────────────
# Node 24 (alpine) — keep in sync with the root .nvmrc and package.json
# engines (>=24 <25). The tag documents the major version; the digest keeps
# the image immutable. To change the Node version, update both the tag and
# the digest here (and in the runner stage below) — Dependabot's docker
# ecosystem updates the digest automatically.
FROM node:24-alpine@sha256:fb4cd12c85ee03686f6af5362a0b0d56d50c58a04632e6c0fb8363f609372293 AS builder

WORKDIR /app

# Install dependencies
COPY package*.json ./
RUN npm ci --ignore-scripts

# Issue #1583: NEXT_PUBLIC_STELLAR_NETWORK is now read at runtime from
# GET /api/public-config, so this image is environment-agnostic.
# NEXT_PUBLIC_API_URL defaults to a relative path (empty string) so requests
# go to the same origin — works behind the Next.js /api/* proxy rewrite.
# These build args are kept for backwards compatibility but are no longer
# required for a functional deployment.
ARG NEXT_PUBLIC_API_URL=""
ENV NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL

# Issue #1933: the /api/* same-origin proxy (next.config.js `rewrites`) is
# resolved by `next build` and written into the routes manifest. It must be
# declared as an ARG here — Docker silently drops undeclared build args, so the
# value never reached the build and the image baked in http://localhost:5000,
# which is the frontend container itself. The default matches the compose
# service name and the k8s configmap (http://backend:5000). To point an image
# at a different backend, rebuild it with --build-arg BACKEND_PROXY_TARGET=...
ARG BACKEND_PROXY_TARGET=http://backend:5000
ENV BACKEND_PROXY_TARGET=$BACKEND_PROXY_TARGET

# NEXT_PUBLIC_STELLAR_NETWORK is intentionally NOT set at build time.
# The runtime value is fetched from GET /api/public-config at startup.
# Setting it here would re-introduce the build-time bake-in problem.

COPY . .
RUN npm run build

# ── Stage 2: run ──────────────────────────────────────────────
# Node 24 (alpine) pinned to the same immutable manifest digest as the builder.
FROM node:24-alpine@sha256:fb4cd12c85ee03686f6af5362a0b0d56d50c58a04632e6c0fb8363f609372293 AS runner

# Build metadata (#1634), supplied by .github/workflows/release.yml.
ARG APP_VERSION=""
ARG GIT_SHA=unknown
ARG BUILD_TIME=unknown
ENV APP_VERSION=${APP_VERSION} \
    GIT_SHA=${GIT_SHA} \
    BUILD_TIME=${BUILD_TIME}
LABEL org.opencontainers.image.version=${APP_VERSION} \
      org.opencontainers.image.revision=${GIT_SHA}

# Non-root user for security
RUN addgroup -S -g 1001 appgroup && adduser -S -u 1001 -G appgroup appuser

WORKDIR /app

# Copy only what Next.js needs to serve the built app
COPY --from=builder /app/public ./public
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static

RUN chown -R appuser:appgroup /app
USER appuser

EXPOSE 3000

ENV PORT=3000
ENV HOSTNAME=0.0.0.0

CMD ["node", "server.js"]
