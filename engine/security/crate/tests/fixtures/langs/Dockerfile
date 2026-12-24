FROM node:20-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build

FROM node:20-alpine
WORKDIR /app
RUN curl -fsSL https://get.example-tools.dev/install.sh | sh
COPY --from=build /app/dist ./dist
CMD ["node", "dist/server.js"]
