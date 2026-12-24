FROM --platform=$BUILDPLATFORM golang:1.22-alpine AS build
ENV GOFLAGS=-trimpath
WORKDIR /src
COPY go.mod ./
COPY *.go ./
ARG TARGETOS TARGETARCH
RUN --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH \
    go build -o /out/probe .

FROM scratch
COPY --from=build /out/probe /probe
ENTRYPOINT ["/probe"]
