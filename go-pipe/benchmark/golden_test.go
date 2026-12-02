package pipe

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

type goldenFile struct {
	File   string `json:"file"`
	SHA256 string `json:"sha256"`
	Bytes  int    `json:"bytes"`
}

type goldenFixture struct {
	ID          string            `json:"id"`
	Route       string            `json:"route"`
	Tools       []string          `json:"customToolNames"`
	Aliases     map[string]string `json:"toolNameMap"`
	LiftAliases bool              `json:"liftReasoningAliases"`
	Request     goldenFile        `json:"request"`
	Upstream    goldenFile        `json:"upstream"`
	Chunks      goldenFile        `json:"chunks"`
}

type goldenCase struct {
	CaseID   string         `json:"caseId"`
	Status   int            `json:"status"`
	Wire     goldenFile     `json:"wire"`
	RawUsage map[string]any `json:"rawUsage"`
}

type goldenFrame struct {
	Event string
	Data  any
}

func goldenRead(t *testing.T, root, name string) []byte {
	t.Helper()
	if name == "" || name == "." || name == ".." || filepath.Base(name) != name || filepath.IsAbs(name) {
		t.Fatalf("invalid golden filename %q", name)
	}
	buf, err := os.ReadFile(filepath.Join(root, name))
	if err != nil {
		t.Fatal(err)
	}
	return buf
}

func goldenHashed(t *testing.T, root string, desc goldenFile) []byte {
	t.Helper()
	b := goldenRead(t, root, desc.File)
	sum := sha256.Sum256(b)
	if len(b) != desc.Bytes || !strings.EqualFold(hex.EncodeToString(sum[:]), desc.SHA256) {
		t.Fatalf("fixture digest/length mismatch: %q", desc.File)
	}
	return b
}

func goldenJSON(t *testing.T, b []byte, out any) {
	t.Helper()
	if e := json.Unmarshal(b, out); e != nil {
		t.Fatal(e)
	}
}

// Compare event and JSON semantics, not map key order or inter-event padding.
// Ignore transport comments, but preserve event count, order, and sentinel.
func semanticFrames(t *testing.T, b []byte) []goldenFrame {
	t.Helper()
	var result []goldenFrame
	scan := bufio.NewScanner(bytes.NewReader(b))
	scan.Buffer(make([]byte, 4096), maxLine+1024)
	event := ""
	for scan.Scan() {
		line := strings.TrimSpace(scan.Text())
		if strings.HasPrefix(line, "event:") {
			event = strings.TrimSpace(line[6:])
			continue
		}
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		data := strings.TrimSpace(line[5:])
		var value any
		if data == "[DONE]" {
			value = data
		} else {
			goldenJSON(t, []byte(data), &value)
		}
		result = append(result, goldenFrame{event, value})
		event = ""
	}
	if e := scan.Err(); e != nil {
		t.Fatal(e)
	}
	return result
}

// Opt-in: this test is not an oracle generator. It requires an explicitly
// supplied, pre-captured set tied to fixtures by SHA-256. The operator verifies
// the Node capture source and GĐ0a prerequisites before providing paths.
func TestCapturedNodeGoldenParity(t *testing.T) {
	fixtures, goldens := os.Getenv("PIPE_FIXTURES_DIR"), os.Getenv("PIPE_GOLDENS_DIR")
	if fixtures == "" && goldens == "" {
		t.Skip("set PIPE_FIXTURES_DIR and PIPE_GOLDENS_DIR for approved Node golden parity")
	}
	if fixtures == "" || goldens == "" {
		t.Fatal("both fixture and golden directories are required")
	}
	var manifest struct {
		SchemaVersion int             `json:"schemaVersion"`
		Cases         []goldenFixture `json:"cases"`
	}
	var capture struct {
		SchemaVersion int          `json:"schemaVersion"`
		FixtureSHA    string       `json:"fixtureManifestSha256"`
		Clock         int64        `json:"captureClockMs"`
		Cases         []goldenCase `json:"cases"`
	}
	mf := goldenRead(t, fixtures, "manifest.json")
	goldenJSON(t, mf, &manifest)
	goldenJSON(t, goldenRead(t, goldens, "goldens.json"), &capture)
	sum := sha256.Sum256(mf)
	if manifest.SchemaVersion != 1 || capture.SchemaVersion != 1 || !strings.EqualFold(hex.EncodeToString(sum[:]), capture.FixtureSHA) || capture.Clock <= 0 || len(manifest.Cases) == 0 || len(capture.Cases) != len(manifest.Cases) {
		t.Fatal("golden capture does not match replay set")
	}
	byID := map[string]goldenFixture{}
	for _, f := range manifest.Cases {
		if f.ID == "" || byID[f.ID].ID != "" {
			t.Fatalf("duplicate or missing fixture id %q", f.ID)
		}
		byID[f.ID] = f
	}
	for _, g := range capture.Cases {
		fixture, ok := byID[g.CaseID]
		if !ok {
			t.Fatalf("missing or duplicated fixture %q", g.CaseID)
		}
		delete(byID, g.CaseID)
		t.Run(g.CaseID, func(t *testing.T) {
			upstream := goldenHashed(t, fixtures, fixture.Upstream)
			request := goldenHashed(t, fixtures, fixture.Request)
			wantWire := goldenHashed(t, goldens, g.Wire)
			var compact bytes.Buffer
			if err := json.Compact(&compact, request); err != nil {
				t.Fatal(err)
			}
			var requestMeta struct {
				Tools []struct{ Type, Name string } `json:"tools"`
			}
			goldenJSON(t, request, &requestMeta)
			if len(fixture.Tools) == 0 {
				for _, tool := range requestMeta.Tools {
					if tool.Type == "custom" && tool.Name != "" {
						fixture.Tools = append(fixture.Tools, tool.Name)
					}
				}
			}
			chunkData := goldenHashed(t, fixtures, fixture.Chunks)
			var chunks []int
			goldenJSON(t, chunkData, &chunks)
			left := len(upstream)
			for _, n := range chunks {
				if n <= 0 || n > left {
					t.Fatal("invalid segmentation")
				}
				left -= n
			}
			if left != 0 {
				t.Fatal("incomplete segmentation")
			}
			for _, window := range []time.Duration{0, MaxCoalesce} {
				var output bytes.Buffer
				ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
				stats, err := Run(ctx, io.NopCloser(&fragmented{data: upstream, chunks: chunks}), &output, Options{Route: fixture.Route, RequestUTF16Units: utf16Length(compact.String()), ToolNames: fixture.Aliases, LiftAliases: fixture.LiftAliases, CustomTools: fixture.Tools, Created: time.UnixMilli(capture.Clock), Coalesce: window})
				cancel()
				if err != nil {
					t.Fatal(err)
				}
				if g.Status == 429 {
					var q struct {
						Error QueueRefusal `json:"error"`
					}
					goldenJSON(t, wantWire, &q)
					if stats.Queue == nil || output.Len() != 0 || stats.RawUsage != nil || stats.Queue.Status != 429 || stats.Queue.Code != q.Error.Code || stats.Queue.Type != q.Error.Type || stats.Queue.Message != q.Error.Message {
						t.Fatalf("refusal mismatch: %+v vs %+v", stats.Queue, q.Error)
					}
					continue
				}
				if g.Status != 200 || stats.Queue != nil {
					t.Fatalf("unexpected status: %d %+v", g.Status, stats.Queue)
				}
				got, want := semanticFrames(t, output.Bytes()), semanticFrames(t, wantWire)
				if len(got) != len(want) {
					t.Fatalf("frames got %d, want %d", len(got), len(want))
				}
				for i := range want {
					if !reflect.DeepEqual(got[i], want[i]) {
						t.Fatalf("frame %d mismatch (got %q, want %q); payload omitted", i, got[i].Event, want[i].Event)
					}
				}
				if !reflect.DeepEqual(stats.RawUsage, g.RawUsage) {
					t.Fatal("unbuffered usage mismatch")
				}
			}
		})
	}
}

type fragmented struct {
	data      []byte
	chunks    []int
	remaining int
}

func (r *fragmented) Read(b []byte) (int, error) {
	if len(r.data) == 0 {
		return 0, io.EOF
	}
	if r.remaining == 0 {
		r.remaining = r.chunks[0]
		r.chunks = r.chunks[1:]
	}
	n := copy(b, r.data[:r.remaining])
	r.data = r.data[n:]
	r.remaining -= n
	return n, nil
}
