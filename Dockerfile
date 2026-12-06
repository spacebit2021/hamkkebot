FROM node:20-alpine
WORKDIR /app
# 어르신 이야기 영상 만들기: ffmpeg(libass 자막 포함)와 한글 글꼴 (Noto Sans CJK)
RUN apk add --no-cache ffmpeg font-noto-cjk
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY . .
EXPOSE 3000
CMD ["node", "server.js"]
