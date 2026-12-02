package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	pipe "nine-router/go-pipe/benchmark"
)

const frame = "data: {\"id\":\"chatcmpl-local-replay\",\"object\":\"chat.completion.chunk\",\"created\":1796200000,\"model\":\"replay\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hello\"},\"finish_reason\":null}]}\n\n"
const finish = "data: {\"id\":\"chatcmpl-local-replay\",\"object\":\"chat.completion.chunk\",\"created\":1796200000,\"model\":\"replay\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n"
const usage = "data: {\"id\":\"chatcmpl-local-replay\",\"object\":\"chat.completion.chunk\",\"created\":1796200000,\"model\":\"replay\",\"choices\":[],\"usage\":{\"prompt_tokens\":20,\"completion_tokens\":3,\"total_tokens\":23}}\n\n"
const done = "data: [DONE]\n\n"

func TestRequestOptions(t *testing.T) {
	data := []byte(` { "text": "🙂", "tools": [ {"type":"function","name":"skip"}, {"type":"custom","name":"shell"}, {"type":"custom"} ] } `)
	compact := `{"text":"🙂","tools":[{"type":"function","name":"skip"},{"type":"custom","name":"shell"},{"type":"custom"}]}`
	var opts pipe.Options
	if err := requestOptions(data, &opts); err != nil {
		t.Fatal(err)
	}
	if opts.RequestBytes != len(data) || opts.RequestUTF16Units != len(compact)-2 || !reflect.DeepEqual(opts.CustomTools, []string{"shell"}) {
		t.Fatalf("unexpected request options: %+v", opts)
	}
	for _, invalid := range []string{"null", "[]", "{", `{"tools":false}`} {
		if err := requestOptions([]byte(invalid), &opts); err == nil {
			t.Errorf("unexpectedly accepted %s", invalid)
		}
	}
}

func TestCLIRefusesToTruncateFixture(t *testing.T) {
	for _, alias := range []bool{false, true} {
		t.Run(fmt.Sprint(alias), func(t *testing.T) {
			dir := t.TempDir()
			upstream := filepath.Join(dir, "up.sse")
			if err := os.WriteFile(upstream, []byte(frame), 0o600); err != nil {
				t.Fatal(err)
			}
			dest := upstream
			if alias {
				dest = filepath.Join(dir, "alias.sse")
				if err := os.Link(upstream, dest); err != nil {
					t.Skipf("hard links unavailable: %v", err)
				}
			}
			c, err := parseArgs([]string{"-route", "autoclaw-direct", "-input", upstream, "-output", dest}, io.Discard)
			if err != nil {
				t.Fatal(err)
			}
			if err := run(context.Background(), c, os.Stdout); err == nil {
				t.Fatal("accepted SSE destination alias")
			}
			got, err := os.ReadFile(upstream)
			if err != nil || string(got) != frame {
				t.Fatalf("SSE fixture changed: bytes=%d error=%v", len(got), err)
			}
		})
	}
}

func TestUDSMatchesPure(t *testing.T) {
	// More than one socket buffer; both directions must drain concurrently.
	data := strings.Repeat(frame, 3000) + finish + usage + done
	for _, route := range []string{pipe.RouteAutoClaw, pipe.RouteResponses} {
		for _, coalesce := range []time.Duration{0, 3 * time.Millisecond} {
			t.Run(route+"/"+coalesce.String(), func(t *testing.T) {
				ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
				defer cancel()
				opts := pipe.Options{Route: route, Coalesce: coalesce, Created: time.Unix(1796200000, 0)}
				var pure, uds bytes.Buffer
				want, err := replay(ctx, "pure", io.NopCloser(strings.NewReader(data)), &pure, opts)
				if err != nil {
					t.Fatal(err)
				}
				got, err := replay(ctx, "uds", io.NopCloser(strings.NewReader(data)), &uds, opts)
				if err != nil {
					t.Fatal(err)
				}
				if !bytes.Equal(uds.Bytes(), pure.Bytes()) || !reflect.DeepEqual(want, got) {
					t.Fatalf("replay differs: pure (%d bytes) %+v; uds (%d bytes) %+v", pure.Len(), want, uds.Len(), got)
				}
				if got.UsageSource != "reported" || got.Queue != nil || got.Truncated || !strings.HasSuffix(uds.String(), done) {
					t.Fatalf("expected reported usage and completed SSE, got %+v", got)
				}
			})
		}
	}
}

func TestUDSQueueRefusalStopsBeforeIngressEOF(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	src, sender := io.Pipe()
	defer sender.Close()
	go func() {
		// Do not close sender: only the queue refusal can stop this replay
		// before the context deadline. No SSE may be committed.
		_, _ = io.WriteString(sender, "event: zwork_queue\ndata: {\"status\":\"queueing\",\"subtitle\":\"busy\"}\n\n")
	}()
	var out bytes.Buffer
	got, err := runUDS(ctx, src, &out, pipe.Options{Route: "autoclaw-direct"})
	if err != nil || out.Len() != 0 || got.Queue == nil || got.Queue.Status != 429 || got.Queue.Code != 810003 {
		t.Fatalf("queue refusal was not separate from stream output: bytes=%d queue=%+v err=%v", out.Len(), got.Queue, err)
	}
}

var errTest = errors.New("test I/O failure")

type failingOutput struct{}

func (failingOutput) Write([]byte) (int, error) { return 0, errTest }

type failingInput struct{}

func (failingInput) Read([]byte) (int, error) { return 0, errTest }

func TestUDSInputFailure(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	var dst bytes.Buffer
	src := io.NopCloser(io.MultiReader(strings.NewReader(frame), failingInput{}))
	_, err := runUDS(ctx, src, &dst, pipe.Options{Route: "autoclaw-direct"})
	if !errors.Is(err, errTest) {
		t.Fatalf("wanted original ingress error, got %v", err)
	}
}

func TestUDSOutputFailure(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	src := io.NopCloser(strings.NewReader(strings.Repeat(frame, 3000) + finish + usage + done))
	_, err := runUDS(ctx, src, failingOutput{}, pipe.Options{Route: "autoclaw-direct"})
	if !errors.Is(err, errTest) {
		t.Fatalf("wanted original egress error, got %v", err)
	}
}

type blockingInput struct {
	*io.PipeReader
	started chan struct{}
}

func (s blockingInput) Read(p []byte) (int, error) {
	close(s.started) // The underlying pipe has no writer traffic.
	return s.PipeReader.Read(p)
}

func TestUDSCancelBlockedInput(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	r, w := io.Pipe()
	defer w.Close()
	started := make(chan struct{})
	result := make(chan error, 1)
	go func() {
		_, err := runUDS(ctx, blockingInput{r, started}, io.Discard, pipe.Options{Route: "autoclaw-direct"})
		result <- err
	}()
	select {
	case <-started:
	case err := <-result:
		t.Fatalf("replay stopped before ingress read: %v", err)
	case <-time.After(5 * time.Second):
		t.Fatal("ingress read never started")
	}
	cancel()
	select {
	case err := <-result:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("wanted cancellation, got %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("canceled UDS replay did not stop")
	}
}

// BenchmarkReplay is a synthetic response/transport diagnostic, not an E2E
// benchmark or a CPU/token measurement. Socket setup/cleanup are included.
func BenchmarkReplay(b *testing.B) {
	for _, route := range []string{"autoclaw-direct", "chat-responses"} {
		for _, frames := range []int{200, 3000} {
			data := strings.Repeat(frame, frames) + finish + usage + done
			for _, mode := range []string{"pure", "uds"} {
				for _, coalesce := range []time.Duration{0, 3 * time.Millisecond} {
					b.Run(fmt.Sprintf("%s/%d-frames/%s/%s", route, frames, mode, coalesce), func(b *testing.B) {
						b.SetBytes(int64(len(data)))
						b.ReportAllocs()
						opts := pipe.Options{Route: route, Coalesce: coalesce, RequestBytes: 250 * 1024}
						b.ResetTimer()
						for i := 0; i < b.N; i++ {
							_, err := replay(context.Background(), mode, io.NopCloser(strings.NewReader(data)), io.Discard, opts)
							if err != nil {
								b.Fatal(err)
							}
						}
					})
				}
			}
		}
	}
}
