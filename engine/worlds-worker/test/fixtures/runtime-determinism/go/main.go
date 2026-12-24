package main

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"net"
	"net/http"
	"time"
)

// Every value below comes from Go's own clock or random sources, read through
// the vDSO and getrandom; the net/http server stamps its Date from the clock.
func main() {
	start := time.Now()
	bytes := make([]byte, 8)
	_, _ = rand.Read(bytes)
	// Measured before any goroutine runs: concurrent readers of a stepping clock see a scheduling-dependent sequence.
	elapsed := time.Since(start)
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		panic(err)
	}
	go func() {
		_ = http.Serve(listener, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte("ok")) }))
	}()
	response, err := http.Get("http://" + listener.Addr().String())
	if err != nil {
		panic(err)
	}
	_ = response.Body.Close()
	fmt.Println("bytes=" + hex.EncodeToString(bytes))
	fmt.Printf("pseudo=%d\n", pseudo())
	fmt.Printf("pseudo2=%d\n", pseudo2())
	fmt.Println("date=" + response.Header.Get("Date"))
	fmt.Printf("elapsed=%s\n", elapsed)
	fmt.Printf("now=%d\n", start.UnixMilli())
	for _, line := range append(runtimeRandomness(), keys()...) {
		fmt.Println(line)
	}
}
