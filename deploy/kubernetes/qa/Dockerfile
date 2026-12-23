FROM node:22.23.0-bookworm-slim
WORKDIR /app
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/playwright HOME=/tmp
COPY deploy/kubernetes/qa/package.json deploy/kubernetes/qa/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-fund --no-audit \
    && node node_modules/playwright/cli.js install --with-deps chromium \
    && rm -rf /var/lib/apt/lists/* /root/.npm
COPY deploy/kubernetes/qa/browser.mjs deploy/kubernetes/qa/server.mjs deploy/kubernetes/qa/contract.mjs ./
USER node
ENTRYPOINT ["node", "/app/browser.mjs"]
