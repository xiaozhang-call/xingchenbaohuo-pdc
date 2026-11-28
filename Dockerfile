# teleagent-dashboard — TeleAgent 云电脑保活/积分/电源管理控制台
# 鉴权用页面「账号登录」（JWT 自动落盘 data/jwt.txt 并自动续期）
# 基础镜像走 DaoCloud 公共加速（docker.io/library/node 的国内缓存），
# 构建机拉不到 Docker Hub 时无需改任何配置；若想强制回官方源，
# 构建时传 --build-arg NODE_IMAGE=node:20-alpine 即可。
ARG NODE_IMAGE=docker.m.daocloud.io/library/node:20-alpine
FROM ${NODE_IMAGE}

# 时区：装 tzdata 并设 TZ，保证日志/定时任务（领取时间、重启计划）按北京时间走
RUN apk add --no-cache tzdata
ENV TZ=Asia/Shanghai

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --registry=https://registry.npmmirror.com && npm cache clean --force
COPY server.js ./
COPY lib ./lib
COPY public ./public

ENV PORT=8590
# 容器内监听全部网卡，宿主机 docker port 映射才能访问（裸 node 直跑默认 127.0.0.1）
# 注意：容器里必须 0.0.0.0，所以 server 的「非回环必须有面板密码」闸门需要 TA_ALLOW_INSECURE=1；
#       宿主机端口默认只绑 127.0.0.1（见 docker-compose.yml），对外暴露前请务必设面板密码并去掉该变量。
ENV TA_HOST=0.0.0.0
EXPOSE 8590
VOLUME ["/app/data"]

# 探活：/api/health 不需要登录、不含敏感信息
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8590)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]