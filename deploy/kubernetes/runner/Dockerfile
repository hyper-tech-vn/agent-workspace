FROM node:22.23.0-bookworm-slim
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates git gh openssh-client python3 ripgrep build-essential \
    && rm -rf /var/lib/apt/lists/*
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/playwright
RUN npm install -g --ignore-scripts --no-audit --no-fund \
    @openai/codex@0.179.0 @anthropic-ai/claude-code@2.1.352 \
    && rm -rf /var/lib/apt/lists/* /root/.npm
ARG RUNNER_EMBED_CHROMIUM=1
RUN case "$RUNNER_EMBED_CHROMIUM" in \
      1) npm install -g --ignore-scripts --no-audit --no-fund @playwright/cli@0.1.27 \
         && playwright-cli install-browser --with-deps chromium \
         && rm -rf /var/lib/apt/lists/* /root/.npm ;; \
      0) ;; \
      *) exit 1 ;; \
    esac
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && rm -rf /root/.npm
COPY server ./server
COPY public ./public
COPY deploy/kubernetes/runner/launch.mjs ./launch.mjs
COPY deploy/kubernetes/runner/with-preview.mjs /usr/local/bin/with-preview
COPY deploy/kubernetes/qa/client.mjs deploy/kubernetes/qa/contract.mjs /usr/local/lib/workspace-qa/
COPY deploy/kubernetes/runner/install-antigravity.py ./install-antigravity.py
RUN node "$(npm root -g)/@anthropic-ai/claude-code/install.cjs" \
    && python3 /app/install-antigravity.py \
    && groupadd --gid 986 workspace-owner \
    && useradd --uid 999 --gid 986 --no-create-home --home-dir /data/home workspace-owner \
    && chmod 0755 /usr/local/bin/with-preview /usr/local/lib/workspace-qa/client.mjs \
    && ln -s /usr/local/lib/workspace-qa/client.mjs /usr/local/bin/workspace-qa \
    && codex --version && claude --version && agy --version
USER node
ENV HOME=/data/home PLAYWRIGHT_MCP_BROWSER=chromium
