//go:build linux || darwin

package app

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"tmatrix/internal/backend"
	"tmatrix/internal/config"
)

// fakeEngineScript serves a busy snapshot and runs one detached "worker" in its
// own process group, as the runtime adapters do.
const fakeEngineScript = `
const http = require("node:http");
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const [discovery, workerFile] = process.argv.slice(2);
const worker = spawn("sleep", ["300"], { detached: true, stdio: "ignore" });
fs.writeFileSync(workerFile, String(worker.pid));
const server = http.createServer((req, res) => {
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({ version: 1, max_workers: 2, running_workers: 1 }));
});
server.listen(0, "127.0.0.1", () => {
  const url = "http://127.0.0.1:" + server.address().port;
  fs.writeFileSync(discovery, JSON.stringify({ version: 1, url, token: "fictional-force-stop-token", pid: process.pid }), { mode: 0o600 });
});
`

func TestForceStopKillsBusyEngineAndWorkers(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node unavailable")
	}
	if _, err := exec.LookPath("sleep"); err != nil {
		t.Skip("sleep unavailable")
	}
	dir := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", t.TempDir()) // no managed systemd unit for dir
	engine := filepath.Join(t.TempDir(), "engine", "dist", "index.js")
	if err := os.MkdirAll(filepath.Dir(engine), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(engine, []byte(fakeEngineScript), 0600); err != nil {
		t.Fatal(err)
	}
	workerFile := filepath.Join(dir, "worker.pid")
	cmd := exec.Command(node, engine, config.DiscoveryPath(dir), workerFile)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	exited := make(chan struct{})
	go func() { _ = cmd.Wait(); close(exited) }()
	t.Cleanup(func() { _ = cmd.Process.Kill(); <-exited })

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	var worker int
	for {
		if err := CheckUpgradeIdle(ctx, dir); errors.Is(err, backend.ErrUpgradeBusy) {
			data, _ := os.ReadFile(workerFile)
			if worker, _ = strconv.Atoi(strings.TrimSpace(string(data))); worker > 0 {
				break
			}
		}
		select {
		case <-ctx.Done():
			t.Fatal("fake engine did not become busy")
		case <-time.After(50 * time.Millisecond):
		}
	}
	t.Cleanup(func() { _ = killGroup(worker) })
	if err := os.WriteFile(filepath.Join(dir, "start.lock"), nil, 0600); err != nil {
		t.Fatal(err)
	}

	if err := ForceStop(ctx, dir, io.Discard); err != nil {
		t.Fatal(err)
	}
	select {
	case <-exited:
	case <-ctx.Done():
		t.Fatal("engine survived force stop")
	}
	for processAlive(worker) {
		select {
		case <-ctx.Done():
			t.Fatal("detached worker survived force stop")
		case <-time.After(50 * time.Millisecond):
		}
	}
	for _, name := range []string{config.DiscoveryPath(dir), filepath.Join(dir, "start.lock")} {
		if _, err := os.Lstat(name); !os.IsNotExist(err) {
			t.Fatalf("%s retained after force stop", filepath.Base(name))
		}
	}
	if err := CheckUpgradeIdle(ctx, dir); err != nil {
		t.Fatalf("update still blocked after force stop: %v", err)
	}
}

func TestUpgradeIgnoresStaleDiscoveryRecords(t *testing.T) {
	sleep, err := exec.LookPath("sleep")
	if err != nil {
		t.Skip("sleep unavailable")
	}
	// A crashed engine leaves its record and a dead bridge port behind.
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	deadURL := "http://" + listener.Addr().String()
	listener.Close()
	reused := exec.Command(sleep, "60")
	if err := reused.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = reused.Process.Kill(); _ = reused.Wait() }()
	exited := exec.Command(sleep, "0")
	if err := exited.Run(); err != nil {
		t.Fatal(err)
	}
	for name, pid := range map[string]int{"dead PID": exited.Process.Pid, "PID reused by another program": reused.Process.Pid} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			data, _ := json.Marshal(map[string]any{"version": 1, "pid": pid, "url": deadURL, "token": "fictional-stale-bridge-token"})
			if err := os.WriteFile(config.DiscoveryPath(dir), data, 0600); err != nil {
				t.Fatal(err)
			}
			if err := CheckUpgradeIdle(context.Background(), dir); err != nil {
				t.Fatalf("stale record blocked the update: %v", err)
			}
		})
	}
}

func processAlive(pid int) bool {
	// ps omits reaped processes and marks zombies, which can no longer run.
	out, err := exec.Command("ps", "-o", "stat=", "-p", strconv.Itoa(pid)).Output()
	return err == nil && !strings.HasPrefix(strings.TrimSpace(string(out)), "Z")
}

func killGroup(pid int) error {
	if pid <= 0 {
		return nil
	}
	p, err := os.FindProcess(-pid)
	if err != nil {
		return err
	}
	return p.Kill()
}
