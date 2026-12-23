FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY engine.js server.js ./
COPY public ./public
ENV HOST=0.0.0.0 PORT=8090 DATA_DIR=/data
VOLUME /data
EXPOSE 8090
CMD ["node", "server.js"]
