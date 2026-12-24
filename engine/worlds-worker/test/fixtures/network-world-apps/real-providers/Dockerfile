FROM golang:1.23-alpine AS build
WORKDIR /src
COPY go.mod main.go ./
RUN go get google.golang.org/grpc@v1.67.1 && go mod tidy && CGO_ENABLED=0 go build -o /providers .
FROM scratch
COPY --from=build /providers /providers
EXPOSE 8444 8445 8446
ENTRYPOINT ["/providers"]
