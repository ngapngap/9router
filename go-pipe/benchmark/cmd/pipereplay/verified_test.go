package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	pipe "nine-router/go-pipe/benchmark"
)

func stageReplay(t *testing.T, route string, upstream []byte, sizes []int, raw map[string]any, wire []byte) config {
	t.Helper()
	root := t.TempDir()
	store := func(name string, data []byte) descriptor {
		t.Helper()
		if err := os.WriteFile(filepath.Join(root, name), data, 0o600); err != nil {
			t.Fatal(err)
		}
		return descriptor{File: name, SHA: shaHex(data), Bytes: len(data)}
	}
	marshal := func(v any) []byte {
		t.Helper()
		data, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		return data
	}
	id := "replay-test"
	status, usageSource := 200, "reported"
	tokens := any(3)
	ctype := "text/event-stream; charset=utf-8"
	truncations := []bool{false}
	if raw == nil {
		status, usageSource, tokens, ctype, truncations = 429, "none", nil, "application/json", []bool{}
	}
	m := store("manifest.json", marshal(map[string]any{"schemaVersion": 1, "cases": []any{map[string]any{
		"id": id, "origin": "synthetic", "route": route, "expectedStatus": status, "usageSource": usageSource, "outputTokens": tokens, "upstreamChunks": len(sizes),
		"request": store("request.json", []byte(`{"model":"replay"}`)), "upstream": store("upstream.sse", upstream), "chunks": store("chunks.json", marshal(sizes)),
	}}}))
	g := store("goldens.json", marshal(map[string]any{"schemaVersion": 1, "sourceRef": oracleRef, "scope": oracleScope, "captureClockMs": oracleClock, "fixtureManifestSha256": m.SHA,
		"cases": []any{map[string]any{"caseId": id, "status": status, "rawUsage": raw, "contentType": ctype, "truncations": truncations, "wire": store("wire.data", wire)}},
	}))
	return config{mode: "pure", verified: verifiedConfig{
		manifest: filepath.Join(root, m.File), manifestSHA: m.SHA, golden: filepath.Join(root, g.File), goldenSHA: g.SHA, caseID: id, evidence: filepath.Join(root, "replay.json"),
	}}
}

func localGolden(t *testing.T, route string, upstream []byte, sizes []int) (pipe.Stats, []byte) {
	t.Helper()
	var wire bytes.Buffer
	stats, err := pipe.Run(context.Background(), &segmentReader{data: upstream, segments: sizes}, &wire,
		pipe.Options{Route: route, Created: time.UnixMilli(oracleClock), RequestUTF16Units: len(`{"model":"replay"}`)})
	if err != nil {
		t.Fatal(err)
	}
	return stats, wire.Bytes()
}

func TestVerifiedReplayObservedSegmentation(t *testing.T) {
	for _, route := range []string{pipe.RouteAutoClaw, pipe.RouteResponses} {
		t.Run(route, func(t *testing.T) {
			unicodeFrame := strings.Replace(frame, "hello", "🙂", 1)
			data := []byte(unicodeFrame + finish + usage + done)
			i := bytes.Index(data, []byte("🙂")) + 1
			sizes := []int{i, len(unicodeFrame) - i, len(finish), len(usage), len(done)}
			stats, wire := localGolden(t, route, data, sizes)
			if stats.UsageSource != "reported" || stats.Truncated {
				t.Fatalf("unexpected synthetic stats: %+v", stats)
			}
			for _, mode := range []string{"pure", "uds"} {
				t.Run(mode, func(t *testing.T) {
					c := stageReplay(t, route, data, sizes, stats.RawUsage, wire)
					c.mode = mode
					ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
					defer cancel()
					if err := runVerified(ctx, c); err != nil {
						t.Fatal(err)
					}
					b, err := os.ReadFile(c.verified.evidence)
					if err != nil {
						t.Fatal(err)
					}
					var got replayReport
					if err := json.Unmarshal(b, &got); err != nil {
						t.Fatal(err)
					}
					if !got.Sample.Success || !got.Sample.SemanticMatch || got.Sample.OutputTokens == nil || *got.Sample.OutputTokens != 3 || got.Sample.TTFTUs == nil || *got.Sample.TTFTUs > got.Sample.E2EUs || got.Sample.UpstreamChunks != len(sizes) || got.PipelineReads.Bytes != len(data) || got.PipelineReads.SHA != shaHex(data) || !reflect.DeepEqual(got.PipelineReads.Sizes, sizes) {
						t.Fatalf("sample/ingress: %+v", got)
					}
					if (mode == "uds") != (got.SocketIngressWrites != nil) {
						t.Fatal("wrong IPC evidence applicability")
					}
					if got.SocketIngressWrites != nil {
						if got.SocketIngressWrites.SHA != got.PipelineReads.SHA || !reflect.DeepEqual(got.SocketIngressWrites.Sizes, sizes) || len(got.SocketClientReads) == 0 {
							t.Fatalf("IPC transfers: %+v", got)
						}
					}
					if err := runVerified(ctx, c); err == nil {
						t.Fatal("overwrote evidence")
					}
				})
			}
		})
	}
}

func TestVerifiedOversizeSegmentAndQueueObservations(t *testing.T) {
	large := []byte(": " + strings.Repeat("x", 96<<10) + "\n\n" + frame + finish + usage + done)
	stats, wire := localGolden(t, pipe.RouteAutoClaw, large, []int{len(large)})
	c := stageReplay(t, pipe.RouteAutoClaw, large, []int{len(large)}, stats.RawUsage, wire)
	c.mode = "uds"
	f, err := loadVerified(c)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	r, err := executeVerified(ctx, c, f)
	if err != nil {
		t.Fatal(err)
	}
	if r.PipelineReads.Segments != 1 || len(r.PipelineReads.Sizes) <= 1 || r.SocketIngressWrites.Segments != 1 || len(r.SocketIngressWrites.Sizes) <= 1 {
		t.Fatalf("actual partial calls not distinguished from segments: %+v", r)
	}

	queue := "event: zwork_queue\ndata: {\"status\":\"queueing\"}\n\n"
	upstream := []byte(queue + frame)
	lengths := []int{len(queue), len(frame)}
	stats, _ = localGolden(t, pipe.RouteAutoClaw, upstream, lengths)
	if stats.Queue == nil {
		t.Fatal("fixture did not produce a queue")
	}
	wire, err = json.Marshal(map[string]any{"error": stats.Queue})
	if err != nil {
		t.Fatal(err)
	}
	for _, mode := range []string{"pure", "uds"} {
		upstream := []byte(queue + frame)
		lengths := []int{len(queue), len(frame)}
		if mode == "uds" {
			// Windows may reset a socket with unread ingress on shutdown. Here
			// exercise the complete queue fixture; the pure case verifies the
			// early-close accounting without relying on socket reset behavior.
			upstream, lengths = []byte(queue), []int{len(queue)}
		}
		c = stageReplay(t, pipe.RouteAutoClaw, upstream, lengths, nil, wire)
		c.mode = mode
		f, err := loadVerified(c)
		if err != nil {
			t.Fatal(err)
		}
		r, err := executeVerified(ctx, c, f)
		if err != nil {
			t.Fatal(err)
		}
		if r.Sample.Status != 429 || r.Sample.TTFTUs != nil || r.Sample.OutputTokens != nil || r.Sample.UpstreamChunks != 1 || r.PipelineReads.Bytes != len(queue) || r.ActualWireSHA != shaHex(nil) {
			t.Fatalf("queue replay invented observations: %+v", r)
		}
	}
}

func TestVerifiedReplayJobBinding(t *testing.T) {
	data := []byte(frame + finish + usage + done)
	sizes := []int{len(data)}
	stats, wire := localGolden(t, pipe.RouteAutoClaw, data, sizes)
	c := stageReplay(t, pipe.RouteAutoClaw, data, sizes, stats.RawUsage, wire)
	c.verified.jobSHA, c.verified.requestID = strings.Repeat("a", 64), "request-1"
	if err := runVerified(context.Background(), c); err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(c.verified.evidence)
	if err != nil {
		t.Fatal(err)
	}
	var got replayReport
	if err := json.Unmarshal(b, &got); err != nil {
		t.Fatal(err)
	}
	if got.JobSHA != c.verified.jobSHA || got.Sample.ID != c.verified.requestID || !hexPin.MatchString(got.WorkerSHA) {
		t.Fatal("worker did not bind request, job and executable")
	}
}

func TestVerifiedReplayFailsClosed(t *testing.T) {
	data := []byte(frame + finish + usage + done)
	sizes := []int{len(data)}
	stats, wire := localGolden(t, pipe.RouteAutoClaw, data, sizes)
	for label, change := range map[string]func(*config, *verifiedFixture){
		"manifest hash":      func(c *config, _ *verifiedFixture) { c.verified.manifestSHA = strings.Repeat("0", 64) },
		"oracle hash":        func(c *config, _ *verifiedFixture) { c.verified.goldenSHA = strings.Repeat("0", 64) },
		"wire mismatch":      func(_ *config, f *verifiedFixture) { f.wire = []byte(frame + done) },
		"raw usage mismatch": func(_ *config, f *verifiedFixture) { f.golden.RawUsage = nil },
		"wrong token count":  func(_ *config, f *verifiedFixture) { count := int64(4); f.OutputTokens = &count },
		"forbidden evidence name": func(c *config, _ *verifiedFixture) {
			c.verified.evidence = filepath.Join(filepath.Dir(c.verified.evidence), "observation.json")
		},
	} {
		t.Run(label, func(t *testing.T) {
			c := stageReplay(t, pipe.RouteAutoClaw, data, sizes, stats.RawUsage, wire)
			f, err := loadVerified(c)
			if err != nil {
				t.Fatal(err)
			}
			prev := c
			change(&c, &f)
			if c.verified != prev.verified {
				err = runVerified(context.Background(), c)
			} else {
				_, err = executeVerified(context.Background(), c, f)
			}
			if err == nil {
				t.Fatal("accepted negative case")
			}
			if _, err := os.Stat(c.verified.evidence); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("published false success: %v", err)
			}
		})
	}
	c := stageReplay(t, pipe.RouteAutoClaw, data, []int{len(data) + 1}, stats.RawUsage, wire)
	if _, err := loadVerified(c); err == nil {
		t.Fatal("accepted wrongly sized sidecar")
	}
	if _, err := parseArgs([]string{"-manifest", "one.json", "-input", "raw.sse"}, io.Discard); err == nil {
		t.Fatal("mixed raw and verified CLI")
	}
	for _, b := range []string{`{"bytes":1,"Bytes":2}`, `{"data":[1]} [1]`} {
		var dst any
		if err := decodeBoundedJSON([]byte(b), &dst); err == nil {
			t.Fatal("ambiguous JSON accepted")
		}
	}
}
