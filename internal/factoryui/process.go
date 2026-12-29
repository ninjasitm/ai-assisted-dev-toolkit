package factoryui

// The life of one `factory ui` process. Its parent owns it through two pipes:
// stdout carries one JSON line per link or request, stdin carries "renew",
// "stop" and JSON lines that answer a request. It stops on a signal, on the end
// of stdin and when the parent is gone, and writes no secret anywhere but the
// link lines.

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"syscall"
	"time"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/engine"
)

// autoArchive is replaced by tests.
var autoArchive = engine.AutoArchive

// uiServer is the part of *server the process needs.
type uiServer interface {
	http.Handler
	renew() (string, error)
}

type processLine struct {
	V       int    `json:"v"`
	Type    string `json:"type"`
	URL     string `json:"url,omitempty"`
	Origin  string `json:"origin,omitempty"`
	Token   string `json:"token,omitempty"`
	Code    string `json:"code,omitempty"`
	Message string `json:"message,omitempty"`
	ID      string `json:"id,omitempty"`
	Op      string `json:"op,omitempty"`
	// Topics is what a setup.remove request is about.
	Topics *[]engine.SetupTopicRef `json:"topics,omitempty"` // a pointer keeps lines comparable
	// Mark is what a setup.mark request is about.
	Mark *setupMark `json:"mark,omitempty"`
	// Data is what an exercise request is about.
	Data *json.RawMessage `json:"data,omitempty"`
}

const (
	// requestDeadline bounds reading a request and writing its reply.
	requestDeadline = 15 * time.Second
	drainTimeout    = 500 * time.Millisecond
	parentPoll      = 250 * time.Millisecond

	archiveTimeout = 10 * time.Second
	archiveGrace   = time.Second
)

// Run serves the Factory UI of the checkout at root until told to stop.
func Run(ctx context.Context, root string, launcher bool, in io.Reader, out io.Writer) error {
	return run(ctx, root, launcher, in, out, func(root, main string, launcher bool) (uiServer, error) {
		s, err := newServer(root, main, launcher)
		if err != nil {
			return nil, err
		}
		return s, nil
	})
}

func run(ctx context.Context, root string, launcher bool, in io.Reader, out io.Writer,
	open func(root, main string, launcher bool) (uiServer, error)) error {
	ctx, stop := signal.NotifyContext(ctx, os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
	defer stop()
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	watchParent(ctx, cancel)

	pipe := newParentPipe(out)
	defer close(pipe.closed)
	fail := func(code, message string) error {
		_ = pipe.send(processLine{V: 1, Type: "error", Code: code, Message: message})
		return errors.New(code)
	}
	if !isPipe(in) || !isPipe(out) {
		return fail("unavailable", "Run npx nitm-ai-assisted-dev-toolkit factory ui in a terminal.")
	}
	root, err := filepath.Abs(root)
	if err == nil {
		root, err = filepath.EvalSymlinks(root)
	}
	var mainRoot string
	if err == nil {
		mainRoot, _, err = engine.FactoryRoots(root)
	}
	if err != nil {
		return fail("not_a_repository", "Open a Git checkout.")
	}
	handler, err := open(root, mainRoot, launcher)
	if err != nil {
		return fail("unavailable", "Factory UI could not start.")
	}
	if s, ok := handler.(interface{ useParent(setupParent) }); ok {
		s.useParent(pipe)
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return fail("unavailable", "Factory UI could not open a local port.")
	}
	origin := "http://" + listener.Addr().String()
	srv := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: requestDeadline,
		ReadTimeout:       requestDeadline,
		WriteTimeout:      requestDeadline,
		IdleTimeout:       30 * time.Second,
		MaxHeaderBytes:    maxHeaderBytes, // the server answers a little below this
		ErrorLog:          log.New(io.Discard, "", 0),
	}
	served := make(chan error, 1)
	go func() { served <- srv.Serve(listener) }()
	defer func() {
		drain, done := context.WithTimeout(context.Background(), drainTimeout)
		defer done()
		// Shutdown closes only a listener Serve has already taken up, which a
		// quick stop can overtake.
		_ = listener.Close()
		if srv.Shutdown(drain) != nil {
			_ = srv.Close()
		}
	}()

	announce := func() error {
		secret, err := handler.renew()
		if err != nil {
			return err
		}
		if launcher {
			return pipe.send(processLine{V: 1, Type: "ready", Origin: origin, Token: secret})
		}
		return pipe.send(processLine{V: 1, Type: "link", URL: origin + "/#" + secret})
	}
	if announce() != nil {
		return fail("unavailable", "Factory UI could not start.")
	}
	// Only once the line is out, so it never delays or fails the start. Stopping
	// cancels it, and gives the job in hand a moment to finish.
	archiving, stopArchive := context.WithTimeout(ctx, archiveTimeout)
	archived := make(chan struct{})
	go func() {
		defer close(archived)
		defer func() { _ = recover() }()
		autoArchive(archiving, root, "")
	}()
	defer func() {
		stopArchive()
		select {
		case <-archived:
		case <-time.After(archiveGrace):
		}
	}()
	commands := readCommands(ctx, in, pipe.receive)
	for {
		select {
		case <-ctx.Done():
			return nil
		case <-pipe.broken:
			return errStuck
		case <-served:
			return errors.New("the local server stopped")
		case command, open := <-commands:
			switch {
			case !open || command == "stop":
				return nil
			case command == "renew" && !launcher:
				if announce() != nil {
					return errors.New("a new link could not be made")
				}
			}
		}
	}
}

// readCommands delivers one command at a time and closes at the end of input.
// JSON lines go to receive. A line over the limit, or one receive refuses, ends
// the input too.
func readCommands(ctx context.Context, in io.Reader, receive func([]byte) error) <-chan string {
	commands := make(chan string)
	go func() {
		defer close(commands)
		lines := bufio.NewScanner(in)
		lines.Buffer(nil, maxLine)
		for lines.Scan() {
			if line := lines.Bytes(); len(line) > 0 && line[0] == '{' {
				if receive(line) != nil {
					return
				}
				continue
			}
			select {
			case commands <- lines.Text():
			case <-ctx.Done():
				return
			}
		}
	}()
	return commands
}

// isPipe refuses a terminal, a file or /dev/null as the parent's channel. Node
// makes its pipes from socket pairs on Unix. Readers that are not files are
// in-process callers.
func isPipe(stream any) bool {
	f, ok := stream.(*os.File)
	if !ok {
		return true
	}
	info, err := f.Stat()
	return err == nil && info.Mode()&(fs.ModeNamedPipe|fs.ModeSocket) != 0
}

// watchParent calls gone when the starting process exits, in case something
// else still holds the other end of stdin.
func watchParent(ctx context.Context, gone func()) {
	parent := os.Getppid()
	if runtime.GOOS == "windows" {
		// Windows keeps the old parent number, but can wait on the process.
		if p, err := os.FindProcess(parent); err == nil {
			go func() {
				if _, err := p.Wait(); err == nil {
					gone()
				}
			}()
		}
		return
	}
	go func() {
		tick := time.NewTicker(parentPoll)
		defer tick.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-tick.C:
				if os.Getppid() != parent {
					gone()
					return
				}
			}
		}
	}()
}
