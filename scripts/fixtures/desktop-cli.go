// This executable is only used by isolated Electron tests, never as a daemon.
package main

import (
	"fmt"
	"os"
)

func main() {
	if len(os.Args) > 1 && os.Args[1] == "version" {
		fmt.Println(`{"version":"0.10.0-test"}`)
		return
	}
	fmt.Fprintln(os.Stderr, "Test fixture refuses command")
	os.Exit(1)
}
