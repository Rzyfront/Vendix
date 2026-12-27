# ---- Build Stage ----
FROM node:20-alpine AS builder
WORKDIR /app
ENV NODE_OPTIONS="--max-old-space-size=6144"
COPY package*.json ./
# `npm ci` SIN fallback a `npm install`. El fallback convertía un lock
# desincronizado en un warning invisible: `npm ci` fallaba con EUSAGE, `npm
# install` resolvía versiones frescas dentro de los rangos caret, y el run de
# CI concluía `success`. Resultado: dos builds del MISMO commit podían embarcar
# árboles de dependencias distintos, y el lock del repo nunca se arreglaba.
#
# Ojo con `apps/backend/package-lock.json`: en local `npm ci` sube al root del
# workspace (`workspaces: apps/*`) y usa el lock RAÍZ, así que este lock solo lo
# ve Docker y nadie lo mantiene al instalar. Para regenerarlo hay que hacerlo
# aislado, fuera del workspace:
#   mkdir /tmp/lockgen && cp apps/backend/package*.json /tmp/lockgen/
#   cd /tmp/lockgen && npm install --package-lock-only
#   cp /tmp/lockgen/package-lock.json apps/backend/package-lock.json
#
# Si esto falla, el build se cae ANTES de tocar EC2 — no hay riesgo en prod.
RUN npm ci
COPY prisma ./prisma
COPY . .
# Generate Prisma Client sin necesidad de base de datos
RUN npx prisma generate
RUN node -e "const {Prisma}=require('@prisma/client'); const models=Prisma.dmmf.datamodel.models; const has=(model,field)=>models.find(m=>m.name===model)?.fields.some(f=>f.name===field); const hasModel=(model)=>models.some(m=>m.name===model); const missing=[]; if(!has('organizations','fiscal_scope')) missing.push('organizations.fiscal_scope'); if(!has('accounting_entities','fiscal_scope')) missing.push('accounting_entities.fiscal_scope'); if(!has('dian_configurations','accounting_entity_id')) missing.push('dian_configurations.accounting_entity_id'); if(!hasModel('fiscal_scope_audit_log')) missing.push('fiscal_scope_audit_log'); if(missing.length){throw new Error('Generated Prisma Client is missing fiscal-scope schema: '+missing.join(', '));}"
# Compila con el builder SWC de Nest (`nest-cli.docker.json`), SIN typecheck:
# `nest build` con tsc agotaba el heap aun con 6 GB en el runner (deploy de
# #1519). El tipado sigue garantizado por el CI (tsc) antes de llegar a main.
# La config fija `stripLeadingPaths: false` para emitir `dist/src/main.js`
# (mismo CMD) y copia los mismos assets que `nest-cli.json`.
RUN npm run build:docker
# Falla el build si algun asset no-TS (nest-cli.json) no quedo en dist: nunca publicar una imagen sin assets.
RUN node scripts/assert-build-assets.js
# QUI-1264: base de ubicación por IP para el correo de bloqueo (DB-IP «IP to
# City Lite», CC BY 4.0, atribución en el correo). No va en git: se descarga
# aquí, la edición del mes o la anterior. Si falla, la imagen se construye
# igual y el correo dice «No disponible». Tope de 30 s en el script y, por si
# acaso, `timeout` de 45 s sobre el proceso: la descarga nunca frena el build.
RUN mkdir -p geoip && (GEOIP_DOWNLOAD_TIMEOUT_MS=30000 timeout 45 node scripts/download-geoip.js geoip/dbip-city-lite.mmdb || true) && rm -f geoip/*.tmp
RUN npm prune --production

# ---- Production Stage ----
FROM node:20-alpine
WORKDIR /app
# Copy package files first
COPY --from=builder /app/package*.json ./
# Copy all node_modules including generated Prisma client
COPY --from=builder /app/node_modules ./node_modules
# Copy the compiled application
COPY --from=builder /app/dist ./dist
# Copy Prisma schema and generated client
COPY --from=builder /app/prisma ./prisma
COPY --from=builder /app/prisma.config.ts ./
# Base de ubicación por IP (puede estar vacía si la descarga falló).
COPY --from=builder /app/geoip ./geoip
ENV GEOIP_CITY_DB_PATH=/app/geoip/dbip-city-lite.mmdb
# Seeds run with tsx inside this image and import these files from src/.
# CI checks this list: scripts/assert-seed-docker-copies.js (job Audits).
COPY --from=builder /app/src/common/constants/lodging-roles.constant.ts ./src/common/constants/
COPY --from=builder /app/src/domains/store/subscriptions/types/ai-capabilities.ts ./src/domains/store/subscriptions/types/
COPY --from=builder /app/src/ai-engine/tools/agent-tool-catalog.ts ./src/ai-engine/tools/
COPY --from=builder /app/src/domains/store/templates/templates-permissions.constant.ts ./src/domains/store/templates/
COPY --from=builder /app/src/domains/store/imports/contracts/imports-contract.ts ./src/domains/store/imports/contracts/
COPY --from=builder /app/src/domains/store/payroll/calculation/payroll-legal-values.ts ./src/domains/store/payroll/calculation/
# Environment files are NOT copied - secrets are loaded from AWS Secrets Manager in production
EXPOSE 3000
# Un solo entrypoint para los dos roles del backend (QUI-674). `main.ts` lee
# VENDIX_PROCESS_ROLE y decide:
#
#   (sin definir) | all -> API + workers BullMQ + @Cron   <- comportamiento histórico
#   api                 -> solo servidor HTTP
#   worker              -> solo trabajo de fondo, sin abrir puerto
#
# Que el rol viaje por variable de entorno y no por CMD es lo que mantiene el
# despliegue con UNA imagen y UN comando: el contenedor worker se lanza con el
# mismo `docker run` y un `-e VENDIX_PROCESS_ROLE=worker`. Y como el default es
# `all`, un despliegue que no la defina arranca exactamente como siempre.
CMD ["node", "dist/src/main.js"]
