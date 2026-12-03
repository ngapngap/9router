package pipe

import (
	"context"
	"io"
	"sync/atomic"
	"time"
)

const (
	MaxCoalesce  = 3 * time.Millisecond
	batchBytes   = 32 * 1024
	headBytes    = 256 * 1024
	bufferBudget = 4 * 1024 * 1024
)

// The same budget covers allocation capacity for optional head and coalescing
// buffers. Exhaustion bypasses buffering rather than blocking another stream.
var retainedBytes atomic.Int64

func reserve(size int) []byte {
	for {
		old := retainedBytes.Load()
		if old+int64(size) > bufferBudget {
			return nil
		}
		if retainedBytes.CompareAndSwap(old, old+int64(size)) {
			return make([]byte, 0, size)
		}
	}
}

func release(b []byte) {
	if b != nil {
		retainedBytes.Add(-int64(cap(b)))
	}
}

type output struct {
	ctx      context.Context
	dst      io.Writer
	window   time.Duration
	written  bool
	batch    []byte
	deadline time.Time
}

func (o *output) close() { release(o.batch); o.batch = nil }

func (o *output) write(b []byte) error {
	if len(b) == 0 {
		return nil
	}
	if err := o.ctx.Err(); err != nil {
		return err
	}
	n, err := o.dst.Write(b)
	if err != nil {
		return err
	}
	if n != len(b) {
		return io.ErrShortWrite
	}
	o.written = true
	if w, ok := o.dst.(interface{ Flush() error }); ok {
		return w.Flush()
	}
	return nil
}

func (o *output) flush() error {
	b := o.batch
	o.batch = nil
	o.deadline = time.Time{}
	defer release(b)
	return o.write(b)
}

func (o *output) frame(b []byte, immediate bool) error {
	if len(b) == 0 {
		return nil
	}
	if immediate || o.window == 0 || len(b) > batchBytes {
		if err := o.flush(); err != nil {
			return err
		}
		return o.write(b)
	}
	if len(o.batch)+len(b) > batchBytes || (!o.deadline.IsZero() && !time.Now().Before(o.deadline)) {
		if err := o.flush(); err != nil {
			return err
		}
	}
	if o.batch == nil {
		o.batch = reserve(batchBytes)
		if o.batch == nil {
			return o.write(b)
		}
		o.deadline = time.Now().Add(o.window)
	}
	o.batch = append(o.batch, b...)
	if len(o.batch) == batchBytes {
		return o.flush()
	}
	return nil
}
