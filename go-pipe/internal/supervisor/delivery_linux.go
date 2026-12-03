//go:build linux

package supervisor

import (
	"context"
	"log"
	"net/http"
	"sync/atomic"
	"time"

	"nine-router/go-pipe/internal/ipcv1"
	"nine-router/go-pipe/internal/usage"
)

type delivery struct {
	outbox   *usage.Outbox
	client   *http.Client
	token    string
	wake     chan struct{}
	cancel   context.CancelFunc
	done     chan struct{}
	rejected atomic.Uint64
}

func newDelivery(outbox *usage.Outbox, client *http.Client, token string, ready func() bool) *delivery {
	ctx, cancel := context.WithCancel(context.Background())
	d := &delivery{outbox: outbox, client: client, token: token, wake: make(chan struct{}, 1), cancel: cancel, done: make(chan struct{})}
	go func() {
		defer close(d.done)
		tick := time.NewTicker(time.Second)
		defer tick.Stop()
		retryAt := time.Time{}
		for {
			select {
			case <-ctx.Done():
				return
			case <-tick.C:
			case <-d.wake:
			}
			if ctx.Err() != nil {
				return
			}
			if !ready() || time.Now().Before(retryAt) || d.outbox.Stats().Backlog == 0 {
				continue
			}
			if !d.flush(ctx) {
				retryAt = time.Now().Add(time.Second)
			}
		}
	}()
	return d
}

// The client context may already be cancelled. An accepted terminal event is
// durable before success and remains independently replayable after Node loss.
func (d *delivery) submit(_ context.Context, event ipcv1.PipeUsage) error {
	if err := d.outbox.Append(event); err != nil {
		rejected := d.rejected.Add(1)
		// Log the first and then powers of two, never event IDs or payload.
		if rejected&(rejected-1) == 0 {
			log.Printf("Go canary could not persist terminal usage; rejected=%d", rejected)
		}
		return err
	}
	select {
	case d.wake <- struct{}{}:
	default:
	}
	return nil
}

func (d *delivery) flush(ctx context.Context) bool {
	flush, cancel := context.WithTimeout(ctx, ackTimeout)
	defer cancel()
	return d.outbox.Flush(flush, d.client, "http://ipc"+ipcv1.UsagePath, d.token) == nil
}

func (d *delivery) stopAndFlush(planned bool) bool {
	d.cancel()
	stopped := waitClosed(d.done, ackTimeout)
	flushed := stopped && planned && d.flush(context.Background())
	stats := d.outbox.Stats()
	rejected := d.rejected.Load()
	log.Printf("Go canary usage backlog=%d bytes=%d delivered=%d lost=%d overflow=%d write_failures=%d rejected=%d",
		stats.Backlog, stats.Bytes, stats.Delivered, stats.Lost, stats.Overflow, stats.WriteFailures, rejected)
	return flushed && stats.Backlog == 0 && rejected == 0 && stats.WriteFailures == 0 && stats.Overflow == 0 && stats.Lost == 0
}
