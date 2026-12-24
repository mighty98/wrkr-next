FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json server.js ./
RUN npm ci --omit=dev --no-audit --no-fund
EXPOSE 8080
CMD ["node", "server.js"]
