// Command nitm is the standalone workflow engine. It has no ambient grants.
package main

import (
	"context"
	"fmt"
	"io"
	"os"
	"slices"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/engine"
	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/factoryui"
)

func main() {
	args := os.Args[1:]
	// The local UI is a server, not a command with one result, so it never
	// reaches engine.Run.
	if len(args) >= 2 && args[0] == "factory" && args[1] == "ui" {
		os.Exit(factoryUI(context.Background(), args[2:], os.Stdin, os.Stdout, os.Stderr))
	}
	os.Exit(int(engine.Run(context.Background(), args, os.Stdin, os.Stdout)))
}

func factoryUI(ctx context.Context, args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	launcher := slices.Equal(args, []string{"--launcher"})
	if !launcher && len(args) != 0 {
		fmt.Fprintln(stderr, "usage: nitm factory ui [--launcher]")
		return 1
	}
	cwd, err := os.Getwd()
	if err != nil {
		cwd = "" // reported as no checkout
	}
	if factoryui.Run(ctx, cwd, launcher, stdin, stdout) != nil {
		return 1
	}
	return 0
}
