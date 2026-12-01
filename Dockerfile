FROM --platform=$BUILDPLATFORM golang:1.24-alpine AS build
ARG TARGETOS TARGETARCH VERSION=dev
WORKDIR /src
COPY go.mod ./
COPY *.go ./
COPY web ./web
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH GOARM=7 go build -trimpath -ldflags="-s -w -X main.version=${VERSION#v}" -o /c8-calendar-server .

FROM alpine:3.20
RUN adduser -D -u 1000 c8cal && mkdir /data && chown c8cal /data
COPY --from=build /c8-calendar-server /usr/local/bin/c8-calendar-server
USER c8cal
ENV C8CAL_DATA=/data C8CAL_LISTEN=:5232
VOLUME /data
EXPOSE 5232
HEALTHCHECK --interval=60s --timeout=5s CMD wget -qO- http://127.0.0.1:5232/healthz || exit 1
ENTRYPOINT ["c8-calendar-server"]
CMD ["serve"]
