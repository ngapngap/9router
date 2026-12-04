package replayproto

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"hash"
	"io"
	"os"
	"sync"
	"time"

	pipe "nine-router/go-pipe/benchmark"
)

func ValidateSegments(sizes []int, total int) error {
	if len(sizes) == 0 || len(sizes) > MaxSegments || total < 1 || total > MaxArtifact {
		return errors.New("invalid segmentation bounds")
	}
	for _, size := range sizes {
		if size < 1 || size > total {
			return errors.New("invalid segment length")
		}
		total -= size
	}
	if total != 0 {
		return errors.New("incomplete segmentation")
	}
	return nil
}

type SegmentReader struct {
	mu                    sync.Mutex
	data                  []byte
	sizes                 []int
	index, offset, remain int
	closed                bool
}

func NewSegmentReader(data []byte, sizes []int) (*SegmentReader, error) {
	if err := ValidateSegments(sizes, len(data)); err != nil {
		return nil, err
	}
	return &SegmentReader{data: data, sizes: sizes}, nil
}
func (r *SegmentReader) Read(p []byte) (int, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return 0, os.ErrClosed
	}
	if len(p) == 0 {
		return 0, nil
	}
	if r.remain == 0 {
		if r.index == len(r.sizes) {
			return 0, io.EOF
		}
		r.remain = r.sizes[r.index]
		r.index++
	}
	n := copy(p, r.data[r.offset:r.offset+r.remain])
	r.offset += n
	r.remain -= n
	return n, nil
}
func (r *SegmentReader) Close() error { r.mu.Lock(); defer r.mu.Unlock(); r.closed = true; return nil }

type Transfer struct {
	Bytes    int    `json:"bytes"`
	SHA      string `json:"sha256"`
	Sizes    []int  `json:"callSizes"`
	Segments int    `json:"completeSegments"`
	EOF      bool   `json:"eof"`
}
type TransferLog struct {
	mu     sync.Mutex
	sizes  []int
	remain int
	h      hash.Hash
	data   Transfer
}

func NewTransfer(sizes []int) *TransferLog { return &TransferLog{sizes: sizes, h: sha256.New()} }
func (t *TransferLog) limit(n int) int {
	if t.data.Segments >= len(t.sizes) {
		return n
	}
	if t.remain == 0 {
		t.remain = t.sizes[t.data.Segments]
	}
	return min(n, t.remain)
}
func (t *TransferLog) Limit(n int) int { t.mu.Lock(); defer t.mu.Unlock(); return t.limit(n) }
func (t *TransferLog) record(p []byte, err error) error {
	if len(p) > 0 {
		if t.data.Segments >= len(t.sizes) || len(p) > t.limit(len(p)) || len(t.data.Sizes) >= MaxCalls || len(p) > MaxArtifact-t.data.Bytes {
			return errors.New("invalid observed segment transfer")
		}
		t.data.Sizes = append(t.data.Sizes, len(p))
		t.data.Bytes += len(p)
		_, _ = t.h.Write(p)
		t.remain -= len(p)
		if t.remain == 0 {
			t.data.Segments++
		}
	}
	if err == io.EOF {
		t.data.EOF = true
	}
	return err
}
func (t *TransferLog) Record(p []byte, err error) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.record(p, err)
}
func (t *TransferLog) Snapshot() Transfer {
	t.mu.Lock()
	defer t.mu.Unlock()
	out := t.data
	out.SHA = hex.EncodeToString(t.h.Sum(nil))
	out.Sizes = append([]int{}, out.Sizes...)
	return out
}

type ObservedReader struct {
	io.ReadCloser
	Log *TransferLog
}

func (r ObservedReader) Read(p []byte) (int, error) {
	r.Log.mu.Lock()
	defer r.Log.mu.Unlock()
	n, err := r.ReadCloser.Read(p[:r.Log.limit(len(p))])
	return n, r.Log.record(p[:n], err)
}

type ObservedWriter struct {
	io.Writer
	Log *TransferLog
}

func (w ObservedWriter) Write(p []byte) (int, error) {
	w.Log.mu.Lock()
	defer w.Log.mu.Unlock()
	if len(p) > w.Log.limit(len(p)) || w.Log.data.Segments >= len(w.Log.sizes) {
		return 0, errors.New("write crosses segment")
	}
	n, err := w.Writer.Write(p)
	return n, w.Log.record(p[:n], err)
}

func HasToken(route string, line []byte) bool {
	data, ok := bytes.CutPrefix(bytes.TrimSpace(line), []byte("data:"))
	if !ok {
		return false
	}
	return token(route, bytes.TrimSpace(data))
}
func token(route string, data []byte) bool {
	var m struct {
		Type    string
		Delta   string
		Choices []struct {
			Delta struct {
				Content   string
				Reasoning string `json:"reasoning_content"`
				Refusal   string
				Function  struct{ Arguments string }                      `json:"function_call"`
				Tools     []struct{ Function struct{ Arguments string } } `json:"tool_calls"`
			}
		}
	}
	if json.Unmarshal(data, &m) != nil {
		return false
	}
	if route == pipe.RouteResponses {
		switch m.Type {
		case "response.output_text.delta", "response.reasoning_text.delta", "response.reasoning_summary_text.delta", "response.function_call_arguments.delta", "response.custom_tool_call_input.delta", "response.refusal.delta":
			return m.Delta != ""
		}
		return false
	}
	if route != pipe.RouteAutoClaw {
		return false
	}
	for _, choice := range m.Choices {
		d := choice.Delta
		if d.Content != "" || d.Reasoning != "" || d.Refusal != "" || d.Function.Arguments != "" {
			return true
		}
		for _, tool := range d.Tools {
			if tool.Function.Arguments != "" {
				return true
			}
		}
	}
	return false
}

type ReplayOutput struct {
	Route           string
	Start           time.Time
	CaptureBytes    bool
	TTFTUs          *int64
	Bytes           int
	WriteSizes      []int
	Wire            []byte
	h               hash.Hash
	line, eventData []byte
}

func (o *ReplayOutput) SHA() string {
	if o.h == nil {
		return SHA256Hex(nil)
	}
	return hex.EncodeToString(o.h.Sum(nil))
}
func (o *ReplayOutput) Write(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	if len(p) > MaxArtifact-o.Bytes || len(o.WriteSizes) >= MaxCalls {
		return 0, errors.New("output exceeds replay bound")
	}
	if o.h == nil {
		o.h = sha256.New()
	}
	_, _ = o.h.Write(p)
	o.Bytes += len(p)
	o.WriteSizes = append(o.WriteSizes, len(p))
	if o.CaptureBytes {
		o.Wire = append(o.Wire, p...)
	}
	n := len(p)
	if o.TTFTUs != nil {
		return n, nil
	}
	observed := ElapsedUs(o.Start)
	for len(p) > 0 && o.TTFTUs == nil {
		line, rest, found := bytes.Cut(p, []byte{'\n'})
		o.line = append(o.line, line...)
		if !found {
			break
		}
		p = rest
		l := bytes.TrimSuffix(o.line, []byte{'\r'})
		if len(l) == 0 {
			if token(o.Route, o.eventData) {
				o.TTFTUs = &observed
			}
			o.eventData = o.eventData[:0]
		} else if data, ok := bytes.CutPrefix(l, []byte("data:")); ok {
			if len(o.eventData) > 0 {
				o.eventData = append(o.eventData, '\n')
			}
			data = bytes.TrimPrefix(data, []byte{' '})
			o.eventData = append(o.eventData, data...)
		}
		o.line = o.line[:0]
	}
	if o.TTFTUs != nil {
		o.line = nil
		o.eventData = nil
	}
	return n, nil
}
func ElapsedUs(start time.Time) int64 { return max(1, time.Since(start).Microseconds()) }

func RequestOptions(data []byte, opts *pipe.Options) error {
	var m *struct{ Tools []struct{ Type, Name string } }
	if err := DecodeStrictJSON(data, &m, MaxControlFrame); err != nil || m == nil {
		return errors.New("invalid request metadata")
	}
	var compact bytes.Buffer
	if err := json.Compact(&compact, data); err != nil {
		return errors.New("invalid request metadata")
	}
	opts.RequestBytes = len(data)
	opts.RequestUTF16Units = 0
	opts.CustomTools = nil
	for _, r := range compact.String() {
		opts.RequestUTF16Units++
		if r > 0xffff {
			opts.RequestUTF16Units++
		}
	}
	for _, t := range m.Tools {
		if t.Type == "custom" && t.Name != "" {
			opts.CustomTools = append(opts.CustomTools, t.Name)
		}
	}
	return nil
}
