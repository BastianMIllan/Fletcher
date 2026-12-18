# Fletcher rip-cinematic render service.
# The Playwright base image ships a matched Chromium + every system lib headless Chrome needs
# (fonts, GL, etc.) — the reliable way to run WebGL headless. We add ffmpeg for WebM -> MP4.
FROM mcr.microsoft.com/playwright:v1.48.0-jammy

RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install deps first for layer caching. --omit=dev keeps the image lean; the browser is already
# in the base image, so PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD avoids re-downloading it.
COPY package.json ./
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
RUN npm install --omit=dev

COPY server.mjs ./

ENV NODE_ENV=production
# Render sets PORT; default to 10000 for local runs.
ENV PORT=10000
EXPOSE 10000

CMD ["node", "server.mjs"]
