package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/ncruces/go-sqlite3"
)

func replaceSQLiteDatabase(path, source string, flags sqlite3.OpenFlag, beforeReplace func(*sqlite3.Conn) error) error {
	database, err := sqlite3.OpenFlags(path, flags)
	if err != nil {
		return databaseLockError(path, err)
	}
	defer database.Close()
	if err := database.BusyTimeout(time.Second); err != nil {
		return err
	}
	// Exclusive locking mode retains the lock after COMMIT until Close.
	if err := database.Exec("PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT"); err != nil {
		database.Close()
		return databaseLockError(path, err)
	}
	if beforeReplace != nil {
		if err := beforeReplace(database); err != nil {
			return err
		}
	}
	if err := database.Restore("main", source); err != nil {
		return fmt.Errorf("replace data through SQLite: %w", err)
	}
	if err := checkSQLiteIntegrity(database); err != nil {
		return fmt.Errorf("replacement database integrity check: %w", err)
	}
	return database.Close()
}

func checkSQLiteIntegrity(database *sqlite3.Conn) error {
	check, _, err := database.Prepare("PRAGMA integrity_check(1)")
	if err != nil {
		return err
	}
	defer check.Close()
	if !check.Step() {
		if err := check.Err(); err != nil {
			return err
		}
		return errors.New("SQLite returned no integrity result")
	}
	if result := check.ColumnText(0); result != "ok" {
		return fmt.Errorf("SQLite integrity check failed: %s", result)
	}
	if err := database.Exec("SELECT id, month, data FROM snapshots LIMIT 0; SELECT key, value FROM settings LIMIT 0"); err != nil {
		return fmt.Errorf("file does not contain the Finn database schema: %w", err)
	}
	return nil
}

func databaseLockError(path string, err error) error {
	// Direct VFS locks return a private error type with the SQLite message.
	if !errors.Is(err, sqlite3.BUSY) && !errors.Is(err, sqlite3.LOCKED) &&
		err.Error() != sqlite3.BUSY.Error() && err.Error() != sqlite3.LOCKED.Error() {
		return fmt.Errorf("lock database %q: %w", path, err)
	}
	processes := databaseOpenProcesses(path)
	if len(processes) == 0 {
		return fmt.Errorf("database is in use at %q. Close Finn and any MCP sessions or other clients using it, then retry", path)
	}
	return fmt.Errorf("database is in use at %q. Close the processes using it and retry.\nOpen in %s", path, strings.Join(processes, ", "))
}

func databaseOpenProcesses(path string) []string {
	absolutePath, err := filepath.Abs(path)
	if err != nil {
		return nil
	}
	args := []string{"-nP", "-w", "-Fpc0", "--", absolutePath}
	for _, suffix := range []string{"-wal", "-shm", "-journal"} {
		if _, err := os.Stat(absolutePath + suffix); err == nil {
			args = append(args, absolutePath+suffix)
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	// lsof can return nonzero when a sidecar has already closed and still list other files.
	output, _ := exec.CommandContext(ctx, "lsof", args...).Output()
	var processes []string
	var pid string
	for field := range strings.SplitSeq(string(output), "\x00") {
		field = strings.TrimLeft(field, "\n")
		if value, ok := strings.CutPrefix(field, "p"); ok {
			pid = value
		} else if command, ok := strings.CutPrefix(field, "c"); ok && pid != "" {
			processes = append(processes, fmt.Sprintf("%q (PID %s)", command, pid))
		}
	}
	return processes
}
