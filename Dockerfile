ARG ALPINE_MIRROR=
ARG NPM_REGISTRY=

FROM node:22-alpine3.22 AS base

ARG ALPINE_MIRROR
ARG NPM_REGISTRY

RUN if [ -n "${ALPINE_MIRROR}" ]; then sed -i "s|dl-cdn.alpinelinux.org|${ALPINE_MIRROR}|g" /etc/apk/repositories; fi && \
    if [ -n "${NPM_REGISTRY}" ]; then npm config set registry "${NPM_REGISTRY}"; fi && \
    apk add --no-cache openssl

FROM base AS prepare

RUN apk add --no-cache git python3
RUN git clone --depth=1 -b main https://github.com/SAENE/smanga-adonis.git /smanga-adonis
RUN rm -rf \
        /smanga-adonis/.git && \
    node --input-type=commonjs -e 'const fs=require("fs"),path=require("path"),dir="/smanga-adonis/data-example/file";if(fs.existsSync(dir)){const apks=fs.readdirSync(dir).filter(n=>n.toLowerCase().endsWith(".apk")).sort((a,b)=>{const pa=(a.match(/\d+/g)||[]).map(Number),pb=(b.match(/\d+/g)||[]).map(Number);for(let i=0;i<Math.max(pa.length,pb.length);i++){const d=(pb[i]||0)-(pa[i]||0);if(d)return d}return b.localeCompare(a)});for(const old of apks.slice(1))fs.unlinkSync(path.join(dir,old))}'

FROM prepare AS builder

WORKDIR /smanga-adonis
RUN npm install
RUN npm run build

FROM base AS web-builder

ARG NPM_REGISTRY

WORKDIR /smanga-web
COPY package*.json ./
RUN if [ -n "${NPM_REGISTRY}" ]; then sed -i "s|https://registry.npmjs.org|${NPM_REGISTRY%/}|g" package-lock.json; fi && \
    npm install --no-audit --no-fund
COPY . .
RUN npm run build-docker

FROM base

ENV S6_SERVICES_GRACETIME=30000 \
    S6_KILL_GRACETIME=60000 \
    S6_BEHAVIOUR_IF_STAGE2_FAILS=2 \
    S6_CMD_WAIT_FOR_SERVICES_MAXTIME=0 \
    S6_SYNC_DISKS=1 \
    LANG=C.UTF-8 \
    PS1="\[\e[32m\][\[\e[m\]\[\e[36m\]\u \[\e[m\]\[\e[37m\]@ \[\e[m\]\[\e[34m\]\h\[\e[m\]\[\e[32m\]]\[\e[m\] \[\e[37;35m\]in\[\e[m\] \[\e[33m\]\w\[\e[m\] \[\e[32m\][\[\e[m\]\[\e[37m\]\d\[\e[m\] \[\e[m\]\[\e[37m\]\t\[\e[m\]\[\e[32m\]]\[\e[m\] \n\[\e[1;31m\]$ \[\e[0m\]" \
    TZ='Asia/Shanghai' \
    PUID=1000 \
    PGID=1000

COPY --from=builder /smanga-adonis/build /app/adonis
COPY --from=builder /smanga-adonis/prisma /app/adonis/prisma
COPY --from=builder /smanga-adonis/data-example/config/smanga.json /app/adonis/smanga.json
COPY --from=builder /smanga-adonis/data-example/file /app/adonis/file
COPY --from=web-builder /smanga-web/dist/docker /app/smanga-website

RUN apk add --no-cache \
        bash \
        shadow \
        tzdata \
        jq \
        s6-overlay

RUN cd /app/adonis && \
    npm ci --omit=dev --no-audit --no-fund --no-cache && \
    rm -rf /root/.npm /tmp/* \
        node_modules/.prisma \
        node_modules/@prisma/client/runtime/*.wasm && \
    find node_modules -type f -name '*.map' -delete && \
    { [ ! -d node_modules/swagger-ui-dist ] || find node_modules/swagger-ui-dist -mindepth 1 \
        ! -name 'package.json' ! -name 'swagger-ui.css' ! -name 'swagger-ui-bundle.js' -delete; } && \
    node --input-type=commonjs -e 'const fs=require("fs"),path=require("path"),crypto=require("crypto"),seen=new Map();const walk=d=>{if(!fs.existsSync(d))return;for(const e of fs.readdirSync(d,{withFileTypes:true})){const p=path.join(d,e.name);if(e.isDirectory()){walk(p);continue}if(!e.isFile())continue;const s=fs.statSync(p);if(s.size<1048576)continue;const h=crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex"),prev=seen.get(h);if(!prev)seen.set(h,{p,ino:s.ino});else if(prev.ino!==s.ino){fs.unlinkSync(p);fs.linkSync(prev.p,p)}}};walk("node_modules/@prisma/engines");walk("node_modules/prisma")' && \
    mkdir cache

RUN addgroup -S smanga -g 918 && \
    adduser -S smanga -G smanga -h /app -u 918 -s /bin/bash

COPY --chmod=755 ./docker /

ENTRYPOINT [ "/init" ]

VOLUME [ "/data" ]

EXPOSE ${WEB_PORT:-9797}
