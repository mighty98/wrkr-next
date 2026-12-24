package main

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"hash/maphash"
	"strings"
	"sync"
)

// The Go runtime's own randomness: map hash seeds and iteration order, the
// choice among ready select cases, maphash and sync.Map seeds, each drawn by
// the goroutine that uses them.
func runtimeRandomness() []string {
	counts := map[string]int{}
	for i := 0; i < 32; i++ {
		counts[fmt.Sprint("k", i)] = i
	}
	var registry sync.Map
	for i := 0; i < 32; i++ {
		registry.Store(i, i)
	}
	var registered strings.Builder
	registry.Range(func(key, _ any) bool { fmt.Fprint(&registered, key, ","); return true })
	var hash maphash.Hash
	hash.WriteString("worlds")
	workers := make([]string, 4)
	var group sync.WaitGroup
	for i := range workers {
		group.Add(1)
		go func(i int) { defer group.Done(); workers[i] = order(counts) + "/" + choices()[:8] }(i)
	}
	group.Wait()
	return []string{"map=" + order(counts), "select=" + choices(), fmt.Sprintf("maphash=%x", hash.Sum64()), "syncmap=" + digest(registered.String()), "goroutines=" + strings.Join(workers, ",")}
}

func order(counts map[string]int) string {
	var keys strings.Builder
	for key := range counts {
		keys.WriteString(key + ",")
	}
	return digest(keys.String())
}

func choices() string {
	left, right := make(chan int, 64), make(chan int, 64)
	for i := 0; i < 64; i++ {
		left <- 1
		right <- 2
	}
	var picked strings.Builder
	for i := 0; i < 64; i++ {
		select {
		case <-left:
			picked.WriteByte('l')
		case <-right:
			picked.WriteByte('r')
		}
	}
	return picked.String()
}

func digest(text string) string {
	sum := sha256.Sum256([]byte(text))
	return hex.EncodeToString(sum[:8])
}
