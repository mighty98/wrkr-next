// Stands for a customer's real providers in the calibration end-to-end test,
// each under its own CA and only for the customer's bearer token:
//   - a gRPC ledger (grpc-go) on 8444 answering /ledger.v1.Ledger/Post,
//   - a queue over TLS on 8445 that acknowledges a publish and keeps the
//     connection open, as a broker does,
//   - the payments provider's sandbox on 8446, creating a charge.
// Every request is logged as one PROVIDER line, so the test can see what
// reached the provider and what did not.
package main

import (
	"bufio"
	"context"
	"crypto/tls"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"

	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials"
	"google.golang.org/grpc/encoding"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
)

type rawCodec struct{}

func (rawCodec) Marshal(v any) ([]byte, error)      { return *(v.(*[]byte)), nil }
func (rawCodec) Unmarshal(data []byte, v any) error { *(v.(*[]byte)) = append([]byte(nil), data...); return nil }
func (rawCodec) Name() string                       { return "raw" }

func main() {
	encoding.RegisterCodec(rawCodec{})
	certificate, err := tls.LoadX509KeyPair("/tls/cert.pem", "/tls/key.pem")
	if err != nil {
		panic(err)
	}
	token := "Bearer " + os.Getenv("PROVIDER_TOKEN")
	config := &tls.Config{Certificates: []tls.Certificate{certificate}}

	ledger := grpc.NewServer(grpc.Creds(credentials.NewTLS(config)), grpc.ForceServerCodec(rawCodec{}), grpc.UnknownServiceHandler(func(_ any, stream grpc.ServerStream) error {
		method, _ := grpc.MethodFromServerStream(stream)
		request := []byte{}
		if err := stream.RecvMsg(&request); err != nil {
			return err
		}
		md, _ := metadata.FromIncomingContext(stream.Context())
		fmt.Printf("PROVIDER grpc %s %q\n", method, request)
		if values := md.Get("authorization"); len(values) != 1 || values[0] != token {
			return status.Error(codes.Unauthenticated, "unauthenticated")
		}
		if method != "/ledger.v1.Ledger/Post" || string(request) != "amount=5" {
			return status.Error(codes.InvalidArgument, "unknown posting")
		}
		reply := []byte("posted=1")
		return stream.SendMsg(&reply)
	}))
	grpcListener, err := net.Listen("tcp", ":8444")
	if err != nil {
		panic(err)
	}
	go func() { _ = ledger.Serve(grpcListener) }()

	queue, err := tls.Listen("tcp", ":8445", config)
	if err != nil {
		panic(err)
	}
	go func() {
		for {
			connection, err := queue.Accept()
			if err != nil {
				return
			}
			go func(connection net.Conn) {
				defer connection.Close()
				reader := bufio.NewReader(connection)
				for {
					line, err := reader.ReadString('\n')
					if err != nil {
						return
					}
					fmt.Printf("PROVIDER tls %q\n", line)
					if line == "PUBLISH charges 5\n" {
						_, _ = connection.Write([]byte("ACK 1\n"))
					}
				}
			}(connection)
		}
	}()

	sandbox := &http.Server{Addr: ":8446", TLSConfig: config, Handler: http.HandlerFunc(func(response http.ResponseWriter, request *http.Request) {
		body, _ := io.ReadAll(io.LimitReader(request.Body, 65536))
		fmt.Printf("PROVIDER https %s %s %s %q\n", request.Method, request.Host, request.URL.Path, body)
		if request.Header.Get("authorization") != token {
			response.WriteHeader(http.StatusUnauthorized)
			return
		}
		if request.Method != http.MethodPost || request.URL.Path != "/v1/charges" {
			response.WriteHeader(http.StatusNotFound)
			return
		}
		response.Header().Set("content-type", "application/json")
		response.WriteHeader(http.StatusCreated)
		_, _ = response.Write([]byte(`{"id":"ch_sandbox_1","status":"succeeded"}`))
	})}
	go func() { _ = sandbox.ListenAndServeTLS("", "") }()

	fmt.Println("REAL-PROVIDERS-READY")
	<-context.Background().Done()
}
