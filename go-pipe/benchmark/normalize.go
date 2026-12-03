package pipe

import (
	"math"
	"strconv"
	"strings"
	"time"
)

// normalizer is scoped to one Chat passthrough stream. A false changed result
// lets the relay forward the original line rather than re-encoding its JSON.
type normalizer struct {
	toolNames   map[string]string
	liftAliases bool
	created     time.Time
	toolIDs     map[any]string
}

func newNormalizer(opts Options, created time.Time) *normalizer {
	return &normalizer{toolNames: opts.ToolNames, liftAliases: opts.LiftAliases, created: created}
}

func (n *normalizer) chunk(chunk map[string]any) (changed, valuable bool) {
	if chunk == nil {
		return false, false
	}
	if id, ok := chunk["id"].(string); ok && id != "" && (id == "chat" || id == "completion" || normalizeUTF16Len(id) < 8) {
		extended, _ := chunk["extend_fields"].(map[string]any)
		fallback := extended["requestId"]
		if !normalizeTruthy(fallback) {
			fallback = extended["traceId"]
		}
		if !normalizeTruthy(fallback) {
			fallback = strconv.FormatInt(n.created.UnixMilli(), 36)
		}
		chunk["id"] = "chatcmpl-" + normalizeString(fallback)
		changed = true
	}

	choices, _ := chunk["choices"].([]any)
	for _, value := range choices {
		choice, _ := value.(map[string]any)
		delta, _ := choice["delta"].(map[string]any)
		calls, _ := delta["tool_calls"].([]any)
		for _, value := range calls {
			call, ok := value.(map[string]any)
			if !ok {
				// Node does assign to array objects, but JSON.stringify omits
				// their named properties. This still selects its rewrite path.
				if _, array := value.([]any); array {
					changed = true
				}
				continue
			}
			index, indexed := call["index"]
			// Object/array Map keys use identity in JS; distinct JSON values
			// cannot refer to the same object, so they cannot reuse an ID.
			reusable := indexed && normalizeScalar(index)
			id, _ := call["id"].(string)
			if id == "" {
				if reusable {
					id = n.toolIDs[index]
				}
				if id == "" {
					prefix := "call_"
					if indexed {
						prefix += normalizeString(index) + "_"
					}
					id = prefix + strconv.FormatInt(n.created.UnixMilli(), 10)
				}
				call["id"] = id
				changed = true
			}
			if reusable {
				if n.toolIDs == nil {
					n.toolIDs = make(map[any]string)
				}
				n.toolIDs[index] = id
			}
		}
	}
	if restoreNormalizedToolNames(chunk, n.toolNames) {
		changed = true
	}

	if value, exists := chunk["choices"]; exists {
		if !normalizeTruthy(chunk["object"]) {
			chunk["object"] = "chat.completion.chunk"
			changed = true
		}
		if !normalizeTruthy(chunk["created"]) {
			chunk["created"] = n.created.Unix()
			changed = true
		}
		if normalizeTruthy(value) && choices == nil {
			if _, iterable := value.(string); !iterable {
				// Node's choice normalization throws for a truthy, non-iterable value.
				return changed, false
			}
		}
	}
	if normalizeDelete(chunk, "prompt_filter_results") {
		changed = true
	}
	for _, value := range choices {
		if value == nil {
			return changed, false // Node would dereference a null choice.
		}
		choice, _ := value.(map[string]any)
		if normalizeDelete(choice, "content_filter_results") {
			changed = true
		}
		delta, _ := choice["delta"].(map[string]any)
		if n.liftAliases && delta != nil {
			if canonical, _ := delta["reasoning_content"].(string); canonical == "" {
				if text := normalizedReasoningText(delta); text != "" {
					delta["reasoning_content"] = text
					changed = true
				}
			}
		}
		if calls, ok := delta["tool_calls"].([]any); ok && len(calls) == 0 {
			delete(delta, "tool_calls")
			changed = true
		}
	}

	if len(choices) != 0 {
		choice, _ := choices[0].(map[string]any)
		value := choice["delta"]
		if normalizeTruthy(value) {
			delta, _ := value.(map[string]any)
			return changed, normalizeTruthy(delta["content"]) || normalizeTruthy(delta["reasoning_content"]) ||
				normalizeLengthPositive(delta["tool_calls"]) || normalizeTruthy(choice["finish_reason"]) || normalizeTruthy(delta["role"])
		}
	}
	return changed, true
}

// Match opencodeFingerprint.js's supported holders, not arbitrary name fields.
// Its copy-on-write contract marks array-bearing payloads dirty even when no
// matching alias occurs; the Chat passthrough relies on that rewrite signal.
func restoreNormalizedToolNames(payload map[string]any, names map[string]string) bool {
	if len(names) == 0 {
		return false
	}
	changed := false
	if payload["type"] == "content_block_start" && normalizeTypedName(payload["content_block"], "tool_use", names) {
		changed = true
	}
	if blocks, ok := payload["content"].([]any); ok {
		changed = true
		for _, block := range blocks {
			normalizeTypedName(block, "tool_use", names)
		}
	}
	if choices, ok := payload["choices"].([]any); ok {
		changed = true
		for _, value := range choices {
			choice, _ := value.(map[string]any)
			for _, holder := range [...]string{"delta", "message"} {
				body, _ := choice[holder].(map[string]any)
				calls, _ := body["tool_calls"].([]any)
				for _, value := range calls {
					call, _ := value.(map[string]any)
					fn, _ := call["function"].(map[string]any)
					normalizeToolName(fn, names)
				}
			}
		}
	}
	if items, ok := payload["output"].([]any); ok {
		changed = true
		for _, item := range items {
			normalizeTypedName(item, "function_call", names)
		}
	}
	if normalizeTypedName(payload["item"], "function_call", names) {
		changed = true
	}
	return changed
}

// restoreResponseToolName operates on a bare Responses event payload. Node's
// generic restoreToolNames does not descend through its {event,data} wrapper;
// callers should use this only on lanes where Responses restoration is intended.
func restoreResponseToolName(event map[string]any, aliases map[string]string) {
	if len(aliases) == 0 {
		return
	}
	normalizeTypedName(event["item"], "function_call", aliases)
	response, _ := event["response"].(map[string]any)
	output, _ := response["output"].([]any)
	for _, item := range output {
		normalizeTypedName(item, "function_call", aliases)
	}
}

func normalizeTypedName(value any, kind string, names map[string]string) bool {
	obj, _ := value.(map[string]any)
	return obj["type"] == kind && normalizeToolName(obj, names)
}

func normalizeToolName(obj map[string]any, names map[string]string) bool {
	if name, ok := obj["name"].(string); ok {
		if original, present := names[name]; present {
			obj["name"] = original
			return true
		}
	}
	return false
}

func normalizedReasoningText(delta map[string]any) string {
	if text, _ := delta["reasoning"].(string); text != "" {
		return text
	}
	details, _ := delta["reasoning_details"].([]any)
	var text strings.Builder
	for _, value := range details {
		if s, ok := value.(string); ok {
			text.WriteString(s)
			continue
		}
		detail, _ := value.(map[string]any)
		part := detail["text"]
		if !normalizeTruthy(part) {
			part = detail["content"]
		}
		if normalizeTruthy(part) {
			text.WriteString(normalizeString(part))
		}
	}
	return text.String()
}

// cleanUsagePayload is a formatter operation, not a normalization of raw Chat
// passthrough. It only descends through response objects, never other holders.
func cleanUsagePayload(payload map[string]any) map[string]any {
	if usage, exists := payload["usage"]; exists {
		if usage == nil {
			delete(payload, "usage")
		} else if object, ok := usage.(map[string]any); ok {
			if metrics, exists := object["perf_metrics"]; exists && metrics == nil {
				delete(object, "perf_metrics")
			}
		}
	}
	if response, ok := payload["response"].(map[string]any); ok {
		cleanUsagePayload(response)
	}
	return payload
}

func normalizeDelete(object map[string]any, key string) bool {
	if _, ok := object[key]; ok {
		delete(object, key)
		return true
	}
	return false
}

func normalizeTruthy(v any) bool {
	switch v := v.(type) {
	case nil:
		return false
	case bool:
		return v
	case string:
		return v != ""
	case float64:
		return v != 0 && !math.IsNaN(v)
	case int:
		return v != 0
	case int64:
		return v != 0
	default:
		return true
	}
}

func normalizeLengthPositive(value any) bool {
	switch value := value.(type) {
	case []any:
		return len(value) > 0
	case string:
		return value != ""
	case map[string]any:
		length := value["length"]
		if b, ok := length.(bool); ok {
			return b
		}
		num, err := strconv.ParseFloat(strings.TrimSpace(normalizeString(length)), 64)
		return err == nil && num > 0
	default:
		return false
	}
}

func normalizeUTF16Len(s string) int {
	length := 0
	for _, r := range s {
		length++
		if r > 0xffff {
			length++
		}
	}
	return length
}

func normalizeScalar(v any) bool {
	switch v.(type) {
	case nil, bool, float64, string, int, int64:
		return true
	default:
		return false
	}
}

func normalizeString(value any) string {
	switch value := value.(type) {
	case nil:
		return "null"
	case string:
		return value
	case bool:
		return strconv.FormatBool(value)
	case float64:
		if value == 0 {
			return "0"
		}
		if abs := math.Abs(value); abs >= 1e-6 && abs < 1e21 {
			return strconv.FormatFloat(value, 'f', -1, 64)
		}
		return strings.Replace(strconv.FormatFloat(value, 'e', -1, 64), "e-0", "e-", 1)
	case int:
		return strconv.Itoa(value)
	case int64:
		return strconv.FormatInt(value, 10)
	case []any:
		parts := make([]string, len(value))
		for i, part := range value {
			if part != nil {
				parts[i] = normalizeString(part)
			}
		}
		return strings.Join(parts, ",")
	default:
		return "[object Object]"
	}
}
