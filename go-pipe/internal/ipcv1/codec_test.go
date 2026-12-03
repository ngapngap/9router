package ipcv1

import (
	"bytes"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"reflect"
	"strings"
	"testing"
)

type vectors struct {
	PipeSpec       PipeSpec
	ReplacementHex string
	AttemptErrors  []AttemptError
	Commit         Commit
	Usage          PipeUsage
	Ack            UsageAck
	Targets        []struct {
		Valid  bool
		Target ResolveTarget
	}
	FrameCases []struct {
		Name, BodyAction      string
		Body, Retained, Valid bool
	}
	InvalidAckLines        []string
	InvalidUpstreamHeaders []map[string]string
}

func fixture(t *testing.T) vectors {
	t.Helper()
	b, err := os.ReadFile("../../../contracts/fixtures/go-pipe-v1.json")
	if err != nil {
		t.Fatal(err)
	}
	var v vectors
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	return v
}

func rawFrame(meta, body []byte) []byte {
	frame := make([]byte, 4+len(meta)+len(body))
	binary.BigEndian.PutUint32(frame[:4], uint32(len(meta)))
	copy(frame[4:], meta)
	copy(frame[4+len(meta):], body)
	return frame
}

func TestSharedTargets(t *testing.T) {
	for _, c := range fixture(t).Targets {
		h := http.Header{}
		err := StampResolveHeaders(h, c.Target)
		if (err == nil) != c.Valid {
			t.Fatalf("target %q: %v", c.Target.Path, err)
		}
		if c.Valid {
			got, err := ParseResolveHeaders(h)
			if err != nil || got != c.Target {
				t.Fatalf("target %q round trip failed: %v", c.Target.Path, err)
			}
			h["x-9r-orig-query"] = []string{"duplicate"}
			if _, err = ParseResolveHeaders(h); err == nil {
				t.Fatal("accepted duplicate field")
			}
		}
	}
}

func TestSharedFrameCases(t *testing.T) {
	v := fixture(t)
	replacement, err := hex.DecodeString(v.ReplacementHex)
	if err != nil {
		t.Fatal(err)
	}
	for _, c := range v.FrameCases {
		t.Run(c.Name, func(t *testing.T) {
			spec := v.PipeSpec
			spec.BodyAction = c.BodyAction
			var body []byte
			if c.Body {
				body = replacement
			}
			meta, err := json.Marshal(spec)
			if err != nil {
				t.Fatal(err)
			}
			wire := rawFrame(meta, body)
			encoded, encErr := EncodePipeFrame(spec, body, c.Retained)
			got, gotBody, decErr := DecodePipeFrame(&oneByteReader{bytes.NewReader(wire)}, c.Retained)
			if (encErr == nil) != c.Valid || (decErr == nil) != c.Valid {
				t.Fatalf("invalid case acceptance: %v / %v", encErr, decErr)
			}
			if c.Valid && (!reflect.DeepEqual(got, spec) || !bytes.Equal(gotBody, body) || !bytes.Equal(encoded, wire)) {
				t.Fatal("frame mismatch")
			}
		})
	}
}

type oneByteReader struct{ io.Reader }

func (r *oneByteReader) Read(p []byte) (int, error) {
	if len(p) > 1 {
		p = p[:1]
	}
	return r.Reader.Read(p)
}

type cutBody struct{}

func (cutBody) Read([]byte) (int, error) { return 0, io.ErrUnexpectedEOF }

func TestBoundedFrameAndPartialHTTPBody(t *testing.T) {
	spec := fixture(t).PipeSpec
	wire, err := EncodePipeFrame(spec, []byte("raw"), false)
	if err != nil {
		t.Fatal(err)
	}
	oversizeLen := make([]byte, 4)
	binary.BigEndian.PutUint32(oversizeLen, MaxMetaBytes+1)
	meta, err := json.Marshal(spec)
	if err != nil {
		t.Fatal(err)
	}
	for _, bad := range [][]byte{wire[:3], wire[:5], make([]byte, 4), oversizeLen, rawFrame([]byte{0xff}, nil), rawFrame(meta, make([]byte, MaxFrameBodyBytes+1))} {
		if _, _, err := DecodePipeFrame(bytes.NewReader(bad), false); err == nil {
			t.Fatal("accepted invalid frame")
		}
	}
	r := io.MultiReader(bytes.NewReader(wire), cutBody{})
	if _, _, err := DecodePipeFrame(r, false); !errors.Is(err, ErrPartial) {
		t.Fatalf("accepted partial transport: %v", err)
	}
}

func TestSharedInvalidUpstreamHeaders(t *testing.T) {
	v := fixture(t)
	for i, headers := range v.InvalidUpstreamHeaders {
		spec := v.PipeSpec
		spec.Upstream.Headers = headers
		meta, err := json.Marshal(spec)
		if err != nil {
			t.Fatal(err)
		}
		if _, _, err := DecodePipeFrame(bytes.NewReader(rawFrame(meta, nil)), false); err == nil {
			t.Fatalf("accepted invalid upstream headers for vector %d", i)
		}
		if _, err := EncodePipeFrame(spec, nil, false); err == nil {
			t.Fatalf("encoded invalid upstream headers for vector %d", i)
		}
	}
}

func TestSharedControlsAndStrictNestedFields(t *testing.T) {
	v := fixture(t)
	for _, e := range v.AttemptErrors {
		raw, err := EncodeAttemptError(e)
		if err != nil {
			t.Fatal(err)
		}
		got, err := DecodeAttemptError(&oneByteReader{bytes.NewReader(raw)})
		if err != nil || !reflect.DeepEqual(e, got) {
			t.Fatalf("attempt error round trip: %v", err)
		}
	}
	raw, err := EncodeCommit(v.Commit)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := DecodeCommit(bytes.NewReader(raw)); err != nil || got != v.Commit {
		t.Fatalf("commit round trip: %v", err)
	}
	for _, pair := range [][2]string{
		{`"dialMs":10000`, `"DIALMS":10000`}, {`"headHoldMs":2500`, `"headHoldMs":2501`},
		{`"mode":"autoclaw_queue"`, `"mode":"codex_200"`}, {`"blockNonSseStatus200":true`, `"blockNonSseStatus200":null`},
		{`"headHoldMs":2500`, `"headHoldMs":2500,"\u0068eadHoldMs":0`},
		{`"content-type":"application/json"`, `"proxy-authorization":"secret"`},
		{`"content-type":"application/json"`, `"x-9r-forged":"value"`},
		{`"model":"example"`, `"model":"\ud800"`},
	} {
		meta, err := json.Marshal(v.PipeSpec)
		if err != nil {
			t.Fatal(err)
		}
		data := strings.Replace(string(meta), pair[0], pair[1], 1)
		if data == string(meta) {
			t.Fatal("broken test mutation")
		}
		if _, _, err := DecodePipeFrame(bytes.NewReader(rawFrame([]byte(data), nil)), false); err == nil {
			t.Fatalf("accepted %s", pair[1])
		}
	}
	snippet := strings.Repeat("😀", 64)
	e := v.AttemptErrors[0]
	e.MessageSnippet = &snippet
	if err := ValidateAttemptError(e); err != nil {
		t.Fatal(err)
	}
	snippet += "!"
	if err := ValidateAttemptError(e); err == nil {
		t.Fatal("accepted snippet over byte cap")
	}
}

func TestSharedUsageAndAcks(t *testing.T) {
	v := fixture(t)
	wire, err := EncodeUsageBatch([]PipeUsage{v.Usage})
	if err != nil {
		t.Fatal(err)
	}
	if got, err := DecodeUsageBatch(&oneByteReader{bytes.NewReader(wire)}); err != nil || !reflect.DeepEqual(got, []PipeUsage{v.Usage}) {
		t.Fatalf("usage round trip: %v", err)
	}
	if got, err := DecodeUsage(bytes.NewReader(bytes.TrimSuffix(wire, []byte{'\n'}))); err != nil || !reflect.DeepEqual(got, v.Usage) {
		t.Fatalf("single persisted record: %v", err)
	}
	bad := v.Usage
	bad.Committed = false
	if ValidateUsage(bad) == nil {
		t.Fatal("accepted uncommitted usage")
	}
	bad = v.Usage
	bad.UsageSource = "missing"
	if ValidateUsage(bad) == nil {
		t.Fatal("accepted missing usage with facts")
	}
	bad = v.Usage
	bad.UsageMeta.Endpoint += "?secret=1"
	if ValidateUsage(bad) == nil {
		t.Fatal("accepted sensitive raw query as usage endpoint")
	}
	ackWire, err := EncodeUsageAcks([]UsageAck{v.Ack})
	if err != nil {
		t.Fatal(err)
	}
	if got, err := DecodeUsageAcks(bytes.NewReader(ackWire)); err != nil || !reflect.DeepEqual(got, []UsageAck{v.Ack}) {
		t.Fatalf("ACK round trip: %v", err)
	}
	for _, line := range v.InvalidAckLines {
		if _, err := DecodeUsageAcks(strings.NewReader(line)); err == nil {
			t.Fatalf("accepted malformed ACK %q", line)
		}
	}
	if _, err := DecodeUsageAcks(bytes.NewReader(bytes.Repeat(ackWire, MaxUsageBatchEvents+1))); err == nil {
		t.Fatal("accepted excess records")
	}
}
