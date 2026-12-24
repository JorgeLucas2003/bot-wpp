# Sem openssl, o Prisma avisa que não o encontrou, mas não precisa dele com SQLite.
FROM node:22-bookworm-slim
LABEL app=bot-wpp
WORKDIR /app
COPY package.json package-lock.json prisma.config.ts ./
COPY prisma ./prisma
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build
# A configuração de cada escritório fica fora da imagem, na pasta montada em /escritorio.
RUN ln -s /escritorio/.env .env && ln -s /escritorio/negocio.md negocio.md
USER node
CMD ["sh", "-c", "npx prisma migrate deploy && exec node dist/server.js"]
