# Multi-stage Alpine build for OwnBrain (Node 24 LTS has built-in node:sqlite + FTS5)
FROM node:24-alpine AS builder

WORKDIR /app
COPY package.json package-lock.json tsconfig.json tsconfig.build.json ./
RUN npm ci
COPY src ./src
RUN npm run build

FROM node:24-alpine AS runtime

WORKDIR /app
ENV NODE_ENV=production
ENV OWNBRAIN_DB_PATH=/data/brain.db
ENV OWNBRAIN_HOST=127.0.0.1
ENV OWNBRAIN_PORT=3777

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=builder /app/dist ./dist

# Make CLI directly executable as `ownbrain` anywhere inside container / Dokploy Terminal,
# and create private data directory owned by non-root user `node` with 0700 permissions.
RUN chmod +x /app/dist/cli/index.js && \
    ln -sf /app/dist/cli/index.js /usr/local/bin/ownbrain && \
    mkdir -p /data && \
    chown -R node:node /data /app && \
    chmod 700 /data

USER node

EXPOSE 3777
VOLUME ["/data"]

CMD ["node", "dist/cli/index.js", "start"]
