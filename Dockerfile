FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server.mjs ./
# Mémoire du pilote (montez un volume ici pour la garder entre deux mises à jour).
RUN mkdir -p /data && chown node /data
ENV MINECRAFT_MEMORY_FILE=/data/pilote.json
USER node
EXPOSE 8095
CMD ["node", "server.mjs"]
