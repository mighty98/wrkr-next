package main

import "math/rand"

// The auto-seeded global source of math/rand.
func pseudo() int { return rand.Intn(1000000) }
