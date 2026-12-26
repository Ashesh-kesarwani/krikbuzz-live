# --- build stage ---
FROM node:22-bookworm-slim AS build
WORKDIR /app

# Install workspace dependencies from the lockfile (server + shared + web manifests needed for workspaces).
COPY package.json package-lock.json ./
COPY shared/package.json shared/
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci

COPY tsconfig.base.json ./
COPY shared shared
COPY server server

# Server bundle inlines @krikbuzz/shared, so the production image only needs server/dist.
RUN npm run build -w server && npm prune --omit=dev

# --- runtime stage ---
FROM node:22-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=4000

COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/server/package.json ./server/package.json
COPY --from=build /app/server/dist ./server/dist
COPY --from=build /app/server/migrations ./server/migrations

USER node
EXPOSE 4000
CMD ["node", "server/dist/index.js"]
