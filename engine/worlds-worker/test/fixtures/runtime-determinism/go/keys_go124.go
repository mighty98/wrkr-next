//go:build go1.24

package main

import (
	"crypto/mlkem"
	"encoding/hex"
)

// Go 1.24+ ML-KEM key generation draws from the standard library's internal
// generator, never from crypto/rand.Reader.
func internalKeys() []string {
	key, err := mlkem.GenerateKey768()
	if err != nil {
		panic(err)
	}
	return []string{"mlkem=" + hex.EncodeToString(key.Bytes())}
}
