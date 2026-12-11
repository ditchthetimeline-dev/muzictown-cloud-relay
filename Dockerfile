# MuzicTown Cloud Relay 4.3.0 - the DEFAULT: one tiny container, Node.js + ffmpeg + one script (muzictown-rtmp-bridge.js).
# Browser -> secure WebSocket (wss://) -> ffmpeg -> RTMP to YouTube, Facebook, Instagram, TikTok, Twitch. It needs only the ONE HTTP port that every free host gives you,
# so it runs on Render, Hugging Face Spaces (Docker SDK), Railway, Fly.io and any Docker host at $0. (WebRTC / WHIP is the optional ./Dockerfile.whip, for servers with UDP 8189 open.)
# Created by Ashwani Kumar Sharma for muzictown.com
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
