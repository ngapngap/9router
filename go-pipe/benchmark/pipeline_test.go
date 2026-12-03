package pipe

import (
	"bytes"
	"context"
	"errors"
	"io"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const rawContent = `data: {"id":"chatcmpl-fixture","object":"chat.completion.chunk","created":1,"choices":[{"index":0,"delta":{"content":"hé 🌍"}}]}` + "\n\n"
const rawStop = `data: {"id":"chatcmpl-fixture","object":"chat.completion.chunk","created":1,"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}` + "\n\n"
const rawUsage = `data: {"id":"chatcmpl-fixture","object":"chat.completion.chunk","created":1,"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":8,"total_tokens":108,"prompt_tokens_details":{"cached_tokens":13},"completion_tokens_details":{"reasoning_tokens":2}}}` + "\n\n"

func TestPeekQueueAndUTF8ByteCap(t *testing.T) {
	q := "event: zwork_queue\ndata: {\"status\":\"queueing\",\"subtitle\":\"busy\"}\n\n"
	_, got := peek(context.Background(), strings.NewReader(q), PeekWindow)
	if got == nil || got.Status != 429 || got.Code != 810003 || !strings.Contains(got.Message, "busy") {
		t.Fatalf("refusal = %+v", got)
	}
	input := ":" + strings.Repeat("é", 8192) + "\n\n" + q + rawContent
	r, got := peek(context.Background(), strings.NewReader(input), PeekWindow)
	if got != nil {
		t.Fatal("inspected past byte cap")
	}
	all, e := io.ReadAll(r)
	if e != nil || string(all) != input {
		t.Fatalf("replay changed: len=%d, err=%v", len(all), e)
	}
}

type scriptedReader struct {
	entered chan struct{}
	late    chan readResult
	calls   atomic.Int32
	active  atomic.Int32
}

func (r *scriptedReader) Read(p []byte) (int, error) {
	if r.active.Add(1) != 1 {
		panic("concurrent upstream read")
	}
	defer r.active.Add(-1)
	switch r.calls.Add(1) {
	case 1:
		return copy(p, ": initial\n\n"), nil
	case 2:
		close(r.entered)
		late := <-r.late
		return copy(p, late.data), late.err
	default:
		return 0, io.EOF
	}
}

func TestPeekTimeoutAdoptsOnePendingReadAndPreservesFailure(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	r := &scriptedReader{entered: make(chan struct{}), late: make(chan readResult, 1)}
	defer close(r.late)
	replay, queue := peek(ctx, r, 20*time.Millisecond)
	if queue != nil {
		t.Fatal(queue)
	}
	select {
	case <-r.entered:
	case <-ctx.Done():
		t.Fatal("pending read did not start")
	}
	if r.calls.Load() != 2 {
		t.Fatalf("read calls before replay: %d", r.calls.Load())
	}
	failure := errors.New("late upstream failure")
	r.late <- readResult{[]byte("tail"), failure}
	all, e := io.ReadAll(replay)
	if string(all) != ": initial\n\ntail" || !errors.Is(e, failure) || r.calls.Load() != 2 {
		t.Fatalf("replay=%q %v, calls=%d", all, e, r.calls.Load())
	}
}

func TestChatUsageRawVsPaddedWire(t *testing.T) {
	var out bytes.Buffer
	result, e := Run(context.Background(), io.NopCloser(strings.NewReader(rawContent+rawUsage+rawStop+done+done)), &out, Options{Route: RouteAutoClaw, Coalesce: MaxCoalesce, RequestBytes: 704})
	if e != nil {
		t.Fatal(e)
	}
	if result.UsageSource != "reported" || result.RawUsage["prompt_tokens"] != float64(100) || result.RawUsage["cached_tokens"] != float64(13) || result.RawUsage["reasoning_tokens"] != float64(2) {
		t.Fatalf("raw usage: %+v", result)
	}
	if result.WireUsage["prompt_tokens"] != float64(2100) || result.WireUsage["completion_tokens"] != float64(8) || result.WireUsage["total_tokens"] != float64(2108) {
		t.Fatalf("wire usage: %+v", result.WireUsage)
	}
	if strings.Count(out.String(), done) != 1 {
		t.Fatalf("unexpected close: %s", out.String())
	}
	out.Reset()
	result, e = Run(context.Background(), io.NopCloser(strings.NewReader(rawContent+rawStop+rawUsage+done)), &out, Options{Route: RouteAutoClaw, RequestUTF16Units: 704})
	if e != nil || result.UsageSource != "reported" || result.RawUsage["prompt_tokens"] != float64(100) || result.WireUsage["prompt_tokens"] != float64(2176) || result.WireUsage["estimated"] != true {
		t.Fatalf("late reported replaces raw estimate only: %+v (%v)", result, e)
	}
}

func TestChatSentinelDoesNotHideLateUsageOrRepeat(t *testing.T) {
	var out bytes.Buffer
	stats, err := Run(context.Background(), io.NopCloser(strings.NewReader(rawContent+rawStop+done+rawUsage+done)), &out, Options{Route: RouteAutoClaw, Coalesce: MaxCoalesce})
	if err != nil || stats.Truncated || stats.UsageSource != "reported" || stats.RawUsage["completion_tokens"] != float64(8) || strings.Count(out.String(), done) != 1 || !strings.Contains(out.String(), done+rawUsage) {
		t.Fatalf("post-sentinel usage/dedup: %+v %v %q", stats, err, out.String())
	}
}

func TestChatTruncationAndTranslatedEOFAreDistinct(t *testing.T) {
	for _, tc := range []struct{ route, terminal, want string }{
		{RouteAutoClaw, "truncated", `"code":"bad_gateway"`},
		{RouteResponses, "eof", "event: response.completed"},
	} {
		var out bytes.Buffer
		stats, e := Run(context.Background(), io.NopCloser(strings.NewReader(rawContent)), &out, Options{Route: tc.route})
		if e != nil || stats.Terminal != tc.terminal || !stats.Truncated || !strings.Contains(out.String(), tc.want) || strings.Count(out.String(), done) != 1 {
			t.Fatalf("%s: %+v %v %q", tc.route, stats, e, out.String())
		}
	}
}

type receivedOutput struct{ fragments chan string }

func (r receivedOutput) Write(p []byte) (int, error) { r.fragments <- string(p); return len(p), nil }

func receiveThrough(t *testing.T, fragments <-chan string, needle string) string {
	t.Helper()
	timer := time.NewTimer(time.Second)
	defer timer.Stop()
	var out strings.Builder
	for {
		select {
		case piece := <-fragments:
			out.WriteString(piece)
			if strings.Contains(out.String(), needle) {
				return out.String()
			}
		case <-timer.C:
			t.Fatalf("wait for %q: got %q", needle, out.String())
		}
	}
}

func TestHeadAndCompletionWatchdogWhileUpstreamReadIsPending(t *testing.T) {
	src, upstream := io.Pipe()
	defer upstream.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	out := receivedOutput{make(chan string, 32)}
	ended := make(chan error, 1)
	go func() {
		stats, e := run(ctx, src, out, Options{Route: RouteResponses, Coalesce: MaxCoalesce}, clocks{PeekWindow, 15 * time.Millisecond, 15 * time.Millisecond})
		if e == nil && stats.Terminal != "watchdog" {
			e = errors.New("did not close from watchdog")
		}
		ended <- e
	}()
	_, e := io.WriteString(upstream, `data: {"id":"chatcmpl-fixture","choices":[{"index":0,"delta":{"role":"assistant"}}]}`+"\n\n")
	if e != nil {
		t.Fatal(e)
	}
	if beforeContent := receiveThrough(t, out.fragments, "event: response.in_progress"); strings.Contains(beforeContent, "output_text") {
		t.Fatalf("unexpected content: %q", beforeContent)
	}
	_, e = io.WriteString(upstream, rawStop)
	if e != nil {
		t.Fatal(e)
	}
	finished := receiveThrough(t, out.fragments, done)
	if !strings.Contains(finished, "event: response.completed") {
		t.Fatalf("watchdog output: %q", finished)
	}
	if e = <-ended; e != nil {
		t.Fatal(e)
	}
}

func TestCoalescerFlushesBeforeIdleEOFAndCancels(t *testing.T) {
	src, upstream := io.Pipe()
	defer upstream.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	out := receivedOutput{make(chan string, 32)}
	ended := make(chan error, 1)
	go func() { _, e := Run(ctx, src, out, Options{Route: RouteAutoClaw, Coalesce: MaxCoalesce}); ended <- e }()
	if _, e := io.WriteString(upstream, rawContent); e != nil {
		t.Fatal(e)
	}
	receiveThrough(t, out.fragments, "🌍")
	if _, e := io.WriteString(upstream, strings.Replace(rawContent, "hé 🌍", "idle marker", 1)); e != nil {
		t.Fatal(e)
	}
	receiveThrough(t, out.fragments, "idle marker") // not forced by EOF, terminal, or cap
	cancel()
	select {
	case e := <-ended:
		if !errors.Is(e, context.Canceled) {
			t.Fatal(e)
		}
	case <-time.After(time.Second):
		t.Fatal("cancellation waited for upstream")
	}
}

func TestRaceParallelReplayBudgetReleased(t *testing.T) {
	var wg sync.WaitGroup
	for i := 0; i < 64; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < 4; j++ {
				var out bytes.Buffer
				_, e := Run(context.Background(), io.NopCloser(strings.NewReader(rawContent+rawStop+rawUsage+done)), &out, Options{Route: RouteResponses, Coalesce: MaxCoalesce})
				if e != nil || strings.Count(out.String(), done) != 1 {
					t.Errorf("close: %v %q", e, out.String())
				}
			}
		}()
	}
	wg.Wait()
	if n := retainedBytes.Load(); n != 0 {
		t.Fatalf("retained byte leases: %d", n)
	}
}
