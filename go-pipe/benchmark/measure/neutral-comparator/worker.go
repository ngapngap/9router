// Offline fixture worker and stdio bridge, Linux only. No TCP or provider code.
package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

type item struct {
	Text  string `json:"text"`
	Units int    `json:"units"`
}
type input struct {
	ID    string `json:"id"`
	Items []item `json:"items"`
}

func emit(conn net.Conn) error {
	scanner := bufio.NewScanner(conn)
	scanner.Buffer(make([]byte, 4096), 4096)
	enc := json.NewEncoder(conn)
	for {
		if err := conn.SetReadDeadline(time.Now().Add(15 * time.Second)); err != nil {
			return err
		}
		if !scanner.Scan() {
			break
		}
		if err := conn.SetWriteDeadline(time.Now().Add(5 * time.Second)); err != nil {
			return err
		}
		var req input
		dec := json.NewDecoder(strings.NewReader(scanner.Text()))
		dec.DisallowUnknownFields()
		if dec.Decode(&req) != nil || dec.Decode(new(any)) != io.EOF || len(req.ID) == 0 || len(req.ID) > 64 || len(req.Items) == 0 || len(req.Items) > 16 {
			return errors.New("invalid fixture input")
		}
		total := 0
		for _, item := range req.Items {
			if len(item.Text) == 0 || len(item.Text) > 128 || item.Units < 1 || item.Units > 100 {
				return errors.New("invalid fixture item")
			}
			total += item.Units
			if err := enc.Encode(struct {
				ID   string `json:"id"`
				Kind string `json:"kind"`
				Text string `json:"text"`
			}{req.ID, "item", item.Text}); err != nil {
				return err
			}
		}
		if err := enc.Encode(struct {
			ID    string `json:"id"`
			Kind  string `json:"kind"`
			Units int    `json:"units"`
		}{req.ID, "usage", total}); err != nil {
			return err
		}
	}
	return scanner.Err()
}

func serve(path string) error {
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		return err
	}
	defer listener.Close()
	if err := os.Chmod(path, 0600); err != nil {
		return err
	}
	if err := listener.SetDeadline(time.Now().Add(5 * time.Second)); err != nil {
		return err
	}
	if _, err := fmt.Fprintln(os.Stdout, "ready"); err != nil {
		return err
	}
	conn, err := listener.AcceptUnix()
	if err != nil {
		return err
	}
	defer conn.Close()
	return emit(conn)
}

func bridge() error {
	dir, err := os.MkdirTemp("", "fixture-uds-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(dir)
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	path := filepath.Join(dir, "worker.sock")
	cmd := exec.Command(exe, "worker", path)
	cmd.Stderr = os.Stderr
	out, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	waited := false
	defer func() {
		if !waited {
			_ = cmd.Process.Kill()
			_ = cmd.Wait()
		}
	}()
	if line, err := bufio.NewReader(io.LimitReader(out, 16)).ReadString('\n'); err != nil || line != "ready\n" {
		return errors.New("fixture worker did not become ready")
	}
	c, err := net.DialTimeout("unix", path, 5*time.Second)
	if err != nil {
		return err
	}
	conn := c.(*net.UnixConn)
	defer conn.Close()
	if _, err := fmt.Fprintln(os.Stdout, "ready"); err != nil {
		return err
	}
	copied := make(chan error, 1)
	go func() {
		_, err := io.Copy(conn, os.Stdin)
		copied <- errors.Join(err, conn.CloseWrite())
	}()
	_, err = io.Copy(os.Stdout, conn)
	if err != nil {
		return err
	}
	if waitErr := cmd.Wait(); waitErr != nil {
		waited = true
		return waitErr
	}
	waited = true
	select {
	case writeErr := <-copied:
		return writeErr
	case <-time.After(time.Second):
		return errors.New("fixture socket closed before stdin")
	}
}

func main() {
	var err error
	switch {
	case len(os.Args) == 2 && os.Args[1] == "bridge":
		err = bridge()
	case len(os.Args) == 3 && os.Args[1] == "worker":
		err = serve(os.Args[2])
	default:
		err = errors.New("fixture bridge invocation required")
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
