package main

import "math/rand/v2"

// The runtime-seeded global source of math/rand/v2.
func pseudo2() int { return rand.IntN(1000000) }
