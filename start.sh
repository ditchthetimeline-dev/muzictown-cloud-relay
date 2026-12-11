#!/bin/sh
# MuzicTown Cloud Relay 4.3.0, WHIP edition (Dockerfile.whip): the front door starts MediaMTX, the v3 WebSocket bridge and the ffmpeg fan-out itself.
exec node /app/relay-manager.js serve
