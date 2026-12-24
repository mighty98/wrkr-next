package main

import (
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"encoding/hex"
)

// Standard-library key generation from crypto/rand.Reader.
func keys() []string {
	signing, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		panic(err)
	}
	_, edwards, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		panic(err)
	}
	modulus, err := rsa.GenerateKey(rand.Reader, 1024)
	if err != nil {
		panic(err)
	}
	return append([]string{"ecdsa=" + signing.D.Text(16), "ed25519=" + hex.EncodeToString(edwards.Seed()), "rsa=" + modulus.D.Text(16)[:32]}, internalKeys()...)
}
