package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"sync"

	pipe "nine-router/go-pipe/benchmark"
)

// socketInput communicates a producer read failure before the same socket EOF
// can be mistaken for a clean upstream EOF. Control metadata is in-process,
// not a production wire protocol; only SSE payload bytes cross the socket.
type socketInput struct {
	conn      *net.UnixConn
	ingress   <-chan error
	closed    chan struct{}
	closeOnce sync.Once
	eof       sync.Once
	eofErr    error
}

func (s *socketInput) Read(p []byte) (int, error) {
	n, err := s.conn.Read(p)
	if err == io.EOF {
		s.eof.Do(func() {
			select {
			case s.eofErr = <-s.ingress:
			case <-s.closed:
				s.eofErr = net.ErrClosed
			}
		})
		if s.eofErr != nil {
			return n, s.eofErr
		}
	}
	return n, err
}

// Run owns its ReadCloser. Shut down only reads; the worker owns the write
// side and must leave it available until all emitted bytes drain correctly.
func (s *socketInput) Close() error {
	s.closeOnce.Do(func() {
		close(s.closed)
		_ = s.conn.CloseRead()
	})
	return nil
}

// runUDS replays through one AF_UNIX stream in a private temporary directory.
// The caller hands over src; as with pipe.Run, Close must unblock a pending Read
// if the source may block. dst is borrowed and is not closed by runUDS.
func runUDS(ctx context.Context, src io.ReadCloser, dst io.Writer, opts pipe.Options) (pipe.Stats, error) {
	return runUDSObserved(ctx, src, dst, opts, nil)
}

type udsHooks struct {
	wrapClientWrites func(io.Writer) io.Writer
	wrapServerInput  func(io.ReadCloser) io.ReadCloser
}

func runUDSObserved(ctx context.Context, src io.ReadCloser, dst io.Writer, opts pipe.Options, hooks *udsHooks) (pipe.Stats, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	var closeSourceOnce sync.Once
	closeSource := func() { closeSourceOnce.Do(func() { _ = src.Close() }) }
	defer closeSource()

	dir, err := os.MkdirTemp("", "pp-")
	if err != nil {
		return pipe.Stats{}, fmt.Errorf("create UDS directory: %w", err)
	}
	defer os.RemoveAll(dir)
	addr := &net.UnixAddr{Name: filepath.Join(dir, "sock"), Net: "unix"}
	listener, err := net.ListenUnix("unix", addr)
	if err != nil {
		return pipe.Stats{}, fmt.Errorf("listen on private UDS: %w", err)
	}
	defer listener.Close()

	conn, err := (&net.Dialer{}).DialContext(ctx, "unix", addr.Name)
	if err != nil {
		return pipe.Stats{}, fmt.Errorf("dial private UDS: %w", err)
	}
	client := conn.(*net.UnixConn)
	defer client.Close()
	stopAccept := context.AfterFunc(ctx, func() { _ = listener.Close() })
	server, err := listener.AcceptUnix()
	stopAccept()
	if err != nil {
		if ctx.Err() != nil {
			return pipe.Stats{}, ctx.Err()
		}
		return pipe.Stats{}, fmt.Errorf("accept private UDS: %w", err)
	}
	defer server.Close()
	// There is only one peer, and there is no further bind/dial surface.
	_ = listener.Close()

	var closeAllOnce sync.Once
	closeAll := func() {
		closeAllOnce.Do(func() {
			_ = client.Close()
			_ = server.Close()
			closeSource()
		})
	}
	stopClose := context.AfterFunc(ctx, closeAll)
	defer stopClose()
	defer closeAll()

	ingress := make(chan error, 1)
	producerDone := make(chan struct{})
	go func() {
		defer close(producerDone)
		var ingressWriter io.Writer = client
		if hooks != nil {
			ingressWriter = hooks.wrapClientWrites(client)
		}
		_, copyErr := io.Copy(ingressWriter, src)
		ingress <- copyErr
		if err := client.CloseWrite(); err != nil {
			_ = client.Close() // release the receiver if shutdown failed
		}
	}()

	type result struct {
		stats pipe.Stats
		err   error
	}
	workerDone := make(chan result, 1)
	go func() {
		var input io.ReadCloser = &socketInput{conn: server, ingress: ingress, closed: make(chan struct{})}
		if hooks != nil {
			input = hooks.wrapServerInput(input)
		}
		stats, runErr := pipe.Run(ctx, input, server, opts)
		if err := server.CloseWrite(); err != nil && ctx.Err() == nil {
			runErr = errors.Join(runErr, fmt.Errorf("finish UDS output: %w", err))
			_ = server.Close()
		}
		workerDone <- result{stats: stats, err: runErr}
	}()

	_, copyErr := io.Copy(dst, client)
	ctxErr := ctx.Err()
	if copyErr != nil {
		cancel()
	}
	worker := <-workerDone
	// A queue refusal can stop before ingress EOF. Close both connections and
	// src to unblock the producer without treating the teardown as a failure.
	closeAll()
	<-producerDone
	if copyErr != nil && (ctxErr == nil || !errors.Is(copyErr, net.ErrClosed)) {
		return worker.stats, errors.Join(fmt.Errorf("stream UDS output: %w", copyErr), ctxErr, worker.err)
	}
	return worker.stats, errors.Join(ctx.Err(), worker.err)
}
