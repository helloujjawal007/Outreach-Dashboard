# Production Dockerfile for Outreach Dashboard with Headless Chromium & IPv4 DNS priority
FROM node:22-bookworm-slim

# Install Chromium, fonts, curl (for healthchecks), and shared libraries required for headless scraping & PDF rendering
RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium \
    curl \
    fonts-liberation \
    ca-certificates \
    libasound2 \
    libatk-bridge2.0-0 \
    libatk1.0-0 \
    libc6 \
    libcairo2 \
    libcups2 \
    libdbus-1-3 \
    libexpat1 \
    libfontconfig1 \
    libgbm1 \
    libgcc-s1 \
    libglib2.0-0 \
    libgtk-3-0 \
    libnspr4 \
    libnss3 \
    libpango-1.0-0 \
    libpangocairo-1.0-0 \
    libstdc++6 \
    libx11-6 \
    libx11-xcb1 \
    libxcb1 \
    libxcomposite1 \
    libxcursor1 \
    libxdamage1 \
    libxext6 \
    libxfixes3 \
    libxi6 \
    libxrandr2 \
    libxrender1 \
    libxss1 \
    libxtst6 \
    && rm -rf /var/lib/apt/lists/*

ENV CHROME_PATH=/usr/bin/chromium
ENV PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true
ENV NODE_ENV=production
ENV PORT=5001
ENV NODE_OPTIONS=--dns-result-order=ipv4first
ENV AUDITS_DIR=/app/server/data/audits
ENV PDF_CONCURRENCY=2
ENV PDF_TIMEOUT_MS=30000

WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY . .

# Build Vite frontend, prune dev-only packages (tsx is in dependencies), and prepare writable audit storage for non-root user
RUN npm run build \
    && npm prune --omit=dev \
    && mkdir -p /app/server/data/audits /app/server/data/audits/sent_archive \
    && chown -R node:node /app/server/data

USER node

EXPOSE 5001

HEALTHCHECK --interval=30s --timeout=5s --start-period=25s --retries=3 \
  CMD sh -c 'curl -fsS "http://127.0.0.1:${PORT:-5001}/api/health" || exit 1'

CMD ["npm", "start"]
