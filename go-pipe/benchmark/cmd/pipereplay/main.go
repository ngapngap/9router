// Command pipereplay replays local SSE fixtures through the benchmark pipe.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"syscall"
	"time"
	"unicode/utf8"

	pipe "nine-router/go-pipe/benchmark"
)

type config struct {
	mode, input, output, stats, request string
	opts                                pipe.Options
	verified                            verifiedConfig
	worker, splitPID                    bool
}

func parseArgs(args []string, diagnostics io.Writer) (config, error) {
	var c config
	fs := flag.NewFlagSet("pipereplay", flag.ContinueOnError)
	fs.SetOutput(diagnostics)
	fs.StringVar(&c.mode, "mode", "pure", "replay transport: pure or uds")
	fs.StringVar(&c.opts.Route, "route", "", "fixture route: autoclaw-direct or chat-responses (required)")
	fs.StringVar(&c.input, "input", "", "local upstream SSE file (required)")
	fs.StringVar(&c.output, "output", "", "write streamed SSE to this file instead of stdout")
	fs.DurationVar(&c.opts.Coalesce, "coalesce", 0, "coalescing interval (0 disables; e.g. 3ms)")
	fs.StringVar(&c.stats, "stats", "", "write terminal stats separately as JSON")
	fs.StringVar(&c.request, "request", "", "local JSON file for approximate request size and custom tool names only")
	c.verified.flags(fs)
	fs.BoolVar(&c.worker, "worker", false, "run the bounded synthetic replay stdio worker")
	fs.BoolVar(&c.splitPID, "split-pid", false, "run AF_UNIX worker pipeline in a separate fixed-self process")
	if err := fs.Parse(args); err != nil {
		return c, err
	}
	switch c.mode {
	case "pure", "uds":
	default:
		return c, errors.New("-mode must be pure or uds")
	}
	if fs.NArg() != 0 {
		return c, errors.New("positional arguments are not supported")
	}
	if c.opts.Coalesce < 0 || c.opts.Coalesce > pipe.MaxCoalesce {
		return c, fmt.Errorf("-coalesce must be between 0 and %s", pipe.MaxCoalesce)
	}
	if c.splitPID && (!c.worker || c.mode != "uds") {
		return c, errors.New("-split-pid requires -worker -mode uds")
	}
	if c.worker || c.verified.requested() {
		if c.verified.jobSHA != "" && c.opts.Coalesce%time.Microsecond != 0 {
			return c, errors.New("job-bound coalescing must use whole microseconds")
		}
		if c.input != "" || c.output != "" || c.stats != "" || c.request != "" || c.opts.Route != "" {
			return c, errors.New("verified replay takes route and input from its manifest; raw file flags are unavailable")
		}
		if c.worker {
			return c, c.validateWorker()
		}
		return c, c.verified.validate()
	}
	switch c.opts.Route {
	case pipe.RouteAutoClaw, pipe.RouteResponses:
	default:
		return c, errors.New("-route must be autoclaw-direct or chat-responses")
	}
	if c.input == "" {
		return c, errors.New("require -input")
	}
	return c, nil
}

func requestOptions(data []byte, opts *pipe.Options) error {
	var metadata *struct {
		Tools []struct {
			Type string `json:"type"`
			Name string `json:"name"`
		} `json:"tools"`
	}
	if err := json.Unmarshal(data, &metadata); err != nil || metadata == nil {
		// Avoid echoing data from a local fixture in diagnostics.
		return errors.New("request fixture must be a JSON object with valid tool metadata")
	}
	var compact bytes.Buffer
	if err := json.Compact(&compact, data); err != nil {
		return errors.New("request fixture is not valid JSON")
	}
	opts.RequestBytes = len(data)
	// This is JSON.stringify(body).length for canonical fixture JSON. Alternate
	// escaping or numeric spellings can change the baseline's stringify size.
	for b := compact.Bytes(); len(b) > 0; {
		r, n := utf8.DecodeRune(b)
		opts.RequestUTF16Units++
		if r > 0xffff {
			opts.RequestUTF16Units++
		}
		b = b[n:]
	}
	for _, tool := range metadata.Tools {
		if tool.Type == "custom" && tool.Name != "" {
			opts.CustomTools = append(opts.CustomTools, tool.Name)
		}
	}
	return nil
}

// openDest checks the opened file's identity before truncation, including
// aliases through symlinks or hard links. Fixture paths must remain read-only.
func openDest(path string, used *[]os.FileInfo) (*os.File, error) {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE, 0o600)
	if err != nil {
		return nil, err
	}
	info, err := f.Stat()
	if err == nil && !info.Mode().IsRegular() {
		err = errors.New("replay destination must be a regular file")
	}
	if err == nil {
		for _, prior := range *used {
			if os.SameFile(prior, info) {
				err = errors.New("input, request, output, and stats must name distinct files")
				break
			}
		}
	}
	if err != nil {
		_ = f.Close()
		return nil, err
	}
	*used = append(*used, info)
	return f, nil
}

func replay(ctx context.Context, mode string, src io.ReadCloser, dst io.Writer, opts pipe.Options) (pipe.Stats, error) {
	if mode == "uds" {
		return runUDS(ctx, src, dst, opts)
	}
	return pipe.Run(ctx, src, dst, opts)
}

func run(ctx context.Context, c config, stdout *os.File) (err error) {
	if c.verified.requested() {
		return runVerified(ctx, c)
	}
	src, err := os.Open(c.input)
	if err != nil {
		return fmt.Errorf("open SSE input: %w", err)
	}
	ownsSource := true
	defer func() {
		if ownsSource {
			_ = src.Close()
		}
	}()
	inputInfo, err := src.Stat()
	if err != nil {
		return fmt.Errorf("stat SSE input: %w", err)
	}
	used := []os.FileInfo{inputInfo}
	if c.request != "" {
		request, err := os.Open(c.request)
		if err != nil {
			return fmt.Errorf("open request fixture: %w", err)
		}
		info, statErr := request.Stat()
		if statErr != nil {
			_ = request.Close()
			return fmt.Errorf("stat request fixture: %w", statErr)
		}
		used = append(used, info)
		data, readErr := io.ReadAll(request)
		closeErr := request.Close()
		if err := errors.Join(readErr, closeErr); err != nil {
			return fmt.Errorf("read request fixture: %w", err)
		}
		if err := requestOptions(data, &c.opts); err != nil {
			return err
		}
	}

	var destinations []*os.File
	var dst io.Writer = stdout
	if c.output == "" {
		if info, err := stdout.Stat(); err == nil && info.Mode().IsRegular() {
			used = append(used, info)
		}
	} else {
		f, openErr := openDest(c.output, &used)
		if openErr != nil {
			return fmt.Errorf("open SSE output: %w", openErr)
		}
		defer func() { err = errors.Join(err, f.Close()) }()
		destinations = append(destinations, f)
		dst = f
	}
	var statsFile *os.File
	if c.stats != "" {
		statsFile, err = openDest(c.stats, &used)
		if err != nil {
			return fmt.Errorf("open stats output: %w", err)
		}
		defer func() { err = errors.Join(err, statsFile.Close()) }()
		destinations = append(destinations, statsFile)
	}
	for _, f := range destinations {
		if err := f.Truncate(0); err != nil {
			return fmt.Errorf("truncate replay destination: %w", err)
		}
	}

	ownsSource = false
	stats, runErr := replay(ctx, c.mode, src, dst, c.opts)
	if statsFile != nil {
		if err := json.NewEncoder(statsFile).Encode(stats); err != nil {
			return errors.Join(runErr, fmt.Errorf("write terminal stats: %w", err))
		}
	}
	return runErr
}

func main() {
	if len(os.Args) == 2 && os.Args[1] == splitChildArg {
		err := runSplitChild()
		if err != nil {
			fmt.Fprintln(os.Stderr, "pipereplay: split serving process:", err)
			os.Exit(1)
		}
		return
	}
	c, err := parseArgs(os.Args[1:], os.Stderr)
	if errors.Is(err, flag.ErrHelp) {
		return
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "pipereplay:", err)
		os.Exit(2)
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	if c.worker {
		// Closing the dedicated stdio pipes unblocks a stalled controller on
		// signal cancellation. The worker never uses these for diagnostics.
		stopIO := context.AfterFunc(ctx, func() { _ = os.Stdin.Close(); _ = os.Stdout.Close() })
		err = runWorker(ctx, c, os.Stdin, os.Stdout)
		stopIO()
	} else {
		err = run(ctx, c, os.Stdout)
	}
	stop()
	if err != nil {
		fmt.Fprintln(os.Stderr, "pipereplay:", err)
		os.Exit(1)
	}
}
