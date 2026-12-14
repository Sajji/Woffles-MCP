# Woffles MCP Server for Collibra — shared (HTTP) deployment image.
#
# Runs as a non-root user and needs a configuration file mounted at
# /config/config.json (see deploy/config.shared.example.json). The cache and
# audit log live in /var/lib/woffles-mcp, which should be a volume.

FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-slim
ENV NODE_ENV=production \
    COLLIBRA_CONFIG_PATH=/config/config.json \
    COLLIBRA_MCP_CACHE_DIR=/var/lib/woffles-mcp
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json config.schema.json ./
COPY skills ./skills
RUN mkdir -p /config /var/lib/woffles-mcp && chown node:node /var/lib/woffles-mcp
USER node
EXPOSE 3399
# Plain-HTTP liveness check. When the server serves HTTPS itself (http.tls), override this in your deployment.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3399/healthz').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
ENTRYPOINT ["node", "dist/index.js"]
CMD ["--http"]
