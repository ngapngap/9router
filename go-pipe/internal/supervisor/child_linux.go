//go:build linux

package supervisor

import (
	"bufio"
	"bytes"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
)

const childControlFD = 3

var childEnvironment = map[string]bool{
	"NINEROUTER_IPC_SOCKET": true, "NINEROUTER_IPC_TOKEN": true,
	"NINEROUTER_PEER_TOKEN": true, "NINEROUTER_SUPERVISOR_FD": true,
	"PORT": true, "DATA_DIR": true,
	// HTTP and Next debug channels can expose private headers and raw URLs.
	"DEBUG": true, "NODE_DEBUG": true, "NODE_DEBUG_NATIVE": true,
}

func nodeEnv(socketPath, token, port, dataDir string) []string {
	env := make([]string, 0, len(os.Environ())+len(childEnvironment))
	for _, item := range os.Environ() {
		key, _, _ := strings.Cut(item, "=")
		if !childEnvironment[key] {
			env = append(env, item)
		}
	}
	return append(env, "NINEROUTER_IPC_SOCKET="+socketPath, "NINEROUTER_IPC_TOKEN="+token,
		"NINEROUTER_SUPERVISOR_FD="+strconv.Itoa(childControlFD), "PORT="+port, "DATA_DIR="+dataDir)
}

type child struct {
	cmd                             *exec.Cmd
	intent, badControl, controlDone chan struct{}
	exit                            chan error
	drained                         atomic.Bool
	awaitingDrain                   atomic.Bool
}

func startChild(socketPath, token, port, dataDir string) (*child, error) {
	r, w, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	defer w.Close() // the supervisor must not itself keep the writer open
	cmd := exec.Command("node", "custom-server.js")
	cmd.Dir = "/app"
	cmd.Env = nodeEnv(socketPath, token, port, dataDir)
	cmd.ExtraFiles = []*os.File{w}
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	if err := cmd.Start(); err != nil {
		r.Close()
		return nil, err
	}
	c := &child{cmd: cmd, intent: make(chan struct{}), badControl: make(chan struct{}),
		controlDone: make(chan struct{}), exit: make(chan error, 1)}
	go func() {
		defer r.Close()
		defer close(c.controlDone)
		if err := readChildControl(r, c.intent, &c.drained, &c.awaitingDrain); err != nil {
			close(c.badControl)
		}
	}()
	go func() { c.exit <- cmd.Wait() }() // exactly one waiter reaps Node
	return c, nil
}

func readChildControl(r io.Reader, intent chan struct{}, drained, awaitingDrain *atomic.Bool) error {
	reader := bufio.NewReaderSize(r, 16)
	var requested bool
	for {
		line, err := reader.ReadSlice('\n')
		if err == io.EOF && len(line) == 0 {
			return nil
		}
		if err != nil {
			return fmt.Errorf("invalid supervisor message")
		}
		switch {
		case bytes.Equal(line, []byte("shutdown\n")) && !requested && !drained.Load():
			requested = true
			close(intent)
		case bytes.Equal(line, []byte("drained\n")) && awaitingDrain.Load() && drained.CompareAndSwap(false, true):
		default:
			return fmt.Errorf("invalid supervisor message")
		}
	}
}

func checkSocket(path string) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || info.Mode()&os.ModeType != os.ModeSocket || info.Mode().Perm() != 0600 || stat.Uid != uint32(os.Geteuid()) {
		return fmt.Errorf("private IPC socket ownership or permissions are invalid")
	}
	return nil
}
