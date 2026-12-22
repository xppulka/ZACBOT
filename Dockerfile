# Tudo que o Railway precisa está aqui; o resto se configura no painel (README).
FROM node:20-alpine AS deps
# git: a libsignal do Baileys vem do GitHub
RUN apk add --no-cache git
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:20-alpine
WORKDIR /app
ENV NODE_ENV=production
# ffmpeg só serve ao envio de áudio do modo com webhook
RUN apk add --no-cache ffmpeg libstdc++
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY scripts ./scripts

USER node
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

# Sem npm no meio: o SIGTERM precisa chegar ao processo para desligar sem perder avisos
CMD ["node", "src/server.js"]
