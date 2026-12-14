# API GalsenEAT — image de production (PostgreSQL).
# Construite par deploy/docker-compose.yml ; à la main : docker build -t galseneat-api ./api
FROM node:22-alpine AS build
WORKDIR /app
RUN apk add --no-cache openssl
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build:prod && npm prune --omit=dev

FROM node:22-alpine
WORKDIR /app
RUN apk add --no-cache openssl tini && addgroup -S galseneat && adduser -S galseneat -G galseneat
ENV NODE_ENV=production PORT=3270 MEDIA_DIR=/data/medias
COPY --from=build --chown=galseneat:galseneat /app/node_modules ./node_modules
COPY --from=build --chown=galseneat:galseneat /app/dist ./dist
COPY --from=build --chown=galseneat:galseneat /app/prisma/postgres ./prisma/postgres
COPY --from=build --chown=galseneat:galseneat /app/package.json ./
RUN mkdir -p /data/medias && chown galseneat:galseneat /data/medias
USER galseneat
EXPOSE 3270
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s CMD wget -qO- http://127.0.0.1:3270/api/sante >/dev/null || exit 1
# Le schéma est appliqué à chaque démarrage (ajouts de colonnes/tables) ; jamais de perte de données acceptée.
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["sh", "-c", "npx prisma db push --schema prisma/postgres/schema.prisma --skip-generate && node dist/main"]
