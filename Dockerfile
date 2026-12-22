FROM node:24-alpine

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=8080

COPY package*.json ./
RUN npm ci --omit=dev

COPY server.mjs ./
COPY lib ./lib
COPY docs ./docs
COPY scripts ./scripts

USER node

EXPOSE 8080

CMD ["node", "server.mjs"]
