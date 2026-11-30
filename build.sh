#!/bin/bash
# Builds c8-calendar-server for every supported OS/CPU into dist/.  VERSION=1.2.3 ./build.sh
set -e
cd "$(dirname "$0")"
VERSION="${VERSION:-dev}"
mkdir -p dist
for t in linux/amd64 linux/arm64 linux/arm darwin/amd64 darwin/arm64 windows/amd64 windows/arm64 freebsd/amd64; do
  os=${t%/*}; arch=${t#*/}; ext=""; [ "$os" = windows ] && ext=.exe
  CGO_ENABLED=0 GOOS=$os GOARCH=$arch GOARM=7 go build -trimpath -ldflags="-s -w -X main.version=$VERSION" -o "dist/c8-calendar-server-$os-$arch$ext" .
  echo "built dist/c8-calendar-server-$os-$arch$ext"
done
