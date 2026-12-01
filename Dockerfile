# The base image can be taken from a mirror: --build-arg NODE_IMAGE=<registry>/node:22-slim
ARG NODE_IMAGE=node:22-slim

# ---- build stage ----
FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build
# Marks the customer-cloud image (copied only by the `byoc` target below).
RUN echo byoc > /app/EDITION.byoc

# ---- shared runtime ----
FROM ${NODE_IMAGE} AS runtime-base
WORKDIR /app
ENV NODE_ENV=production
# Hosted server never touches the caller's local disk.
ENV CAPTAIN_MCP_ALLOW_LOCAL_FILES=false
ENV PORT=8080

# Only production deps + built output.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist

# Run as the built-in non-root node user, named by number (1000 is `node`) so
# a cluster that enforces runAsNonRoot can check it without reading /etc/passwd.
USER 1000:1000

EXPOSE 8080
# Streamable-HTTP MCP endpoint at /mcp, health at /health. PORT sets the port.
CMD ["node", "dist/httpServer.js"]

# ---- customer-cloud edition: docker build --target byoc ----
# The edition is part of the image, not a setting a chart could leave out: this
# image never runs as the hosted server, so it never falls back to Captain's
# public API. It refuses to start until CAPTAIN_API_URL names the install's API
# (see docs/byoc.md).
FROM runtime-base AS byoc
COPY --from=build /app/EDITION.byoc ./EDITION
ENV CAPTAIN_EDITION=byoc

# ---- hosted (the default target, last so a plain build gets it) ----
FROM runtime-base AS runtime
