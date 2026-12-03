package pipe

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"mime"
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
	ID             string            `json:"id"`
	Route          string            `json:"route"`
	ExpectedStatus int               `json:"expectedStatus"`
	Comparison     json.RawMessage   `json:"comparison"`
	Origin         string            `json:"origin"`
	Purpose        string            `json:"purpose"`
	Tools          []string          `json:"customToolNames"`
	Aliases        map[string]string `json:"toolNameMap"`
	LiftAliases    bool              `json:"liftReasoningAliases"`
	Request        goldenFile        `json:"request"`
	Upstream       goldenFile        `json:"upstream"`
	Chunks         goldenFile        `json:"chunks"`
}

type goldenCase struct {
	CaseID      string          `json:"caseId"`
	Status      int             `json:"status"`
	Wire        goldenFile      `json:"wire"`
	RawUsage    map[string]any  `json:"rawUsage"`
	Truncations []*bool         `json:"truncations"`
	ContentType string          `json:"contentType"`
	Comparison  json.RawMessage `json:"comparison"`
}

type goldenFrame struct {
	Event string
	Data  any
}

const duplicateDoneCaseID = "autoclaw-duplicate-done-edge"

func countGoldenDoneLines(data []byte) int {
	count := 0
	for _, line := range bytes.Split(data, []byte{'\n'}) {
		line = bytes.TrimSpace(line)
		if rest, ok := bytes.CutPrefix(line, []byte("data:")); ok && bytes.Equal(bytes.TrimSpace(rest), []byte("[DONE]")) {
			count++
		}
	}
	return count
}

func goldenRead(t *testing.T, root, name string) []byte {
	t.Helper()
	const maxArtifact = 16 << 20
	if !goldenArtifactPattern.MatchString(name) || filepath.Base(name) != name || !filepath.IsAbs(root) || strings.HasPrefix(root, `\\`) || strings.HasPrefix(root, `//`) {
		t.Fatal("parity inputs require absolute local directories and plain artifact filenames")
	}
	root, err := filepath.EvalSymlinks(root)
	if err != nil || strings.HasPrefix(root, `\\`) || strings.HasPrefix(root, `//`) {
		t.Fatal("cannot resolve local parity input directory")
	}
	file := filepath.Join(root, name)
	info, err := os.Lstat(file)
	if err != nil || !info.Mode().IsRegular() || info.Size() > maxArtifact {
		t.Fatalf("invalid local parity artifact %q", name)
	}
	f, err := os.Open(file)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	buf, err := io.ReadAll(io.LimitReader(f, maxArtifact+1))
	if err != nil || len(buf) > maxArtifact {
		t.Fatalf("could not read bounded parity artifact %q", name)
	}
	return buf
}

func goldenPinned(t *testing.T, root, name, pin string) []byte {
	t.Helper()
	b := goldenRead(t, root, name)
	sum := sha256.Sum256(b)
	if !isHexPin(pin, 32) || hex.EncodeToString(sum[:]) != pin {
		t.Fatalf("SHA-256 mismatch: %q", name)
	}
	return b
}

func goldenHashed(t *testing.T, root string, desc goldenFile) []byte {
	t.Helper()
	b := goldenPinned(t, root, desc.File, desc.SHA256)
	if len(b) != desc.Bytes || desc.Bytes <= 0 {
		t.Fatalf("byte length mismatch: %q", desc.File)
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
	p := parityEnvironment(t)
	fixtures, goldens := p.fixtures, p.goldens
	var manifest struct {
		SchemaVersion int             `json:"schemaVersion"`
		Cases         []goldenFixture `json:"cases"`
	}
	var capture struct {
		SchemaVersion int              `json:"schemaVersion"`
		FixtureSHA    string           `json:"fixtureManifestSha256"`
		Clock         int64            `json:"captureClockMs"`
		Cases         []goldenCase     `json:"cases"`
		SourceRef     string           `json:"sourceRef"`
		NodeVersion   string           `json:"nodeVersion"`
		Scope         string           `json:"scope"`
		Regressions   oracleRegression `json:"regressions"`
	}
	goldenJSON(t, goldenPinned(t, fixtures, "manifest.json", p.fixturesSHA), &manifest)
	goldenJSON(t, goldenPinned(t, goldens, "goldens.json", p.goldensSHA), &capture)
	if manifest.SchemaVersion != 1 || capture.SchemaVersion != 1 || capture.FixtureSHA != p.fixturesSHA || capture.Clock != 1_796_200_000_000 || capture.SourceRef != p.oracle || capture.Scope != oracleScope || !strings.HasPrefix(capture.NodeVersion, "v") || len(manifest.Cases) == 0 || len(capture.Cases) != len(manifest.Cases) {
		t.Fatal("golden capture does not match the pinned Node replay set")
	}
	verifyOracleRegressions(t, p, capture.Regressions)
	t.Logf("PIPE_GOLDEN_BIND oracleRef=%s fixturesSha256=%s goldensSha256=%s regressionReceiptSha256=%s integrationRef=%s", p.oracle, p.fixturesSHA, p.goldensSHA, p.receiptSHA, p.integration)
	byID := map[string]goldenFixture{}
	for _, f := range manifest.Cases {
		if !goldenCasePattern.MatchString(f.ID) || byID[f.ID].ID != "" {
			t.Fatal("duplicate or malformed fixture ID")
		}
		if f.Route != RouteAutoClaw && f.Route != RouteResponses || f.ExpectedStatus != 200 && f.ExpectedStatus != 429 {
			t.Fatalf("invalid fixture route/status: %s", f.ID)
		}
		if f.Comparison != nil {
			t.Fatal("historical comparison metadata is not accepted; regenerate reviewed oracle inputs")
		}
		if f.ID == duplicateDoneCaseID && (f.Purpose != "edge" || f.Origin != "synthetic" || f.Route != RouteAutoClaw || f.ExpectedStatus != 200) {
			t.Fatal("invalid duplicate-DONE parity fixture profile")
		}
		byID[f.ID] = f
	}
	if byID[duplicateDoneCaseID].ID == "" {
		t.Fatal("required duplicate-DONE parity fixture is missing")
	}
	for _, g := range capture.Cases {
		fixture, ok := byID[g.CaseID]
		if !ok {
			t.Fatalf("missing or duplicated fixture %q", g.CaseID)
		}
		delete(byID, g.CaseID)
		if g.Status != fixture.ExpectedStatus || g.Comparison != nil {
			t.Fatalf("oracle record does not match fixture contract: %s", g.CaseID)
		}
		media, _, err := mime.ParseMediaType(g.ContentType)
		if err != nil {
			t.Fatalf("invalid oracle content type: %s", g.CaseID)
		}
		if g.Status == 429 {
			if media != "application/json" || g.Truncations == nil || len(g.Truncations) != 0 || g.RawUsage != nil {
				t.Fatalf("invalid queue oracle record: %s", g.CaseID)
			}
		} else if media != "text/event-stream" || len(g.Truncations) != 1 || g.Truncations[0] == nil {
			t.Fatalf("missing streaming oracle metadata: %s", g.CaseID)
		}
		t.Run(g.CaseID, func(t *testing.T) {
			upstream := goldenHashed(t, fixtures, fixture.Upstream)
			request := goldenHashed(t, fixtures, fixture.Request)
			wantWire := goldenHashed(t, goldens, g.Wire)
			if g.CaseID == duplicateDoneCaseID {
				if countGoldenDoneLines(upstream) != 2 || !bytes.HasSuffix(upstream, []byte(done+done)) || countGoldenDoneLines(wantWire) != 1 || !bytes.HasSuffix(wantWire, []byte(done)) {
					t.Fatal("required duplicate-DONE parity fixture must retain exactly one verbatim upstream sentinel")
				}
			}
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
				if stats.Truncated != *g.Truncations[0] {
					t.Fatal("truncation callback mismatch")
				}
				if g.CaseID == duplicateDoneCaseID && (countGoldenDoneLines(output.Bytes()) != 1 || !bytes.HasSuffix(output.Bytes(), []byte(done))) {
					t.Fatal("Go did not retain exactly one original sentinel")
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
