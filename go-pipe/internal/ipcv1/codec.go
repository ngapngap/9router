package ipcv1

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"io"
	"reflect"
	"strconv"
	"strings"
	"unicode/utf8"
)

// JSON token validation rejects unknown/missing/case-folded fields, duplicate
// decoded keys, null in non-nullable slots and non-integer number spellings.
// Walk the actual wire types so accepted shape cannot drift from decoding.
func inspect(dec *json.Decoder, typ reflect.Type, depth int) error {
	if depth > 32 {
		return ErrInvalid
	}
	token, err := dec.Token()
	if err != nil {
		return ErrInvalid
	}
	if typ.Kind() == reflect.Pointer {
		if token == nil {
			return nil
		}
		typ = typ.Elem()
	}
	switch typ.Kind() {
	case reflect.Struct, reflect.Map:
		if token != json.Delim('{') {
			return ErrInvalid
		}
		seen := make(map[string]bool)
		type field struct {
			typ      reflect.Type
			optional bool
		}
		fields := make(map[string]field)
		required := 0
		if typ.Kind() == reflect.Struct {
			for i := 0; i < typ.NumField(); i++ {
				f := typ.Field(i)
				key, options, _ := strings.Cut(f.Tag.Get("json"), ",")
				optional := options == "omitempty"
				fields[key] = field{f.Type, optional}
				if !optional {
					required++
				}
			}
		}
		for dec.More() {
			next, err := dec.Token()
			key, ok := next.(string)
			if err != nil || !ok || seen[key] {
				return ErrInvalid
			}
			seen[key] = true
			var child reflect.Type
			if typ.Kind() == reflect.Map {
				child = typ.Elem()
			} else {
				f, found := fields[key]
				if !found {
					return ErrInvalid
				}
				child = f.typ
				// In v1 an optional field can be omitted, but it cannot be null.
				if !f.optional {
					required--
				} else {
					child = child.Elem()
				}
			}
			if err := inspect(dec, child, depth+1); err != nil {
				return err
			}
		}
		end, err := dec.Token()
		if required != 0 || err != nil || end != json.Delim('}') {
			return ErrInvalid
		}
	case reflect.Slice:
		if token != json.Delim('[') {
			return ErrInvalid
		}
		for dec.More() {
			if err := inspect(dec, typ.Elem(), depth+1); err != nil {
				return err
			}
		}
		end, err := dec.Token()
		if err != nil || end != json.Delim(']') {
			return ErrInvalid
		}
	case reflect.Bool:
		if _, ok := token.(bool); !ok {
			return ErrInvalid
		}
	case reflect.String:
		if _, ok := token.(string); !ok {
			return ErrInvalid
		}
	case reflect.Int, reflect.Int64:
		n, ok := token.(json.Number)
		if !ok {
			return ErrInvalid
		}
		value, err := strconv.ParseInt(string(n), 10, 64)
		if err != nil || value > maxSafeInteger || value < -maxSafeInteger {
			return ErrInvalid
		}
	default:
		return ErrInvalid
	}
	return nil
}

func escapedCodePoint(data []byte) int {
	if len(data) < 4 {
		return -1
	}
	code := 0
	for _, b := range data[:4] {
		d := hexValue(b)
		if d < 0 {
			return -1
		}
		code = code<<4 | d
	}
	return code
}

// encoding/json otherwise replaces unpaired UTF-16 escapes with U+FFFD.
func validUnicodeEscapes(data []byte) bool {
	quoted := false
	for i := 0; i < len(data); i++ {
		switch data[i] {
		case '"':
			quoted = !quoted
		case '\\':
			if !quoted {
				continue
			}
			i++
			if i >= len(data) {
				return false
			}
			if data[i] != 'u' {
				continue
			}
			cp := escapedCodePoint(data[i+1:])
			if cp < 0 {
				return false
			}
			i += 4
			if cp >= 0xdc00 && cp <= 0xdfff {
				return false
			}
			if cp >= 0xd800 && cp <= 0xdbff {
				if i+6 >= len(data) || data[i+1] != '\\' || data[i+2] != 'u' {
					return false
				}
				next := escapedCodePoint(data[i+3:])
				if next < 0xdc00 || next > 0xdfff {
					return false
				}
				i += 6
			}
		}
	}
	return true
}

func decodeJSON[T any](data []byte, validate func(T) error) (out T, err error) {
	if !utf8.Valid(data) || !validUnicodeEscapes(data) {
		return out, ErrInvalid
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	if err := inspect(dec, reflect.TypeOf(out), 0); err != nil {
		return out, err
	}
	if _, err := dec.Token(); err != io.EOF {
		return out, ErrInvalid
	}
	if err := json.Unmarshal(data, &out); err != nil {
		var zero T
		return zero, ErrInvalid
	}
	if err := validate(out); err != nil {
		var zero T
		return zero, err
	}
	return out, nil
}

func readBounded(r io.Reader, max int) ([]byte, error) {
	b, err := io.ReadAll(io.LimitReader(r, int64(max)+1))
	if len(b) > max {
		return nil, ErrOversize
	}
	if err != nil {
		return nil, ErrPartial
	}
	return b, nil
}

func EncodeAttemptError(v AttemptError) ([]byte, error) {
	return marshalValidated(v, ValidateAttemptError, MaxControlBytes)
}
func EncodeCommit(v Commit) ([]byte, error) {
	return marshalValidated(v, ValidateCommit, MaxControlBytes)
}
func DecodeAttemptError(r io.Reader) (AttemptError, error) {
	b, err := readBounded(r, MaxControlBytes)
	if err != nil {
		return AttemptError{}, err
	}
	return decodeJSON(b, ValidateAttemptError)
}
func DecodeCommit(r io.Reader) (Commit, error) {
	b, err := readBounded(r, MaxControlBytes)
	if err != nil {
		return Commit{}, err
	}
	return decodeJSON(b, ValidateCommit)
}
func DecodeUsage(r io.Reader) (PipeUsage, error) {
	b, err := readBounded(r, MaxUsageLineBytes)
	if err != nil {
		return PipeUsage{}, err
	}
	return decodeJSON(b, ValidateUsage)
}

func validateBody(spec PipeSpec, size int, retained bool) error {
	if size > MaxFrameBodyBytes {
		return ErrOversize
	}
	if spec.BodyAction == "keep_client_body" && (!retained || size != 0) {
		return ErrRetention
	}
	return nil
}

func EncodePipeFrame(spec PipeSpec, body []byte, retained bool) ([]byte, error) {
	meta, err := marshalValidated(spec, ValidatePipeSpec, MaxMetaBytes)
	if err != nil {
		return nil, err
	}
	if err := validateBody(spec, len(body), retained); err != nil {
		return nil, err
	}
	out := make([]byte, 4+len(meta)+len(body))
	binary.BigEndian.PutUint32(out[:4], uint32(len(meta)))
	copy(out[4:], meta)
	copy(out[4+len(meta):], body)
	return out, nil
}

// DecodePipeFrame must read directly from the HTTP response body (or a reader
// that preserves its framing errors). The raw suffix has no inner length;
// only complete HTTP framing can distinguish a truncated replacement suffix.
func DecodePipeFrame(r io.Reader, retained bool) (PipeSpec, []byte, error) {
	var prefix [4]byte
	if _, err := io.ReadFull(r, prefix[:]); err != nil {
		return PipeSpec{}, nil, ErrPartial
	}
	length := binary.BigEndian.Uint32(prefix[:])
	if length == 0 {
		return PipeSpec{}, nil, ErrInvalid
	}
	if length > MaxMetaBytes {
		return PipeSpec{}, nil, ErrOversize
	}
	meta := make([]byte, int(length))
	if _, err := io.ReadFull(r, meta); err != nil {
		return PipeSpec{}, nil, ErrPartial
	}
	spec, err := decodeJSON(meta, ValidatePipeSpec)
	if err != nil {
		return PipeSpec{}, nil, err
	}
	if spec.BodyAction == "keep_client_body" && !retained {
		return PipeSpec{}, nil, ErrRetention
	}
	limit := MaxFrameBodyBytes
	if spec.BodyAction == "keep_client_body" {
		limit = 0
	}
	body, err := readBounded(r, limit)
	if err != nil {
		if limit == 0 && err == ErrOversize {
			err = ErrRetention
		}
		return PipeSpec{}, nil, err
	}
	return spec, body, nil
}

func encodeNDJSON[T any](values []T, validate func(T) error) ([]byte, error) {
	if len(values) < 1 || len(values) > MaxUsageBatchEvents {
		return nil, ErrInvalid
	}
	var out bytes.Buffer
	for _, v := range values {
		data, err := marshalValidated(v, validate, MaxUsageLineBytes)
		if err != nil {
			return nil, err
		}
		if out.Len()+len(data)+1 > MaxUsageBatchBytes {
			return nil, ErrOversize
		}
		out.Write(data)
		out.WriteByte('\n')
	}
	return out.Bytes(), nil
}

func decodeNDJSON[T any](r io.Reader, validate func(T) error) ([]T, error) {
	data, err := readBounded(r, MaxUsageBatchBytes)
	if err != nil {
		return nil, err
	}
	if len(data) == 0 || data[len(data)-1] != '\n' {
		return nil, ErrPartial
	}
	var out []T
	for len(data) > 0 {
		line, remaining, _ := bytes.Cut(data, []byte{'\n'})
		data = remaining
		if len(line) == 0 || len(line) > MaxUsageLineBytes || len(out) >= MaxUsageBatchEvents || bytes.IndexByte(line, '\r') >= 0 {
			return nil, ErrInvalid
		}
		v, err := decodeJSON(line, validate)
		if err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, nil
}

func EncodeUsageBatch(v []PipeUsage) ([]byte, error)    { return encodeNDJSON(v, ValidateUsage) }
func DecodeUsageBatch(r io.Reader) ([]PipeUsage, error) { return decodeNDJSON(r, ValidateUsage) }
func EncodeUsageAcks(v []UsageAck) ([]byte, error)      { return encodeNDJSON(v, ValidateUsageAck) }
func DecodeUsageAcks(r io.Reader) ([]UsageAck, error)   { return decodeNDJSON(r, ValidateUsageAck) }
