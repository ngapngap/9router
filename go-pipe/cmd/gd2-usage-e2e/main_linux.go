//go:build linux

// gd2-usage-e2e is an offline client for the synthetic private usage callback.
package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"nine-router/go-pipe/internal/ipcv1"
	"nine-router/go-pipe/internal/usage"
)

func checkPrivate(path string, wanted os.FileMode) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || int(stat.Uid) != os.Geteuid() || info.Mode() != wanted {
		return errors.New("unexpected private path type, ownership or permissions")
	}
	return nil
}

func int64ptr(v int64) *int64 { return &v }

func run() error {
	socket := os.Getenv("GD2_E2E_SOCKET")
	token := os.Getenv("GD2_E2E_TOKEN")
	root := filepath.Dir(socket)
	if !filepath.IsAbs(socket) || filepath.Clean(socket) != socket || filepath.Base(socket) != "peer.sock" || len(token) != 48 {
		return errors.New("missing private fixture configuration")
	}
	if err := checkPrivate(root, os.ModeDir|0700); err != nil {
		return err
	}
	transport := &http.Transport{DisableKeepAlives: true, DisableCompression: true,
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			if err := checkPrivate(socket, os.ModeSocket|0600); err != nil {
				return nil, err
			}
			return (&net.Dialer{}).DialContext(ctx, "unix", socket)
		}}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	endpoint := "http://ipc" + ipcv1.UsagePath
	otherToken := strings.Repeat("0", len(token))
	if otherToken == token {
		otherToken = strings.Repeat("1", len(token))
	}
	for _, proofs := range [][]string{nil, {"invalid"}, {otherToken}, {token, token}} {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader([]byte("{}\n")))
		if err != nil {
			return err
		}
		req.Header.Set("content-type", "application/x-ndjson")
		// External proof candidates cannot stand in for the handler's own stamp.
		req.Header.Set("x-9r-go-peer", "1")
		req.Header.Set("x-9r-go-internal", ipcv1.UsagePath)
		req.Header.Set("x-9r-peer-token", token)
		for _, proof := range proofs {
			req.Header.Add("x-9r-ipc-token", proof)
		}
		res, err := client.Do(req)
		if err != nil {
			return err
		}
		_, readErr := io.Copy(io.Discard, res.Body)
		res.Body.Close()
		if readErr != nil || res.StatusCode != http.StatusForbidden {
			return errors.New("missing, invalid or duplicate IPC token was not refused")
		}
	}
	dir := filepath.Join(root, "outbox")
	if err := os.Mkdir(dir, 0700); err != nil {
		return err
	}
	ob, err := usage.Open(dir)
	if err != nil {
		return err
	}
	event := ipcv1.PipeUsage{V: 1, Kind: "pipeUsage", EventID: "gd2-e2e/attempt-e2e/final", RequestID: "gd2-e2e", AttemptID: "attempt-e2e",
		Outcome: "completed", UsageSource: "reported", Committed: true,
		Tokens:    ipcv1.UsageTokens{Input: int64ptr(40), Output: int64ptr(20), CachedInput: int64ptr(5), CacheCreation: int64ptr(2), ReasoningOutput: int64ptr(3)},
		UsageMeta: ipcv1.UsageMeta{Provider: "autoclaw", Model: "fixture-model", ConnectionID: "fixture-connection", Endpoint: "/v1/responses", StartedAtMS: time.Now().UnixMilli()}}
	if err := ob.Append(event); err != nil {
		return err
	}
	if err := ob.Flush(ctx, client, endpoint, token); !errors.Is(err, usage.ErrDelivery) || ob.Stats().Backlog != 1 || ob.Stats().Delivered != 0 {
		return errors.New("lost acknowledgment did not preserve the durable record")
	}
	// A fresh outbox instance rereads the durable queue; no live state is carried.
	ob, err = usage.Open(dir)
	if err != nil || ob.Stats().Backlog != 1 {
		return errors.New("outbox reopen did not recover the queued record")
	}
	if err := ob.Flush(ctx, client, endpoint, token); err != nil || ob.Stats().Backlog != 0 || ob.Stats().Delivered != 1 {
		return errors.New("replayed acknowledgment did not compact the outbox")
	}
	ob, err = usage.Open(dir)
	if err != nil || ob.Stats().Backlog != 0 {
		return errors.New("outbox compaction not visible after reopen")
	}
	event.Tokens.Output = int64ptr(99)
	if err := ob.Append(event); err != nil {
		return err
	}
	if err := ob.Flush(ctx, client, endpoint, token); !errors.Is(err, usage.ErrDelivery) || ob.Stats().Backlog != 1 || ob.Stats().Delivered != 0 {
		return errors.New("conflicting replay was not rejected without acknowledgment")
	}
	return nil
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintf(os.Stderr, "gd2 usage client: %v\n", err)
		os.Exit(1)
	}
}
