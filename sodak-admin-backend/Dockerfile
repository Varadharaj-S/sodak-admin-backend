FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

FROM node:22-alpine
RUN addgroup -S sodak && adduser -S sodak -G sodak
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src/ ./src/
COPY db/ ./db/
COPY scripts/ ./scripts/
RUN chown -R sodak:sodak /app
USER sodak

ENV NODE_ENV=production
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://localhost:8080/actuator/health/ready || exit 1

CMD ["node", "src/server.js"]
