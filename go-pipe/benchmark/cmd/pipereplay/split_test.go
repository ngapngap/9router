package main

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestSplitRejectsWrongPeerSecret(t *testing.T) {
	addr := &net.UnixAddr{Name: filepath.Join(t.TempDir(), "s"), Net: "unix"}
	// Use the short system temporary root for platforms with small sockaddr_un.
	if len(addr.Name) >= 96 {
		dir, err := os.MkdirTemp("", splitPrefix)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(dir) })
		addr.Name = filepath.Join(dir, "s")
	}
	listener, err := net.ListenUnix("unix", addr)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	client, err := net.DialUnix("unix", nil, addr)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	server, err := listener.AcceptUnix()
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()
	peer := make(chan error, 1)
	go func() { peer <- splitAuth(client, bytes.Repeat([]byte{0x11}, 32), false) }()
	if err := splitAuth(server, bytes.Repeat([]byte{0x22}, 32), true); err == nil {
		t.Error("invalid serving proof accepted")
	}
	_ = server.Close()
	if err := <-peer; err == nil {
		t.Error("invalid client accepted")
	}
}

func TestSplitRejectsChangedWireAndReaps(t *testing.T) {
	c := workerFixture(t, "uds")
	fixture, err := loadVerified(c)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	s, err := startSplit(ctx, fixture)
	if err != nil {
		t.Fatal(err)
	}
	defer s.close()
	fixture.upstream = append([]byte(nil), fixture.upstream...)
	i := bytes.Index(fixture.upstream, []byte("hello"))
	if i < 0 {
		t.Fatal("missing test content")
	}
	fixture.upstream[i] ^= 1
	if got, err := s.replay(ctx, c, fixture); err == nil || got.Sample.Success {
		t.Fatal("tampered ingress received a success report")
	}
	s.close()
	if s.cmd != nil {
		t.Fatal("serving child was not reaped")
	}
	if _, err := os.Lstat(s.dir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("private directory leaked: %v", err)
	}
}

func TestSplitCancellationUnblocksParent(t *testing.T) {
	c := workerFixture(t, "uds")
	fixture, err := loadVerified(c)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	s, err := startSplit(ctx, fixture)
	if err != nil {
		t.Fatal(err)
	}
	defer s.close()
	cancel()
	if _, err := s.replay(ctx, c, fixture); err == nil {
		t.Fatal("cancelled split returned success")
	}
	s.close()
	if s.cmd != nil {
		t.Fatal("cancelled child was not reaped")
	}
}

func TestSplitModeRequiresWorkerUDS(t *testing.T) {
	for _, args := range [][]string{{"-split-pid", "-mode", "uds"}, append(workerFlags(workerFixture(t, "pure")), "-split-pid")} {
		if _, err := parseArgs(args, io.Discard); err == nil {
			t.Fatal("admitted split configuration outside persistent UDS")
		}
	}
}
