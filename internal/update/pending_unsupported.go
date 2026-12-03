//go:build !linux && !darwin

package update

import (
	"context"
	"errors"
)

var errAttemptRunning = errors.New("an update attempt is already running")
var errPendingUnsupported = errors.New("pending updates require Linux or macOS")

func withStateLock(string, func() error) error    { return errPendingUnsupported }
func withAttemptLock(string, func() error) error  { return errPendingUnsupported }
func launchPending(context.Context, string) error { return errPendingUnsupported }
