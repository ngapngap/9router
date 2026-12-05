package usage_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
	"time"

	"nine-router/go-pipe/internal/ipcv1"
	"nine-router/go-pipe/internal/usage"
)

const (
	outboxFile = "go-usage-outbox.ndjson"
	usageURL   = "http://ipc/internal/usage"
	ipcToken   = "0123456789abcdef0123456789abcdef0123456789abcdef"
)

func usageRecord(id string, started time.Time) []byte {
	requestID, suffix, _ := strings.Cut(id, "/")
	attemptID, _, _ := strings.Cut(suffix, "/")
	return []byte(fmt.Sprintf(`{"v":1,"kind":"pipeUsage","eventId":%q,"requestId":%q,"attemptId":%q,"outcome":"completed","usageSource":"reported","committed":true,"truncated":false,"tokens":{"input":40,"output":20,"cachedInput":0,"cacheCreation":null,"reasoningOutput":null},"usageMeta":{"provider":"autoclaw","model":"example","connectionId":"c1","apiKeyId":null,"endpoint":"/v1/responses","startedAtMs":%d}}`+"\n", id, requestID, attemptID, started.UnixMilli()))
}

func makeUsage(t *testing.T, id string) ipcv1.PipeUsage {
	t.Helper()
	var event ipcv1.PipeUsage
	if err := json.Unmarshal(usageRecord(id, time.Now()), &event); err != nil {
		t.Fatal(err)
	}
	return event
}

func openOutbox(t *testing.T, dir string) *usage.Outbox {
	t.Helper()
	box, err := usage.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	return box
}

func appendUsage(t *testing.T, box *usage.Outbox, id string) {
	t.Helper()
	if err := box.Append(makeUsage(t, id)); err != nil {
		t.Fatal(err)
	}
}

func writeOutbox(t *testing.T, dir string, data []byte) string {
	t.Helper()
	path := filepath.Join(dir, outboxFile)
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	return path
}

func backlogIs(t *testing.T, box *usage.Outbox, want int) {
	t.Helper()
	stats := box.Stats()
	if stats.Backlog != want || (stats.Bytes > 0) != (want > 0) {
		t.Fatalf("stats = %+v; want backlog %d and matching byte occupancy", stats, want)
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) { return f(req) }

func peer(t *testing.T, handle func([]string) (*http.Response, error)) *http.Client {
	t.Helper()
	return &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
		if got := req.Method + " " + req.URL.String(); got != "POST "+usageURL {
			t.Fatalf("request = %q; want POST %s", got, usageURL)
		}
		if values := req.Header.Values("X-9R-IPC-Token"); len(values) != 1 || values[0] != ipcToken {
			t.Fatal("request did not contain exactly one expected IPC token")
		}
		if got := req.Header.Get("Content-Type"); got != "application/x-ndjson" {
			t.Fatalf("Content-Type = %q; want application/x-ndjson", got)
		}
		defer req.Body.Close()
		body, err := io.ReadAll(req.Body)
		if err != nil {
			t.Fatal(err)
		}
		var ids []string
		for _, line := range bytes.Split(bytes.TrimSuffix(body, []byte("\n")), []byte("\n")) {
			var event struct {
				Kind    string `json:"kind"`
				EventID string `json:"eventId"`
			}
			if err := json.Unmarshal(line, &event); err != nil {
				t.Fatalf("invalid request record %q: %v", line, err)
			}
			if event.Kind != "pipeUsage" || event.EventID == "" {
				t.Fatalf("unexpected usage record %q", line)
			}
			ids = append(ids, event.EventID)
		}
		if len(ids) > 64 {
			t.Fatalf("batch contains %d events; max 64", len(ids))
		}
		return handle(ids)
	})}
}

func reply(status int, body string) *http.Response {
	return &http.Response{
		StatusCode: status,
		Header:     http.Header{"Content-Type": []string{"application/x-ndjson"}},
		Body:       io.NopCloser(strings.NewReader(body)),
	}
}

func ack(ids ...string) string {
	var buf strings.Builder
	for _, id := range ids {
		fmt.Fprintf(&buf, `{"v":1,"kind":"usageAck","eventId":%q}`+"\n", id)
	}
	return buf.String()
}

func flush(t *testing.T, box *usage.Outbox, client *http.Client) error {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	return box.Flush(ctx, client, usageURL, ipcToken)
}

func idsAre(t *testing.T, got, want []string) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("event IDs = %v; want %v", got, want)
	}
}

func TestOutboxReplaysAfterLostOrInvalidAck(t *testing.T) {
	const a, b = "r1/a1/final", "r2/a2/final"
	want := []string{a, b}
	cases := []struct {
		name string
		send func() (*http.Response, error)
	}{
		{"lost response", func() (*http.Response, error) { return nil, io.ErrUnexpectedEOF }},
		{"missing ACK", func() (*http.Response, error) { return reply(200, ack(a)), nil }},
		{"duplicate ACK", func() (*http.Response, error) { return reply(200, ack(a, a)), nil }},
		{"unknown ACK", func() (*http.Response, error) { return reply(200, ack(a, "other")), nil }},
		{"extra ACK", func() (*http.Response, error) { return reply(200, ack(a, b, "other")), nil }},
		{"partial ACK", func() (*http.Response, error) { return reply(200, ack(a)+`{"v":1`), nil }},
		{"trailing malformed ACK", func() (*http.Response, error) { return reply(200, ack(a, b)+"{\n"), nil }},
		{"unavailable peer", func() (*http.Response, error) { return reply(503, ack(a, b)), nil }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			box := openOutbox(t, dir)
			appendUsage(t, box, a)
			appendUsage(t, box, b)
			before := box.Stats()
			calls := 0
			bad := peer(t, func(ids []string) (*http.Response, error) {
				calls++
				idsAre(t, ids, want)
				return tc.send()
			})
			if err := flush(t, box, bad); err == nil {
				t.Fatal("Flush succeeded without a valid complete ACK")
			}
			if calls != 1 {
				t.Fatalf("invalid ACK validation made %d requests; want 1", calls)
			}
			if got := box.Stats(); got.Backlog != 2 || got.Bytes != before.Bytes || got.Delivered != 0 {
				t.Fatalf("invalid ACK changed pending state: %+v (before %+v)", got, before)
			}

			box = openOutbox(t, dir)
			backlogIs(t, box, 2)
			good := peer(t, func(ids []string) (*http.Response, error) {
				idsAre(t, ids, want)
				// ACK comparison is set-based, not positional.
				return reply(200, ack(b, a)), nil
			})
			if err := flush(t, box, good); err != nil {
				t.Fatal(err)
			}
			if got := box.Stats().Delivered; got != 2 {
				t.Fatalf("delivered = %d; want 2", got)
			}
			backlogIs(t, box, 0)
			backlogIs(t, openOutbox(t, dir), 0)
		})
	}
}

func TestOutboxFlushBoundsBatchSize(t *testing.T) {
	dir := t.TempDir()
	box := openOutbox(t, dir)
	var want, got []string
	for i := range 65 {
		id := fmt.Sprintf("r%d/a1/final", i+1)
		want = append(want, id)
		appendUsage(t, box, id)
	}
	client := peer(t, func(ids []string) (*http.Response, error) {
		got = append(got, ids...)
		return reply(200, ack(ids...)), nil
	})
	for box.Stats().Backlog > 0 {
		before := box.Stats().Backlog
		if err := flush(t, box, client); err != nil {
			t.Fatal(err)
		}
		if box.Stats().Backlog >= before {
			t.Fatal("successful ACK made no progress")
		}
	}
	idsAre(t, got, want)
	backlogIs(t, openOutbox(t, dir), 0)
}

func TestOutboxRecoversPartialTail(t *testing.T) {
	const a, b = "r1/a1/final", "r2/a2/final"
	dir := t.TempDir()
	writeOutbox(t, dir, append(usageRecord(a, time.Now()), `{"v":1,"kind":"pipeUs`...))
	box := openOutbox(t, dir)
	backlogIs(t, box, 1)
	if got := box.Stats().Lost; got != 1 {
		t.Fatalf("lost = %d; want one lost partial record", got)
	}
	appendUsage(t, box, b)
	box = openOutbox(t, dir)
	backlogIs(t, box, 2)
	if got := box.Stats().Lost; got != 0 {
		t.Fatalf("lost after second open = %d; a repaired tail should not recur", got)
	}
	client := peer(t, func(ids []string) (*http.Response, error) {
		idsAre(t, ids, []string{a, b})
		return reply(200, ack(ids...)), nil
	})
	if err := flush(t, box, client); err != nil {
		t.Fatal(err)
	}
	backlogIs(t, box, 0)
}

func TestOutboxRejectsInvalidRecords(t *testing.T) {
	for _, tc := range []struct{ name, record string }{
		{"malformed complete JSON", "{\n"},
		{"uncommitted event", strings.Replace(string(usageRecord("r1/a1/final", time.Now())), `"committed":true`, `"committed":false`, 1)},
		{"unknown field", strings.Replace(string(usageRecord("r1/a1/final", time.Now())), `"v":1`, `"v":1,"prompt":"must not be persisted"`, 1)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			data := append(usageRecord("r2/a2/final", time.Now()), tc.record...)
			path := writeOutbox(t, dir, data)
			if _, err := usage.Open(dir); err == nil {
				t.Fatal("Open accepted invalid complete record")
			}
			got, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(got, data) {
				t.Fatal("Open changed the spool after failing validation")
			}
		})
	}
	t.Run("invalid append", func(t *testing.T) {
		dir := t.TempDir()
		box := openOutbox(t, dir)
		appendUsage(t, box, "r1/a1/final")
		before := box.Stats()
		bad := makeUsage(t, "r2/a2/final")
		bad.Committed = false
		if err := box.Append(bad); err == nil {
			t.Fatal("Append accepted an uncommitted usage event")
		}
		if got := box.Stats(); got.Backlog != before.Backlog || got.Bytes != before.Bytes {
			t.Fatalf("invalid Append changed pending state: %+v (before %+v)", got, before)
		}
		backlogIs(t, openOutbox(t, dir), 1)
	})
}

func TestOutboxDiscardsExpiredPersistedEvents(t *testing.T) {
	const fresh = "r2/a2/final"
	dir := t.TempDir()
	now := time.Now()
	data := append(usageRecord("r1/a1/final", now.Add(-8*24*time.Hour)), usageRecord(fresh, now)...)
	writeOutbox(t, dir, data)
	box := openOutbox(t, dir)
	backlogIs(t, box, 1)
	if got := box.Stats().Lost; got != 1 {
		t.Fatalf("lost = %d; want one expired event", got)
	}
	client := peer(t, func(ids []string) (*http.Response, error) {
		idsAre(t, ids, []string{fresh})
		return reply(200, ack(ids...)), nil
	})
	if err := flush(t, box, client); err != nil {
		t.Fatal(err)
	}
	backlogIs(t, openOutbox(t, dir), 0)
}

func TestOutboxAppendStorageFailure(t *testing.T) {
	const a, b = "r1/a1/final", "r2/a2/final"
	dir := t.TempDir()
	box := openOutbox(t, dir)
	appendUsage(t, box, a)
	before := box.Stats()
	path := filepath.Join(dir, outboxFile)
	saved := path + ".saved"
	// Inject a deterministic storage failure without filling the host disk.
	if err := os.Rename(path, saved); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(path, 0700); err != nil {
		t.Fatal(err)
	}
	if err := box.Append(makeUsage(t, b)); !errors.Is(err, usage.ErrStorage) {
		t.Fatalf("Append error = %v; want storage failure", err)
	}
	if got := box.Stats(); got.Backlog != before.Backlog || got.Bytes != before.Bytes ||
		got.Lost != before.Lost+1 || got.WriteFailures != before.WriteFailures+1 {
		t.Fatalf("storage failure stats = %+v (before %+v)", got, before)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(saved, path); err != nil {
		t.Fatal(err)
	}
	box = openOutbox(t, dir)
	backlogIs(t, box, 1)
	client := peer(t, func(ids []string) (*http.Response, error) {
		idsAre(t, ids, []string{a})
		return reply(200, ack(ids...)), nil
	})
	if err := flush(t, box, client); err != nil {
		t.Fatal(err)
	}
	backlogIs(t, openOutbox(t, dir), 0)
}

func TestOutboxRetainsAckedEventIfCompactionFails(t *testing.T) {
	const id = "r1/a1/final"
	dir := t.TempDir()
	box := openOutbox(t, dir)
	appendUsage(t, box, id)
	path := filepath.Join(dir, outboxFile)
	saved := path + ".saved"
	client := peer(t, func(ids []string) (*http.Response, error) {
		idsAre(t, ids, []string{id})
		if err := os.Rename(path, saved); err != nil {
			t.Fatal(err)
		}
		// A directory at the destination forces the atomic file rename to fail.
		if err := os.Mkdir(path, 0700); err != nil {
			t.Fatal(err)
		}
		return reply(200, ack(ids...)), nil
	})
	if err := flush(t, box, client); !errors.Is(err, usage.ErrStorage) {
		t.Fatalf("Flush error = %v; want storage failure", err)
	}
	backlogIs(t, box, 1)
	if got := box.Stats(); got.Delivered != 0 || got.Lost != 0 || got.WriteFailures != 1 {
		t.Fatalf("failed compaction changed delivery state: %+v", got)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(saved, path); err != nil {
		t.Fatal(err)
	}
	backlogIs(t, openOutbox(t, dir), 1)
}

func TestOutboxKeepsEventsAppendedDuringFlush(t *testing.T) {
	const a, b = "r1/a1/final", "r2/a2/final"
	dir := t.TempDir()
	box := openOutbox(t, dir)
	appendUsage(t, box, a)
	event := makeUsage(t, b)
	client := peer(t, func(ids []string) (*http.Response, error) {
		idsAre(t, ids, []string{a})
		// Exercise Append while the first request is in flight. If Flush
		// incorrectly holds the Append mutex, fail rather than deadlocking.
		result := make(chan error, 1)
		go func() { result <- box.Append(event) }()
		timer := time.NewTimer(3 * time.Second)
		defer timer.Stop()
		select {
		case err := <-result:
			if err != nil {
				return nil, err
			}
		case <-timer.C:
			t.Error("Append waited for the outstanding HTTP ACK")
			return nil, context.DeadlineExceeded
		}
		return reply(200, ack(ids...)), nil
	})
	if err := flush(t, box, client); err != nil {
		t.Fatal(err)
	}
	backlogIs(t, box, 1)
	box = openOutbox(t, dir)
	client = peer(t, func(ids []string) (*http.Response, error) {
		idsAre(t, ids, []string{b})
		return reply(200, ack(ids...)), nil
	})
	if err := flush(t, box, client); err != nil {
		t.Fatal(err)
	}
	backlogIs(t, openOutbox(t, dir), 0)
}

func TestOutboxPrivateRegularFile(t *testing.T) {
	if runtime.GOOS == "windows" || runtime.GOOS == "plan9" {
		t.Skip("requires POSIX-style file modes and symlinks")
	}
	t.Run("private on append and compaction", func(t *testing.T) {
		dir := t.TempDir()
		box := openOutbox(t, dir)
		appendUsage(t, box, "r1/a1/final")
		path := filepath.Join(dir, outboxFile)
		assertPrivate := func(allowAbsent bool) {
			t.Helper()
			info, err := os.Lstat(path)
			if allowAbsent && errors.Is(err, os.ErrNotExist) {
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if !info.Mode().IsRegular() || info.Mode().Perm() != 0600 {
				t.Fatalf("spool mode = %v; want regular file 0600", info.Mode())
			}
		}
		assertPrivate(false)
		client := peer(t, func(ids []string) (*http.Response, error) { return reply(200, ack(ids...)), nil })
		if err := flush(t, box, client); err != nil {
			t.Fatal(err)
		}
		assertPrivate(true)
	})
	t.Run("reject wider permissions", func(t *testing.T) {
		dir := t.TempDir()
		path := writeOutbox(t, dir, usageRecord("r1/a1/final", time.Now()))
		if err := os.Chmod(path, 0644); err != nil {
			t.Fatal(err)
		}
		if _, err := usage.Open(dir); err == nil {
			t.Fatal("Open accepted spool with mode 0644")
		}
	})
	t.Run("reject symlink to private regular file", func(t *testing.T) {
		dir := t.TempDir()
		target := writeOutbox(t, t.TempDir(), usageRecord("r1/a1/final", time.Now()))
		if err := os.Symlink(target, filepath.Join(dir, outboxFile)); err != nil {
			t.Fatal(err)
		}
		if _, err := usage.Open(dir); err == nil {
			t.Fatal("Open followed the spool symlink")
		}
	})
}
