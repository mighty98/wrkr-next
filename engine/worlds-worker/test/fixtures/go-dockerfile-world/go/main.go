package main

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	mathrand "math/rand"
	"time"
)

// A CLI built by the repository's own Dockerfile; every value it prints comes
// from Go's own clock and random sources.
func main() {
	bytes := make([]byte, 8)
	_, _ = rand.Read(bytes)
	fmt.Println("bytes=" + hex.EncodeToString(bytes))
	fmt.Printf("pseudo=%d\n", mathrand.Intn(1000000))
	fmt.Printf("now=%d\n", time.Now().UnixMilli())
}
