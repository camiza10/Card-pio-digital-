# ARGON 4 — Cardápio Digital e Painel Administrativo (Forno Nobre Pizzaria)
# Imagem endurecida de produção para servidor Node.js persistente conectado ao PostgreSQL / Supabase
FROM node:24-alpine

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

# Copiar código do servidor, frontend público, migrations SQL e scripts operacionais
COPY --chown=node:node server ./server
COPY --chown=node:node public ./public
COPY --chown=node:node supabase ./supabase
COPY --chown=node:node scripts ./scripts

ENV NODE_ENV=production
ENV PORT=3000
ENV DATABASE_DRIVER=postgres

# Executar sempre como usuário não-root
USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

# Exec form direto em node para propagação imediata de SIGTERM / SIGINT (shutdown gracioso do worker e pool)
CMD ["node", "server/src/start.mjs"]
