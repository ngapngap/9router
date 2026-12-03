//go:build linux

package main

import (
	"context"
	"os"
	"os/signal"
	"syscall"

	"nine-router/go-pipe/internal/supervisor"
)

func main() {
	intent, unregister := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	status := supervisor.Run(intent)
	unregister()
	os.Exit(status)
}
