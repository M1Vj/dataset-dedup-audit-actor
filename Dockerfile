FROM node:22-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-fund --no-audit && npm cache clean --force
COPY --chown=node:node src/ ./src/
COPY --chown=node:node .actor/ ./.actor/
RUN mkdir -p /app/storage && chown node:node /app/storage
USER node
CMD ["node", "src/main.mjs"]
