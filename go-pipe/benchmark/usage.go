package pipe

import (
	"encoding/json"
	"math"
	"strconv"
	"strings"
)

func object(v any) map[string]any { obj, _ := v.(map[string]any); return obj }
func items(v any) []any           { a, _ := v.([]any); return a }
func text(v any) string           { s, _ := v.(string); return s }
func firstChoice(chunk map[string]any) map[string]any {
	a := items(chunk["choices"])
	if len(a) == 0 {
		return nil
	}
	return object(a[0])
}

// The two supported routes consume upstream Chat usage. Preserve Node's
// unbuffered extracted fields and separate them from synthetic wire estimates.
func accumulateChatUsage(previous, chunk map[string]any) map[string]any {
	u := object(chunk["usage"])
	if u == nil {
		return previous
	}
	if _, ok := u["prompt_tokens"]; !ok {
		return previous
	}
	if previous == nil {
		previous = make(map[string]any)
	}
	assign := func(key string, value any) {
		var n float64
		switch x := value.(type) {
		case float64:
			n = x
		case string:
			x = strings.TrimSpace(x)
			if x != "" {
				parsed, err := strconv.ParseFloat(x, 64)
				if err != nil {
					return
				}
				n = parsed
			}
		case bool:
			if x {
				n = 1
			}
		default:
			return
		}
		if math.IsInf(n, 0) || math.IsNaN(n) {
			return
		}
		old, has := previous[key].(float64)
		if !has || old < n {
			previous[key] = n
		}
	}
	assign("prompt_tokens", u["prompt_tokens"])
	stop := u["completion_tokens"]
	if stop == nil || stop == "" || stop == false {
		stop = float64(0)
	}
	assign("completion_tokens", stop)
	cache := object(u["prompt_tokens_details"])["cached_tokens"]
	if cache == nil || cache == float64(0) || cache == "" || cache == false {
		cache = u["prompt_cache_hit_tokens"]
	}
	assign("cached_tokens", cache)
	assign("reasoning_tokens", object(u["completion_tokens_details"])["reasoning_tokens"])
	for _, key := range []string{"prompt_tokens_details", "completion_tokens_details"} {
		switch u[key].(type) {
		case map[string]any, []any:
			previous[key] = u[key]
		}
	}
	return previous
}

func validUsage(u map[string]any) bool {
	for _, k := range []string{"prompt_tokens", "completion_tokens", "total_tokens", "input_tokens", "output_tokens"} {
		if x, _ := u[k].(float64); x > 0 {
			return true
		}
	}
	return false
}

func estimateUsage(requestUnits, outputUnits int) map[string]any {
	return estimateUsageWithInput(math.Ceil(float64(requestUnits)/4), outputUnits)
}

func estimateUsageWithInput(in float64, outputUnits int) map[string]any {
	out := float64(0)
	if outputUnits > 0 {
		out = math.Max(1, math.Floor(float64(outputUnits)/4))
	}
	return map[string]any{"prompt_tokens": in, "completion_tokens": out, "total_tokens": in + out, "estimated": true}
}

func chatWireUsage(raw map[string]any) map[string]any {
	wire := make(map[string]any, len(raw)+1)
	for k, v := range raw {
		wire[k] = v
	}
	if n, ok := wire["prompt_tokens"].(float64); ok {
		wire["prompt_tokens"] = n + 2000
	}
	if n, ok := wire["total_tokens"].(float64); ok {
		wire["total_tokens"] = n + 2000
	} else if in, ok := wire["prompt_tokens"].(float64); ok {
		if out, ok := wire["completion_tokens"].(float64); ok {
			wire["total_tokens"] = in + out
		}
	}
	return wire
}

func utf16Length(s string) int {
	n := 0
	for _, r := range s {
		n++
		if r > 0xffff {
			n++
		}
	}
	return n
}

// Clone the actual terminal trailer: later upstream input cannot mutate what was emitted.
func copyUsage(v any) map[string]any {
	u := object(v)
	if u == nil {
		return nil
	}
	b, err := json.Marshal(u)
	if err != nil {
		return nil
	}
	var out map[string]any
	if json.Unmarshal(b, &out) != nil {
		return nil
	}
	return out
}

// IPC consumers use JS safe integers. Reject invalid fields rather than
// coercing them or converting missing counts into explicit zeroes.
const maxExactTokenCount = 1<<53 - 1

func (f *TokenFacts) accumulate(usage map[string]any) {
	if usage == nil {
		return
	}
	update := func(current **int64, candidates ...any) {
		for _, candidate := range candidates {
			v, ok := candidate.(float64)
			if !ok || v < 0 || v > maxExactTokenCount || math.Trunc(v) != v {
				continue
			}
			n := int64(v)
			if *current == nil || **current < n {
				*current = &n
			}
			return
		}
	}
	prompt, completion := object(usage["prompt_tokens_details"]), object(usage["completion_tokens_details"])
	update(&f.Input, usage["prompt_tokens"])
	update(&f.Output, usage["completion_tokens"])
	update(&f.CachedInput, prompt["cached_tokens"], usage["prompt_cache_hit_tokens"], usage["cached_tokens"])
	update(&f.CacheCreation, prompt["cache_creation_tokens"], usage["cache_creation_input_tokens"])
	update(&f.ReasoningOutput, completion["reasoning_tokens"], usage["reasoning_tokens"])
}

// An all-zero prompt/output placeholder is not a usage report. Once the
// provider reports real counts, keep any explicitly reported zero fields.
func (f TokenFacts) present() bool {
	for _, count := range []*int64{f.Input, f.Output, f.CachedInput, f.CacheCreation, f.ReasoningOutput} {
		if count != nil && *count > 0 {
			return true
		}
	}
	return false
}

func (f TokenFacts) raw() map[string]any {
	u := make(map[string]any, 5)
	for key, count := range map[string]*int64{
		"prompt_tokens": f.Input, "completion_tokens": f.Output, "cached_tokens": f.CachedInput,
		"cache_creation_input_tokens": f.CacheCreation, "reasoning_tokens": f.ReasoningOutput,
	} {
		if count != nil {
			u[key] = float64(*count)
		}
	}
	return u
}
