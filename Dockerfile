FROM node:22.23.0-bookworm-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --omit=optional --ignore-scripts && mkdir /data && chown node:node /data
COPY server ./server
COPY public ./public
USER node
ENV WORKSPACE_HOST=0.0.0.0 WORKSPACE_PORT=4400 WORKSPACE_STATE=/data
EXPOSE 4400
CMD ["node","server/hub.mjs"]
