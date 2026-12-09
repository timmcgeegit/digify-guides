FROM node:22-alpine

WORKDIR /app

COPY server.mjs ./server.mjs
COPY public/ ./public/

RUN mkdir -p /data/comments

ENV PORT=80 \
    PUBLIC_DIR=/app/public \
    COMMENTS_DIR=/data/comments

EXPOSE 80

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1/healthz || exit 1

CMD ["node", "server.mjs"]
