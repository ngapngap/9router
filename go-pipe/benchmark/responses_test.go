package pipe

import (
	"errors"
	"reflect"
	"testing"
	"time"
)

// These event expectations come from the retained direct converter, independently
// of the outer SSE writer, usage accounting, and terminal watchdog.
type responsesCapture struct {
	names []string
	data  []map[string]any
}

func (c *responsesCapture) emit(name string, event any) error {
	c.names = append(c.names, name)
	c.data = append(c.data, event.(map[string]any))
	return nil
}

func (c *responsesCapture) chunks(t *testing.T, r *responses, raw ...string) {
	t.Helper()
	for _, s := range raw {
		if err := r.chunk([]byte(s), c.emit); err != nil {
			t.Fatal(err)
		}
	}
}

func (c *responsesCapture) finish(t *testing.T, r *responses) {
	t.Helper()
	if err := r.finish(c.emit); err != nil {
		t.Fatal(err)
	}
}

func (c *responsesCapture) expect(t *testing.T, names ...string) {
	t.Helper()
	if !reflect.DeepEqual(c.names, names) {
		t.Fatalf("events = %v; want %v", c.names, names)
	}
	for i, event := range c.data {
		if event["type"] != c.names[i] || event["sequence_number"] != i+1 {
			t.Fatalf("event %d type/sequence: %#v", i, event)
		}
	}
}

func (c *responsesCapture) dataFor(name string) []map[string]any {
	var found []map[string]any
	for i, event := range c.names {
		if event == name {
			found = append(found, c.data[i])
		}
	}
	return found
}

func (c *responsesCapture) completed(t *testing.T) map[string]any {
	t.Helper()
	found := c.dataFor("response.completed")
	if len(found) != 1 {
		t.Fatalf("got %d response.completed events; want exactly one", len(found))
	}
	return found[0]["response"].(map[string]any)
}

func TestResponsesReasoningTextAndLateUsage(t *testing.T) {
	at := time.Unix(1723456789, 123000000)
	r, c := newResponses(at, nil), &responsesCapture{}
	c.chunks(t, r,
		`{"id":"chatcmpl-1","choices":[{"index":0,"delta":{"reasoning_content":"a","reasoning":"not first"}}]}`,
		`{"choices":[{"index":0,"delta":{"reasoning":"b","tool_calls":[],"reasoning_details":["not second"]}}]}`,
		`{"choices":[{"index":0,"delta":{"reasoning_details":["c",{"text":"d"},{"content":"e"},null]}}]}`,
		`{"choices":[{"index":0,"delta":{"content":"<think>f"}}]}`,
		`{"choices":[{"index":1,"delta":{"content":"g</think>O"}},{"index":9,"delta":{"content":"ignored"}}]}`,
		`{"choices":[{"index":1,"delta":{"content":"K"}}]}`,
		`{"choices":[{"index":1,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":0,"completion_tokens":0}}`,
		`{"choices":[],"usage":{"prompt_tokens":7.2,"completion_tokens":2}}`,
	)
	if !r.pending || r.completed || r.wireUsage != nil {
		t.Fatalf("zero/invalid placeholder should leave completion pending: %#v", r)
	}
	c.chunks(t, r, `{"choices":[],"usage":{"input_tokens":7,"prompt_tokens":99,"completion_tokens":2,"total_tokens":444,"prompt_tokens_details":{"cached_tokens":0},"completion_tokens_details":{"reasoning_tokens":1}}}`)
	c.finish(t, r)
	c.finish(t, r)
	c.expect(t,
		"response.created", "response.in_progress", "response.output_item.added", "response.reasoning_summary_part.added",
		"response.reasoning_summary_text.delta", "response.reasoning_summary_text.delta", "response.reasoning_summary_text.delta",
		"response.reasoning_summary_text.delta", "response.reasoning_summary_text.delta",
		"response.reasoning_summary_text.done", "response.reasoning_summary_part.done", "response.output_item.done",
		"response.output_item.added", "response.content_part.added", "response.output_text.delta", "response.output_text.delta",
		"response.output_text.done", "response.content_part.done", "response.output_item.done", "response.completed",
	)
	created := c.data[0]["response"].(map[string]any)
	if !reflect.DeepEqual(created, map[string]any{"id": "resp_chatcmpl-1", "object": "response", "created_at": at.Unix(), "status": "in_progress", "background": false, "error": nil, "output": []any{}}) {
		t.Fatalf("response.created data: %#v", created)
	}
	done := c.dataFor("response.output_item.done")
	for i, want := range []map[string]any{
		{"id": "rs_resp_chatcmpl-1_0", "type": "reasoning", "summary": []any{map[string]any{"type": "summary_text", "text": "abcdefg"}}},
		{"id": "msg_resp_chatcmpl-1_1", "type": "message", "role": "assistant", "content": []any{map[string]any{"type": "output_text", "annotations": []any{}, "logprobs": []any{}, "text": "OK"}}},
	} {
		if !reflect.DeepEqual(done[i]["item"], want) {
			t.Fatalf("done item %d: got %#v, want %#v", i, done[i]["item"], want)
		}
	}
	completed := c.completed(t)
	if !reflect.DeepEqual(completed["output"], []any{done[0]["item"], done[1]["item"]}) {
		t.Fatalf("completed output should match done items: %#v", completed["output"])
	}
	usage := map[string]any{
		"input_tokens": float64(7), "output_tokens": float64(2), "total_tokens": float64(9),
		"input_tokens_details":  map[string]any{"cached_tokens": float64(0)},
		"output_tokens_details": map[string]any{"reasoning_tokens": float64(1)},
	}
	if !reflect.DeepEqual(completed["usage"], usage) || !reflect.DeepEqual(r.wireUsage, usage) {
		t.Fatalf("late usage: completed=%#v wire=%#v", completed["usage"], r.wireUsage)
	}
}

func TestResponsesSplitToolCallsAndSortedOutput(t *testing.T) {
	r, c := newResponses(time.Unix(42, 789000000), []string{"exec"}), &responsesCapture{}
	c.chunks(t, r, `{"choices":[{"delta":{"tool_calls":[{"index":3,"id":"shell","function":{"arguments":"{\"input\":\""}},{"index":1,"function":{"name":"weather","arguments":"{"}}]}}]}`)
	c.expect(t, "response.created", "response.in_progress")
	c.chunks(t, r,
		`{"choices":[{"delta":{"tool_calls":[{"index":3,"function":{"name":"exec","arguments":"echo hi\"}"}},{"index":1,"id":"call_weather","function":{"arguments":"\"city\":\"Paris\"}"}}]}}]}`,
		`{"choices":[{"delta":{"tool_calls":[{"index":2,"id":"raw","function":{"name":"exec","arguments":"echo raw"}}]}}]}`,
		`{"choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":2,"completion_tokens":0}}`,
	)
	c.finish(t, r)
	c.expect(t,
		"response.created", "response.in_progress", "response.output_item.added", "response.output_item.added", "response.function_call_arguments.delta", "response.output_item.added",
		"response.function_call_arguments.done", "response.output_item.done",
		"response.custom_tool_call_input.delta", "response.custom_tool_call_input.done", "response.output_item.done",
		"response.custom_tool_call_input.delta", "response.custom_tool_call_input.done", "response.output_item.done", "response.completed",
	)
	added := c.dataFor("response.output_item.added")
	if item := added[0]["item"]; !reflect.DeepEqual(item, map[string]any{"id": "ctc_shell", "call_id": "shell", "name": "exec", "type": "custom_tool_call", "input": ""}) {
		t.Fatalf("custom added item: %#v", item)
	}
	done := c.dataFor("response.output_item.done")
	for i, want := range []map[string]any{
		{"id": "fc_call_weather", "call_id": "call_weather", "name": "weather", "type": "function_call", "arguments": `{"city":"Paris"}`},
		{"id": "ctc_raw", "call_id": "raw", "name": "exec", "type": "custom_tool_call", "input": "echo raw"},
		{"id": "ctc_shell", "call_id": "shell", "name": "exec", "type": "custom_tool_call", "input": "echo hi"},
	} {
		if !reflect.DeepEqual(done[i]["item"], want) || done[i]["output_index"] != i+1 {
			t.Fatalf("tool %d done: %#v", i, done[i])
		}
	}
	completed := c.completed(t)
	if completed["id"] != "resp_42789" || !reflect.DeepEqual(completed["output"], []any{done[0]["item"], done[1]["item"], done[2]["item"]}) {
		t.Fatalf("completed: %#v", completed)
	}
}

func TestResponsesFlushWithoutUpstreamFinish(t *testing.T) {
	t.Run("text EOF", func(t *testing.T) {
		r, c := newResponses(time.Unix(1, 0), nil), &responsesCapture{}
		c.chunks(t, r, `{"choices":[{"delta":{"content":"early EOF"}}]}`)
		c.finish(t, r)
		c.expect(t, "response.created", "response.in_progress", "response.output_item.added", "response.content_part.added", "response.output_text.delta", "response.output_text.done", "response.content_part.done", "response.output_item.done", "response.completed")
		if _, ok := c.completed(t)["usage"]; ok {
			t.Fatal("made up usage on EOF")
		}
	})
	t.Run("empty EOF", func(t *testing.T) {
		r, c := newResponses(time.Unix(1, 0), nil), &responsesCapture{}
		c.finish(t, r)
		c.expect(t, "response.completed")
		if want := []any{}; !reflect.DeepEqual(c.completed(t)["output"], want) {
			t.Fatalf("empty output should be a JSON array: %#v", c.completed(t)["output"])
		}
	})
}

func TestResponsesDistinguishesDecodeAndEmitterErrors(t *testing.T) {
	r := newResponses(time.Unix(1, 0), nil)
	calls := 0
	want := errors.New("stop writer")
	emitter := func(string, any) error { calls++; return want }
	if err := r.chunk([]byte(`{"choices":`), emitter); err == nil || errors.Is(err, want) || calls != 0 {
		t.Fatalf("malformed JSON reached writer: calls=%d err=%v", calls, err)
	}
	if err := r.chunk([]byte(`{"choices":[{"delta":{"content":"out"}}]}`), emitter); !errors.Is(err, want) || calls != 1 {
		t.Fatalf("emitter error did not stop output: calls=%d err=%v", calls, err)
	}
}
