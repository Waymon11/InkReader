FROM node:22-alpine AS deps
WORKDIR /app/server
COPY server/package.json server/package-lock.json* ./
RUN npm install --omit=dev

FROM node:22-alpine
WORKDIR /app
RUN apk add --no-cache tzdata \
    && cp /usr/share/zoneinfo/Asia/Shanghai /etc/localtime \
    && echo "Asia/Shanghai" > /etc/timezone
ENV NODE_ENV=production TZ=Asia/Shanghai
COPY --from=deps /app/server/node_modules ./server/node_modules
COPY server/package.json ./server/
COPY server/src ./server/src
COPY web ./web
EXPOSE 8080
VOLUME ["/app/data", "/app/books", "/app/cache"]
CMD ["node", "server/src/index.js"]
