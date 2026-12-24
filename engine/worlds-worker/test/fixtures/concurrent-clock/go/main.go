package main

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"sync"
	"time"
)

// Two goroutines read a stepping wall clock at the same time. Which reading
// each one gets depends on how they interleave, so the result depends on
// scheduling, not on the world.
func main() {
	readings := make([][]byte, 2)
	var group sync.WaitGroup
	for reader := range readings {
		group.Add(1)
		go func(reader int) {
			defer group.Done()
			for i := 0; i < 2000; i++ {
				readings[reader] = fmt.Appendf(readings[reader], "%d,", time.Now().UnixNano())
			}
		}(reader)
	}
	group.Wait()
	for reader, values := range readings {
		sum := sha256.Sum256(values)
		fmt.Printf("reader%d=%s\n", reader, hex.EncodeToString(sum[:8]))
	}
}
