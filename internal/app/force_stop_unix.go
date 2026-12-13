//go:build linux || darwin

package app

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"syscall"
	"time"

	"tmatrix/internal/config"
)

// ForceStop ends the daemon, its engine and every worker immediately instead
// of draining. It then removes the discovery record and startup lock left by
// the killed processes, so the next start or upgrade sees an idle installation.
// Conversation locks stay in place for startup recovery to resolve.
func ForceStop(ctx context.Context, dir string, output io.Writer) error {
	systemd := runtime.GOOS == "linux" && managedSystemdUnit(dir)
	if systemd {
		// Queue the stop first so Restart=on-failure cannot relaunch the
		// daemon while its processes are being killed.
		if err := systemctl(ctx, "stop", "--no-block", "tmatrix.service"); err != nil {
			return err
		}
	}
	engine := discoveredEngine(dir)
	if engine > 0 {
		killEngineTree(engine)
	}
	if systemd {
		// The unit's cgroup also holds delegated worker cgroups and detached
		// children that were reparented after their engine exited.
		_ = systemctl(ctx, "kill", "--kill-whom=all", "--signal=SIGKILL", "tmatrix.service")
		if err := waitUnitInactive(ctx); err != nil {
			return err
		}
	}
	if runtime.GOOS == "darwin" {
		control := func(args ...string) error { return launchControl(ctx, args...) }
		if loaded, err := launchAgentLoaded(control); err != nil {
			return err
		} else if loaded {
			if err := control("bootout", launchDomain()+"/"+launchAgentLabel); err != nil {
				return err
			}
		}
	}
	if engine > 0 {
		if err := waitProcessExit(ctx, engine); err != nil {
			return err
		}
	}
	if err := removeStaleEngineState(dir); err != nil {
		return err
	}
	fmt.Fprintln(output, "Stopped the TMatrix daemon and all workers. Interrupted tasks resume when the service starts.")
	return nil
}

// managedSystemdUnit reports whether the installed user unit serves dir.
func managedSystemdUnit(dir string) bool {
	home, err := os.UserConfigDir()
	if err != nil {
		return false
	}
	content, err := os.ReadFile(filepath.Join(home, "systemd", "user", "tmatrix.service"))
	quoted, quoteErr := systemdQuote(dir)
	return err == nil && quoteErr == nil && strings.HasPrefix(string(content), "# Managed by tmatrix service install\n") &&
		strings.Contains(string(content), " --config-dir "+quoted+" daemon\n")
}

func systemctl(ctx context.Context, args ...string) error {
	data, err := exec.CommandContext(ctx, "systemctl", append([]string{"--user"}, args...)...).CombinedOutput()
	if err != nil {
		return fmt.Errorf("systemctl %s: %w: %s", strings.Join(args, " "), err, strings.TrimSpace(string(data)))
	}
	return nil
}

func waitUnitInactive(ctx context.Context) error {
	tick := time.NewTicker(100 * time.Millisecond)
	defer tick.Stop()
	for {
		data, err := exec.CommandContext(ctx, "systemctl", "--user", "show", "-p", "ActiveState", "--value", "tmatrix.service").Output()
		if err == nil {
			if state := strings.TrimSpace(string(data)); state == "inactive" || state == "failed" {
				return nil
			}
		}
		select {
		case <-ctx.Done():
			return errors.New("tmatrix.service did not stop; inspect systemctl --user status tmatrix.service")
		case <-tick.C:
		}
	}
}

// discoveredEngine returns the live engine PID from the discovery record, or 0
// when the record is missing, unreadable or names a process that is not an engine.
func discoveredEngine(dir string) int {
	var record struct {
		PID int `json:"pid"`
	}
	data, err := os.ReadFile(config.DiscoveryPath(dir))
	if err != nil || json.Unmarshal(data, &record) != nil || record.PID <= 0 {
		return 0
	}
	if !engineProcessAlive(record.PID) {
		return 0
	}
	return record.PID
}

type processInfo struct {
	ppid, pgid int
	args       string
}

// processTable uses ps so the same code works on Linux and macOS.
func processTable() (map[int]processInfo, error) {
	data, err := exec.Command("ps", "-A", "-o", "pid=", "-o", "ppid=", "-o", "pgid=", "-o", "args=").Output()
	if err != nil {
		return nil, err
	}
	table := map[int]processInfo{}
	for _, line := range strings.Split(string(data), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 3 {
			continue
		}
		pid, pidErr := strconv.Atoi(fields[0])
		ppid, ppidErr := strconv.Atoi(fields[1])
		pgid, pgidErr := strconv.Atoi(fields[2])
		if pidErr != nil || ppidErr != nil || pgidErr != nil {
			continue
		}
		table[pid] = processInfo{ppid: ppid, pgid: pgid, args: strings.Join(fields[3:], " ")}
	}
	return table, nil
}

func isEngineCommand(args string) bool {
	return strings.Contains(args, filepath.Join("dist", "index.js"))
}

func isDaemonCommand(args string) bool {
	return strings.Contains(args, "tmatrix") && strings.HasSuffix(args, " daemon")
}

// engineProcessAlive is true when pid exists and is not provably some other
// program. A reused PID must not keep an exited engine's record alive.
func engineProcessAlive(pid int) bool {
	if !processExists(pid) {
		return false
	}
	table, err := processTable()
	if err != nil {
		return true
	}
	info, ok := table[pid]
	if !ok {
		return processExists(pid)
	}
	return isEngineCommand(info.args)
}

// killEngineTree SIGKILLs the engine, its supervising daemon and every
// descendant. Workers run in their own process groups, so each group is
// killed too. The tree is captured before killing because children are
// reparented as soon as their parent exits.
func killEngineTree(engine int) {
	table, err := processTable()
	if err != nil {
		_ = syscall.Kill(engine, syscall.SIGKILL)
		return
	}
	root := engine
	if parent, ok := table[table[engine].ppid]; ok && isDaemonCommand(parent.args) {
		root = table[engine].ppid
	}
	children := map[int][]int{}
	for pid, info := range table {
		children[info.ppid] = append(children[info.ppid], pid)
	}
	targets := []int{root}
	for i := 0; i < len(targets); i++ {
		targets = append(targets, children[targets[i]]...)
	}
	self := os.Getpid()
	for _, pid := range targets {
		if pid == self || pid <= 1 {
			continue
		}
		// Only kill groups led by a member of the tree, never the caller's group.
		if info := table[pid]; info.pgid == pid && pid != syscall.Getpgrp() {
			_ = syscall.Kill(-pid, syscall.SIGKILL)
		}
		_ = syscall.Kill(pid, syscall.SIGKILL)
	}
}

func waitProcessExit(ctx context.Context, pid int) error {
	tick := time.NewTicker(50 * time.Millisecond)
	defer tick.Stop()
	for processExists(pid) {
		select {
		case <-ctx.Done():
			return fmt.Errorf("engine process %d did not exit", pid)
		case <-tick.C:
		}
	}
	return nil
}

// removeStaleEngineState deletes records that only a live engine may own.
func removeStaleEngineState(dir string) error {
	if discoveredEngine(dir) > 0 {
		return errors.New("an engine is still running; inspect tmatrix status")
	}
	for _, name := range []string{config.DiscoveryPath(dir), filepath.Join(dir, "start.lock")} {
		if err := os.Remove(name); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	return nil
}
