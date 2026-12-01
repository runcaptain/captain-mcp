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

# ---- runtime stage ----
FROM ${NODE_IMAGE} AS runtime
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
# Customer-cloud installs set CAPTAIN_EDITION=byoc: see docs/byoc.md.
CMD ["node", "dist/httpServer.js"]
