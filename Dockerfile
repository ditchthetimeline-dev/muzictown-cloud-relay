# MuzicTown Cloud Relay 3.0.0 - a tiny container: Node.js + ffmpeg + one script (muzictown-rtmp-bridge.js).
# Runs on Render, Railway, Hugging Face Spaces (Docker SDK), Fly.io, or any Docker host. Created by Ashwani Kumar Sharma for muzictown.com
FROM node:22-bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json muzictown-rtmp-bridge.js ./
# the host decides the port (Render: PORT, Railway: PORT, Hugging Face: 7860)
ENV MT_BRIDGE_HOST=0.0.0.0 \
    MT_BRIDGE_CONFIG=/tmp/muzictown-bridge.config.json \
    PORT=7860 \
    NODE_ENV=production
USER node
EXPOSE 7860
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD node -e "require('http').get({host:'127.0.0.1',port:process.env.PORT||7860,path:'/healthz'},r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"
CMD ["node", "muzictown-rtmp-bridge.js"]
