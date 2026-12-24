package main

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"strings"
	"time"
)

func main() {
	// os.Getenv("IGNORED") in a comment is not a boundary.
	args := os.Args[1:]
	name := os.Getenv("PW_NAME")
	if name == "" {
		name = "-"
	}
	stdin, _ := io.ReadAll(os.Stdin)
	content := "-"
	if bytes, err := os.ReadFile("input.txt"); err == nil {
		content = string(bytes)
	}
	_ = os.WriteFile("result.txt", []byte(name+":"+strings.TrimSpace(content)), 0o644)
	now := time.Now().UnixMilli()
	noise := make([]byte, 8)
	_, _ = rand.Read(noise)
	fmt.Println("args=" + strings.Join(args, ","))
	fmt.Println("name=" + name)
	fmt.Println("stdin=" + strings.TrimSpace(string(stdin)))
	fmt.Println("file=" + strings.TrimSpace(content))
	fmt.Printf("now=%d\n", now)
	fmt.Println("random=" + hex.EncodeToString(noise))
	fmt.Fprintln(os.Stderr, "probe done")
	if len(args) > 0 && args[0] == "fail" {
		os.Exit(3)
	}
}
