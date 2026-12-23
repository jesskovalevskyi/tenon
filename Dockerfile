# Base image pinned by digest (node:24-alpine, resolved 2026-12-22).
FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=8080

COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts

COPY server.mjs ./
COPY lib ./lib
COPY docs ./docs
COPY assets ./assets
COPY skills ./skills

USER node

EXPOSE 8080

CMD ["node", "server.mjs"]
