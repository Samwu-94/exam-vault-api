FROM node:24-alpine

WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY public ./public
COPY templates ./templates
COPY certs ./certs

ENV HOST=0.0.0.0
ENV PORT=8080
ENV DATABASE_PATH=/data/exam-vault.sqlite

VOLUME ["/data"]
EXPOSE 8080

CMD ["node", "src/server.js"]
