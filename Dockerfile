FROM node:20-alpine

ENV NODE_ENV=production
WORKDIR /app

# Зависимостей нет, поэтому npm install не нужен — сервер на чистом Node.
COPY package.json ./
COPY server.js ./
COPY public ./public

USER node
EXPOSE 10000

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT:-10000}/healthz" || exit 1

CMD ["node", "server.js"]
