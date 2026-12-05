package pipe

import (
	"encoding/json"
	"math"
	"sort"
	"strconv"
	"strings"
	"time"
)

// responses translates the direct OpenAI Chat Completions → Responses route.
// SSE framing, synthetic terminal events, cancellation, and raw usage accounting
// are the caller's responsibility. See open-sse/translator/response/openai-responses.js.
type responses struct {
	created                     int64
	id                          string
	seq                         int
	started, pending, completed bool

	inThinking     bool
	reasoningID    string
	reasoningIndex int
	reasoningText  strings.Builder
	reasoningDone  bool

	messages    map[int]*responseMessage
	tools       map[int]*responseTool
	customTools map[string]bool
	output      map[int]map[string]any
	wireUsage   map[string]any
}

type responseMessage struct {
	text strings.Builder
	done bool
}

type responseTool struct {
	id, name    string
	args        strings.Builder
	added, done bool
}

type responseEmit func(string, map[string]any)

func newResponses(created time.Time, customTools []string) *responses {
	custom := make(map[string]bool, len(customTools))
	for _, name := range customTools {
		custom[name] = true
	}
	return &responses{
		created: created.Unix(), id: "resp_" + strconv.FormatInt(created.UnixMilli(), 10),
		reasoningIndex: -1, messages: make(map[int]*responseMessage),
		tools: make(map[int]*responseTool), customTools: custom, output: make(map[int]map[string]any),
	}
}

// chunk consumes one JSON data payload. Null and other JSON values without
// choices or usage do not terminate the stream; finish handles clean EOF.
// An emitter error is terminal for this instance; the caller must stop using it.
func (r *responses) chunk(raw []byte, emit func(string, any) error) error {
	var parsed any
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return err
	}
	return r.emitTo(emit, func(event responseEmit) { r.translate(responseObject(parsed), event) })
}

// finish mirrors the direct translator flush; call only on clean EOF.
func (r *responses) finish(emit func(string, any) error) error {
	return r.emitTo(emit, r.flush)
}

func (r *responses) emitTo(emit func(string, any) error, run func(responseEmit)) error {
	var err error
	run(func(name string, data map[string]any) {
		if err != nil {
			return
		}
		r.seq++
		data["type"] = name
		data["sequence_number"] = r.seq
		err = emit(name, data)
	})
	return err
}

func (r *responses) translate(chunk map[string]any, emit responseEmit) {
	// Usage trailers normally have no choices. Replace only with a real report.
	if usage := responseUsage(responseObject(chunk["usage"])); usage != nil {
		r.wireUsage = usage
	}
	choices, _ := chunk["choices"].([]any)
	if len(choices) == 0 {
		if r.pending && r.wireUsage != nil {
			r.flush(emit)
		}
		return
	}
	choice := responseObject(choices[0])
	idx := responseIndex(choice["index"])
	delta := responseObject(choice["delta"])
	if !r.started {
		r.started = true
		if id := responseString(chunk["id"]); id != "" {
			r.id = "resp_" + id
		}
		created := r.status("in_progress")
		created["background"], created["error"], created["output"] = false, nil, []any{}
		emit("response.created", map[string]any{"response": created})
		emit("response.in_progress", map[string]any{"response": r.status("in_progress")})
	}
	if text := responseReasoning(delta); text != "" {
		r.startReasoning(emit, idx)
		r.reasoningDelta(emit, text)
	}
	if content := responseString(delta["content"]); content != "" {
		if strings.Contains(content, "<think>") {
			r.inThinking = true
			content = strings.Replace(content, "<think>", "", 1)
			r.startReasoning(emit, idx)
		}
		if think, rest, ok := strings.Cut(content, "</think>"); ok {
			r.reasoningDelta(emit, think)
			r.closeReasoning(emit)
			r.inThinking = false
			content = rest
		}
		if r.inThinking && content != "" {
			r.reasoningDelta(emit, content)
			return
		}
		if content != "" {
			r.closeReasoning(emit)
			r.textDelta(emit, idx, content)
		}
	}
	if tools, _ := delta["tool_calls"].([]any); len(tools) != 0 {
		r.closeReasoning(emit)
		r.closeMessage(emit, idx)
		for _, tool := range tools {
			r.toolDelta(emit, responseObject(tool))
		}
	}
	if responseString(choice["finish_reason"]) != "" {
		r.closeItems(emit)
		if r.wireUsage != nil {
			r.complete(emit)
		} else {
			r.pending = true
		}
	}
}

func responseUsage(usage map[string]any) map[string]any {
	in, inOK := responseFirstInteger(usage["input_tokens"], usage["prompt_tokens"])
	out, outOK := responseFirstInteger(usage["output_tokens"], usage["completion_tokens"])
	if !inOK || !outOK || in+out <= 0 {
		return nil
	}
	mapped := map[string]any{"input_tokens": in, "output_tokens": out, "total_tokens": in + out}
	if cached, ok := responseFirstInteger(responseObject(usage["input_tokens_details"])["cached_tokens"], responseObject(usage["prompt_tokens_details"])["cached_tokens"]); ok {
		mapped["input_tokens_details"] = map[string]any{"cached_tokens": cached}
	}
	if reasoning, ok := responseFirstInteger(responseObject(usage["output_tokens_details"])["reasoning_tokens"], responseObject(usage["completion_tokens_details"])["reasoning_tokens"]); ok {
		mapped["output_tokens_details"] = map[string]any{"reasoning_tokens": reasoning}
	}
	return mapped
}

func responseFirstInteger(values ...any) (float64, bool) {
	for _, v := range values {
		if n, ok := v.(float64); ok && math.Trunc(n) == n {
			return n, true
		}
	}
	return 0, false
}

func responseObject(v any) map[string]any {
	object, _ := v.(map[string]any)
	return object
}

func responseString(v any) string {
	s, _ := v.(string)
	return s
}

func responseIndex(v any) int {
	if n, ok := responseFirstInteger(v); ok {
		return int(n)
	}
	return 0
}

func responseReasoning(delta map[string]any) string {
	if s := responseString(delta["reasoning_content"]); s != "" {
		return s
	}
	if s := responseString(delta["reasoning"]); s != "" {
		return s
	}
	var text strings.Builder
	if details, ok := delta["reasoning_details"].([]any); ok {
		for _, d := range details {
			if s, ok := d.(string); ok {
				text.WriteString(s)
			} else if s := responseString(responseObject(d)["text"]); s != "" {
				text.WriteString(s)
			} else {
				text.WriteString(responseString(responseObject(d)["content"]))
			}
		}
	}
	return text.String()
}

func responseSummary(text string) map[string]any {
	return map[string]any{"type": "summary_text", "text": text}
}

func (r *responses) startReasoning(emit responseEmit, idx int) {
	if r.reasoningID != "" {
		return
	}
	r.reasoningID = "rs_" + r.id + "_" + strconv.Itoa(idx)
	r.reasoningIndex = idx
	emit("response.output_item.added", map[string]any{
		"output_index": idx, "item": map[string]any{"id": r.reasoningID, "type": "reasoning", "summary": []any{}},
	})
	emit("response.reasoning_summary_part.added", map[string]any{
		"item_id": r.reasoningID, "output_index": idx, "summary_index": 0, "part": responseSummary(""),
	})
}

func (r *responses) reasoningDelta(emit responseEmit, text string) {
	if text == "" {
		return
	}
	r.reasoningText.WriteString(text)
	emit("response.reasoning_summary_text.delta", map[string]any{
		"item_id": r.reasoningID, "output_index": r.reasoningIndex, "summary_index": 0, "delta": text,
	})
}

func (r *responses) closeReasoning(emit responseEmit) {
	if r.reasoningID == "" || r.reasoningDone {
		return
	}
	r.reasoningDone = true
	text := r.reasoningText.String()
	summary := responseSummary(text)
	emit("response.reasoning_summary_text.done", map[string]any{
		"item_id": r.reasoningID, "output_index": r.reasoningIndex, "summary_index": 0, "text": text,
	})
	emit("response.reasoning_summary_part.done", map[string]any{
		"item_id": r.reasoningID, "output_index": r.reasoningIndex, "summary_index": 0, "part": summary,
	})
	r.recordDone(emit, r.reasoningIndex, map[string]any{"id": r.reasoningID, "type": "reasoning", "summary": []any{summary}})
}

func responseText(text string) map[string]any {
	return map[string]any{"type": "output_text", "annotations": []any{}, "logprobs": []any{}, "text": text}
}

func (r *responses) messageID(idx int) string { return "msg_" + r.id + "_" + strconv.Itoa(idx) }

func (r *responses) textDelta(emit responseEmit, idx int, text string) {
	id := r.messageID(idx)
	message := r.messages[idx]
	if message == nil {
		message = &responseMessage{}
		r.messages[idx] = message
		emit("response.output_item.added", map[string]any{
			"output_index": idx, "item": map[string]any{"id": id, "type": "message", "content": []any{}, "role": "assistant"},
		})
		emit("response.content_part.added", map[string]any{
			"item_id": id, "output_index": idx, "content_index": 0, "part": responseText(""),
		})
	}
	emit("response.output_text.delta", map[string]any{
		"item_id": id, "output_index": idx, "content_index": 0, "delta": text, "logprobs": []any{},
	})
	message.text.WriteString(text)
}

func (r *responses) closeMessage(emit responseEmit, idx int) {
	message := r.messages[idx]
	if message == nil || message.done {
		return
	}
	message.done = true
	id, text := r.messageID(idx), message.text.String()
	part := responseText(text)
	emit("response.output_text.done", map[string]any{
		"item_id": id, "output_index": idx, "content_index": 0, "text": text, "logprobs": []any{},
	})
	emit("response.content_part.done", map[string]any{
		"item_id": id, "output_index": idx, "content_index": 0, "part": part,
	})
	r.recordDone(emit, idx, map[string]any{"id": id, "type": "message", "content": []any{part}, "role": "assistant"})
}

func (r *responses) toolDelta(emit responseEmit, tc map[string]any) {
	idx := responseIndex(tc["index"])
	tool := r.tools[idx]
	if tool == nil {
		tool = &responseTool{}
		r.tools[idx] = tool
	}
	if id := responseString(tc["id"]); id != "" {
		tool.id = id
	}
	function := responseObject(tc["function"])
	if name := responseString(function["name"]); name != "" {
		tool.name = name
	}
	custom := tool.name != "" && r.customTools[tool.name]
	// Wait for both ID and name before announcing the item or deciding its type.
	if !tool.added && tool.id != "" && tool.name != "" {
		tool.added = true
		emit("response.output_item.added", map[string]any{"output_index": idx, "item": tool.item(custom, "")})
	}
	if args := responseString(function["arguments"]); args != "" {
		if tool.added && tool.id != "" && !custom {
			emit("response.function_call_arguments.delta", map[string]any{
				"item_id": "fc_" + tool.id, "output_index": idx, "delta": args,
			})
		}
		tool.args.WriteString(args)
	}
}

func (t *responseTool) item(custom bool, args string) map[string]any {
	item := map[string]any{"call_id": t.id, "name": t.name}
	if custom {
		item["id"], item["type"], item["input"] = "ctc_"+t.id, "custom_tool_call", args
	} else {
		item["id"], item["type"], item["arguments"] = "fc_"+t.id, "function_call", args
	}
	return item
}

func responseCustomInput(args string) string {
	var wrapper map[string]any
	if json.Unmarshal([]byte(args), &wrapper) == nil {
		if input, ok := wrapper["input"].(string); ok {
			return input
		}
	}
	return args
}

func (r *responses) closeTool(emit responseEmit, idx int) {
	tool := r.tools[idx]
	// The retained close path emits the done events even if only the ID arrived.
	if tool.id == "" || tool.done {
		return
	}
	args := tool.args.String()
	if args == "" {
		args = "{}"
	}
	custom := tool.name != "" && r.customTools[tool.name]
	if custom {
		args = responseCustomInput(args)
		emit("response.custom_tool_call_input.delta", map[string]any{
			"item_id": "ctc_" + tool.id, "output_index": idx, "delta": args,
		})
		emit("response.custom_tool_call_input.done", map[string]any{
			"item_id": "ctc_" + tool.id, "output_index": idx, "input": args,
		})
	} else {
		emit("response.function_call_arguments.done", map[string]any{
			"item_id": "fc_" + tool.id, "output_index": idx, "arguments": args,
		})
	}
	r.recordDone(emit, idx, tool.item(custom, args))
	tool.done = true
}

func (r *responses) recordDone(emit responseEmit, idx int, item map[string]any) {
	emit("response.output_item.done", map[string]any{"output_index": idx, "item": item})
	// Match the retained converter: a later item at the same index replaces it.
	r.output[idx] = item
}

func responseIndices[T any](items map[int]T) []int {
	keys := make([]int, 0, len(items))
	for k := range items {
		keys = append(keys, k)
	}
	sort.Ints(keys)
	return keys
}

func (r *responses) status(status string) map[string]any {
	return map[string]any{"id": r.id, "object": "response", "created_at": r.created, "status": status}
}

func (r *responses) closeItems(emit responseEmit) {
	for _, idx := range responseIndices(r.messages) {
		r.closeMessage(emit, idx)
	}
	r.closeReasoning(emit)
	for _, idx := range responseIndices(r.tools) {
		r.closeTool(emit, idx)
	}
}

func (r *responses) flush(emit responseEmit) {
	if !r.completed {
		r.closeItems(emit)
		r.complete(emit)
	}
}

func (r *responses) complete(emit responseEmit) {
	if r.completed {
		return
	}
	r.completed = true
	output := make([]any, 0, len(r.output))
	for _, idx := range responseIndices(r.output) {
		output = append(output, r.output[idx])
	}
	result := r.status("completed")
	result["background"], result["error"], result["output"] = false, nil, output
	if r.wireUsage != nil {
		result["usage"] = r.wireUsage
	}
	emit("response.completed", map[string]any{"response": result})
}
