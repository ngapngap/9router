package edge

import (
	"bytes"
	"context"
	"errors"
	"io"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"nine-router/go-pipe/internal/ipcv1"
)

func streamTestSpec(translate bool) ipcv1.PipeSpec {
	s := ipcv1.PipeSpec{
		UpstreamFormat: "openai", ClientFormat: "openai", StreamMode: "passthrough",
		EstimatedInputTokens: 40,
		Timeouts:             ipcv1.Timeouts{FirstBodyChunkMS: 3000, StallMS: 3000},
		Normalization:        ipcv1.Normalization{UsageWireBufferTokens: 2000, EmitDoneSentinel: true},
		ResponsePolicy:       ipcv1.ResponsePolicy{BlockNonSseStatus200: true, AbortTerminalFormat: "chat_error", TruncationCheck: true},
		PeekPolicy:           ipcv1.PeekPolicy{Mode: "autoclaw_queue", MaxBytes: 16384, DeadlineMS: 1000},
		UsageMeta:            ipcv1.UsageMeta{Provider: "autoclaw", StartedAtMS: 1796200000000},
	}
	if translate {
		s.ClientFormat, s.StreamMode = "openai-responses", "translate"
		s.Normalization.UsageWireBufferTokens = 0
		s.ResponsePolicy.AbortTerminalFormat = "responses_error"
		s.ResponsePolicy.HeadHoldMS, s.ResponsePolicy.DeferredCompletionMS = 1000, 1000
	}
	return s
}

const streamText = "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"x🌎\",\"reasoning_content\":\"y\"}}]}\n\n"
const streamFinish = "data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n"
const streamSentinel = "data: [DONE]\n\n"

func TestDirectStreamQueueBeforeWrite(t *testing.T) {
	for _, translate := range []bool{false, true} {
		t.Run(streamTestSpec(translate).StreamMode, func(t *testing.T) {
			body := &countedStreamBody{Reader: strings.NewReader("event: zwork_queue\ndata: {\"status\":\"queueing\",\"subtitle\":\"do-not-forward\"}\n\n")}
			var sink bytes.Buffer
			stats, err := runStream(context.Background(), streamTestSpec(translate), body, &sink)
			if err != nil || stats.Queue == nil || stats.Queue.Code != 810003 || stats.Queue.Status != 429 || stats.Terminal != "queue" || stats.UsageSource != "missing" || sink.Len() != 0 || body.closes.Load() != 1 {
				t.Fatalf("queue was not gated: stats=%+v err=%v bytes=%d close=%d", stats, err, sink.Len(), body.closes.Load())
			}
			if strings.Contains(stats.Queue.Message, "do-not-forward") {
				t.Fatal("queue result contains raw subtitle")
			}
		})
	}
}

func TestDirectStreamUsageWireAndLateTrailer(t *testing.T) {
	const report = "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":40,\"completion_tokens\":20,\"prompt_tokens_details\":{\"cached_tokens\":3,\"cache_creation_tokens\":0},\"completion_tokens_details\":{\"reasoning_tokens\":2}}}\n\n"
	for _, translate := range []bool{false, true} {
		t.Run(streamTestSpec(translate).StreamMode, func(t *testing.T) {
			input := streamText + streamFinish + report + streamSentinel + streamSentinel
			var sink bytes.Buffer
			stats, err := runStream(context.Background(), streamTestSpec(translate), io.NopCloser(strings.NewReader(input)), &sink)
			if err != nil || stats.UsageSource != "reported" || stats.ContentUnits != 4 || !stats.UpstreamTerminal || stats.Truncated || stats.WireFailed || strings.Count(sink.String(), streamSentinel) != 1 {
				t.Fatalf("bad stream: %+v err=%v wire=%q", stats, err, sink.String())
			}
			f := stats.ReportedUsage
			wantStreamToken(t, f.Input, 40)
			wantStreamToken(t, f.Output, 20)
			wantStreamToken(t, f.CachedInput, 3)
			wantStreamToken(t, f.CacheCreation, 0)
			wantStreamToken(t, f.ReasoningOutput, 2)
			if stats.RawUsage["prompt_tokens"] != float64(40) {
				t.Fatalf("not raw usage: %#v", stats.RawUsage)
			}
			key, want := "prompt_tokens", float64(2040)
			if translate {
				key, want = "input_tokens", 40
				if !strings.Contains(sink.String(), "event: response.completed\n") {
					t.Fatal("no Responses terminal")
				}
			}
			if stats.WireUsage[key] != want {
				t.Fatalf("wrong wire usage: %#v", stats.WireUsage)
			}
		})
	}
}

func TestDirectStreamFirstBodyAndStall(t *testing.T) {
	t.Run("first body timeout follows peek timeout without writing", func(t *testing.T) {
		s := streamTestSpec(true)
		s.PeekPolicy.DeadlineMS, s.Timeouts.FirstBodyChunkMS = 5, 25
		r, w := io.Pipe()
		defer w.Close()
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		var sink bytes.Buffer
		stats, err := runStream(ctx, s, r, &sink)
		if !errors.Is(err, errFirstBodyTimeout) || !stats.Aborted || stats.WireFailed || sink.Len() != 0 {
			t.Fatalf("first read timeout: stats=%+v err=%v wire=%q", stats, err, sink.String())
		}
	})
	t.Run("stall after commit", func(t *testing.T) {
		s := streamTestSpec(false)
		s.Timeouts.StallMS = 40
		r, w := io.Pipe()
		defer w.Close()
		go func() { _, _ = io.WriteString(w, streamText) }()
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		var sink bytes.Buffer
		stats, err := runStream(ctx, s, r, &sink)
		if !errors.Is(err, errUpstreamStall) || !stats.Aborted || !stats.Truncated || !stats.WireFailed || stats.UpstreamTerminal || !strings.Contains(sink.String(), "gateway_timeout") || !strings.Contains(sink.String(), "stream stall timeout") {
			t.Fatalf("stall: stats=%+v err=%v wire=%q", stats, err, sink.String())
		}
		if stats.UsageSource != "estimated" || stats.RawUsage["prompt_tokens"] != float64(40) || stats.RawUsage["completion_tokens"] != float64(1) {
			t.Fatalf("estimate: %+v", stats)
		}
	})
}

func TestDirectStreamPreservesPendingPeekRead(t *testing.T) {
	s := streamTestSpec(true)
	s.PeekPolicy.DeadlineMS = 5
	r, w := io.Pipe()
	defer w.Close()
	go func() {
		time.Sleep(20 * time.Millisecond)
		_, _ = io.WriteString(w, streamText+streamFinish+streamSentinel)
		_ = w.Close()
	}()
	var sink bytes.Buffer
	stats, err := runStream(context.Background(), s, r, &sink)
	if err != nil || stats.UpstreamTerminal != true || strings.Count(sink.String(), `"delta":"x🌎"`) != 1 {
		t.Fatalf("pending input lost/duplicated: stats=%+v err=%v wire=%q", stats, err, sink.String())
	}
}

func TestDirectStreamProfilesFailClosed(t *testing.T) {
	for name, change := range map[string]func(*ipcv1.PipeSpec){
		"responses relay":    func(s *ipcv1.PipeSpec) { s.StreamMode = "responses_relay" },
		"wrong abort":        func(s *ipcv1.PipeSpec) { s.ResponsePolicy.AbortTerminalFormat = "responses_failed" },
		"no guard":           func(s *ipcv1.PipeSpec) { s.ResponsePolicy.BlockNonSseStatus200 = false },
		"bad peek":           func(s *ipcv1.PipeSpec) { s.PeekPolicy.MaxBytes++ },
		"unsupported naming": func(s *ipcv1.PipeSpec) { s.Normalization.ToolNameMap = map[string]string{"tool_alias": "tool"} },
	} {
		t.Run(name, func(t *testing.T) {
			s := streamTestSpec(true)
			change(&s)
			body := &countedStreamBody{Reader: strings.NewReader(streamText)}
			var sink bytes.Buffer
			_, err := runStream(context.Background(), s, body, &sink)
			if !errors.Is(err, errUnsupportedStreamProfile) || sink.Len() != 0 || body.closes.Load() != 1 || body.reads.Load() != 0 {
				t.Fatal("invalid profile did not fail before reading or writing")
			}
		})
	}
}

func wantStreamToken(t *testing.T, got *int64, want int64) {
	t.Helper()
	if got == nil || *got != want {
		t.Fatalf("expected token fact %d; got %v", want, got)
	}
}

type countedStreamBody struct {
	io.Reader
	reads, closes atomic.Int32
}

func (b *countedStreamBody) Read(p []byte) (int, error) {
	b.reads.Add(1)
	return b.Reader.Read(p)
}

func (b *countedStreamBody) Close() error {
	b.closes.Add(1)
	return nil
}
