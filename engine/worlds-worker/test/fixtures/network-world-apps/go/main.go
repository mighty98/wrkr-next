// A Go service that calls an external HTTPS API and a gRPC ledger. It trusts
// only the system roots (SSL_CERT_FILE on Linux) and resolves names normally.
package main

import (
	"context"
	"crypto/tls"
	"fmt"
	"io"
	"net/http"
	"os"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials"
	"google.golang.org/grpc/encoding"
)

type rawCodec struct{}

func (rawCodec) Marshal(v any) ([]byte, error)      { return *(v.(*[]byte)), nil }
func (rawCodec) Unmarshal(data []byte, v any) error { *(v.(*[]byte)) = append([]byte(nil), data...); return nil }
func (rawCodec) Name() string                       { return "raw" }

func main() {
	encoding.RegisterCodec(rawCodec{})
	client := &http.Client{Timeout: 10 * time.Second}
	if response, err := client.Get("https://api.rates.example.com/v1/rates"); err != nil {
		fmt.Println("RATES-ERROR", err)
	} else {
		body, _ := io.ReadAll(response.Body)
		fmt.Println("RATES", response.StatusCode, string(body))
	}
	conn, err := grpc.NewClient("ledger.example.com:443", grpc.WithTransportCredentials(credentials.NewTLS(&tls.Config{})))
	if err != nil {
		fmt.Println("LEDGER-ERROR", err)
	} else {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		request, reply := []byte("amount=5"), []byte{}
		if err := conn.Invoke(ctx, "/ledger.v1.Ledger/Post", &request, &reply, grpc.ForceCodec(rawCodec{})); err != nil {
			fmt.Println("LEDGER-ERROR", err)
		} else {
			fmt.Println("LEDGER", string(reply))
		}
		cancel()
	}
	if _, err := client.Get("https://telemetry.vendor.example.io/collect"); err != nil {
		fmt.Println("ESCAPE-REFUSED")
	} else {
		fmt.Println("ESCAPE-ANSWERED")
		os.Exit(1)
	}
}
