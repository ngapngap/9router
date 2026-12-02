package pipe

import (
	"encoding/json"
	"reflect"
	"testing"
	"time"
)

func normalizeTestJSON(t *testing.T, payload string) map[string]any {
	t.Helper()
	var object map[string]any
	if err := json.Unmarshal([]byte(payload), &object); err != nil {
		t.Fatal(err)
	}
	return object
}

func normalizeTestEqual(t *testing.T, got map[string]any, want string) {
	t.Helper()
	// Compare JSON values, allowing injected timestamps to use Go integers.
	encoded, err := json.Marshal(got)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(normalizeTestJSON(t, string(encoded)), normalizeTestJSON(t, want)) {
		t.Fatalf("normalized payload:\n got %s\nwant %s", encoded, want)
	}
}

func TestNormalizeChatFieldsAndAliases(t *testing.T) {
	n := newNormalizer(Options{LiftAliases: true}, time.UnixMilli(1234567))
	chunk := normalizeTestJSON(t, `{
		"id":"completion", "extend_fields":{"requestId":"req-7","traceId":"trace-0"},
		"object":"", "created":0, "prompt_filter_results":null,
		"choices":[
			{"content_filter_results":{},"delta":{"reasoning_details":["a",{"text":"b","content":"skip"},{"text":"","content":"c"},null],"tool_calls":[]}},
			{"delta":{"reasoning_content":"keep","reasoning":"skip"}},
			{"delta":{"reasoning_content":"","reasoning":"preferred","reasoning_details":["skip"]}}
		], "usage":null
	}`)
	if changed, valuable := n.chunk(chunk); !changed || !valuable {
		t.Fatalf("changed=%v valuable=%v", changed, valuable)
	}
	normalizeTestEqual(t, chunk, `{
		"id":"chatcmpl-req-7", "extend_fields":{"requestId":"req-7","traceId":"trace-0"},
		"object":"chat.completion.chunk", "created":1234,
		"choices":[
			{"delta":{"reasoning_details":["a",{"text":"b","content":"skip"},{"text":"","content":"c"},null],"reasoning_content":"abc"}},
			{"delta":{"reasoning_content":"keep","reasoning":"skip"}},
			{"delta":{"reasoning_content":"preferred","reasoning":"preferred","reasoning_details":["skip"]}}
		], "usage":null
	}`)
}

func TestNormalizeIDFallbacks(t *testing.T) {
	n := newNormalizer(Options{}, time.UnixMilli(36))
	for _, tc := range []struct {
		name, input, want string
		changed           bool
	}{
		{"trace", `{"id":"chat","extend_fields":{"requestId":"","traceId":"trace"}}`, `{"id":"chatcmpl-trace","extend_fields":{"requestId":"","traceId":"trace"}}`, true},
		{"clock", `{"id":"short"}`, `{"id":"chatcmpl-10"}`, true},
		{"missing", `{}`, `{}`, false},
		{"empty", `{"id":""}`, `{"id":""}`, false},
		{"eight UTF-16 units", `{"id":"😀😀😀😀"}`, `{"id":"😀😀😀😀"}`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			chunk := normalizeTestJSON(t, tc.input)
			if changed, valuable := n.chunk(chunk); changed != tc.changed || !valuable {
				t.Fatalf("changed=%v valuable=%v", changed, valuable)
			}
			normalizeTestEqual(t, chunk, tc.want)
		})
	}
}

func TestNormalizeToolIDsAndNames(t *testing.T) {
	n := newNormalizer(Options{ToolNames: map[string]string{"read_client": "Read"}}, time.UnixMilli(999))
	for _, tc := range []struct{ input, want string }{
		{`[{"index":0,"id":"original","function":{"name":"read_client"}},{"index":1,"function":{"name":"unmapped"}},{"index":null},{"function":{"name":"read_client"}}]`,
			`[{"index":0,"id":"original","function":{"name":"Read"}},{"index":1,"id":"call_1_999","function":{"name":"unmapped"}},{"index":null,"id":"call_null_999"},{"id":"call_999","function":{"name":"Read"}}]`},
		{`[{"index":1,"function":{"arguments":"{}"}},{"index":0,"id":"replacement"},{"index":"0"},{"index":null}]`,
			`[{"index":1,"id":"call_1_999","function":{"arguments":"{}"}},{"index":0,"id":"replacement"},{"index":"0","id":"call_0_999"},{"index":null,"id":"call_null_999"}]`},
		{`[{"index":0,"id":null}]`, `[{"index":0,"id":"replacement"}]`},
	} {
		const prefix = `{"object":"chat.completion.chunk","created":1,"choices":[{"delta":{"tool_calls":`
		const suffix = `},"message":{"tool_calls":[{"function":{"name":"read_client"}}]}}]}`
		chunk := normalizeTestJSON(t, prefix+tc.input+suffix)
		if changed, valuable := n.chunk(chunk); !changed || !valuable {
			t.Fatalf("changed=%v valuable=%v", changed, valuable)
		}
		normalizeTestEqual(t, chunk, prefix+tc.want+`},"message":{"tool_calls":[{"function":{"name":"Read"}}]}}]}`)
	}

	untouchedNames := normalizeTestJSON(t, `{"object":"chat.completion.chunk","created":1,"choices":[{"delta":{"content":"text"}}]}`)
	if changed, valuable := n.chunk(untouchedNames); !changed || !valuable {
		t.Fatalf("nonempty tool map selects rewrite for a choices array: changed=%v valuable=%v", changed, valuable)
	}
}

func TestNormalizeToolNameHolders(t *testing.T) {
	chunk := normalizeTestJSON(t, `{
		"type":"content_block_start", "content_block":{"type":"tool_use","name":"alias"},
		"content":[{"type":"tool_use","name":"alias"},{"type":"text","name":"alias"}],
		"item":{"type":"function_call","name":"alias"},
		"output":[{"type":"function_call","name":"alias"},{"type":"custom_tool_call","name":"alias"}],
		"response":{"output":[{"type":"function_call","name":"alias"}]}
	}`)
	n := newNormalizer(Options{ToolNames: map[string]string{"alias": "original"}}, time.UnixMilli(1000))
	if changed, valuable := n.chunk(chunk); !changed || !valuable {
		t.Fatalf("changed=%v valuable=%v", changed, valuable)
	}
	normalizeTestEqual(t, chunk, `{
		"type":"content_block_start", "content_block":{"type":"tool_use","name":"original"},
		"content":[{"type":"tool_use","name":"original"},{"type":"text","name":"alias"}],
		"item":{"type":"function_call","name":"original"},
		"output":[{"type":"function_call","name":"original"},{"type":"custom_tool_call","name":"alias"}],
		"response":{"output":[{"type":"function_call","name":"alias"}]}
	}`)
}

func TestNormalizeBareResponseEventTools(t *testing.T) {
	event := normalizeTestJSON(t, `{
		"item":{"type":"function_call","name":"alias"},
		"response":{"output":[{"type":"function_call","name":"alias"},{"type":"custom_tool_call","name":"alias"}]}
	}`)
	restoreResponseToolName(event, map[string]string{"alias": "original"})
	normalizeTestEqual(t, event, `{
		"item":{"type":"function_call","name":"original"},
		"response":{"output":[{"type":"function_call","name":"original"},{"type":"custom_tool_call","name":"alias"}]}
	}`)
}

func TestNormalizeValuableChatFrames(t *testing.T) {
	n := newNormalizer(Options{}, time.UnixMilli(1000))
	for _, tc := range []struct {
		frame    string
		valuable bool
	}{
		{`"choices":[{"delta":{}}]`, false},
		{`"choices":[{"delta":{"reasoning":"alias disabled"}}]`, false},
		{`"choices":[{"delta":{"tool_calls":[]}}]`, false},
		{`"choices":[{"delta":{}},{"delta":{"content":"second choice"}}]`, false},
		{`"choices":[{"delta":{},"finish_reason":"stop"}]`, true},
		{`"choices":[{"delta":{"role":"assistant"}}]`, true},
		{`"choices":[{"delta":{"reasoning_content":"reason"}}]`, true},
		{`"choices":[{}]`, true},
		{`"usage":{"completion_tokens":2}`, true},
		{`"choices":[],"usage":{"completion_tokens":2}`, true},
		{`"choices":[null]`, false},
		{`"choices":{}`, false},
	} {
		chunk := normalizeTestJSON(t, `{"object":"chat.completion.chunk","created":1,`+tc.frame+`}`)
		if _, valuable := n.chunk(chunk); valuable != tc.valuable {
			t.Errorf("%s: valuable=%v, want %v", tc.frame, valuable, tc.valuable)
		}
	}
}

func TestNormalizeCleanUsageOnlyWhenFormatting(t *testing.T) {
	const raw = `{
		"usage":{"perf_metrics":null,"completion_tokens":7},
		"response":{"usage":null,"response":{"usage":{"perf_metrics":{"latency":100}}}},
		"other":{"usage":null}
	}`
	chunk := normalizeTestJSON(t, raw)
	n := newNormalizer(Options{}, time.UnixMilli(1000))
	if changed, valuable := n.chunk(chunk); changed || !valuable {
		t.Fatalf("raw relay: changed=%v valuable=%v", changed, valuable)
	}
	normalizeTestEqual(t, chunk, raw)
	cleanUsagePayload(chunk)
	normalizeTestEqual(t, chunk, `{
		"usage":{"completion_tokens":7},
		"response":{"response":{"usage":{"perf_metrics":{"latency":100}}}},
		"other":{"usage":null}
	}`)
}
