package main

import (
	"bytes"
	"log"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func useTestHome(t *testing.T) string {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	return home
}

func writeTestConfig(t *testing.T, body string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "custom.yml")
	if err := os.WriteFile(path, []byte(body), 0600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestLoadConfigReadsAnExplicitPath(t *testing.T) {
	t.Setenv("FINN_BACKUP_CIPHER_KEY", "")
	path := writeTestConfig(t, `
app:
  port: 9123
  open_browser: false
database:
  filename: custom.db
backup:
  enabled: true
  cipher_key: "from the explicit file"
  targets:
    - name: local
      path: /tmp/finn-test-backups
`)

	cfg := LoadConfig(path)

	if cfg.App.Port != 9123 {
		t.Fatalf("port = %d, want 9123", cfg.App.Port)
	}
	if cfg.App.OpenBrowser {
		t.Fatal("open_browser = true, want false")
	}
	if cfg.Database.Filename != "custom.db" {
		t.Fatalf("database filename = %q, want custom.db", cfg.Database.Filename)
	}
	if cfg.Backup.CipherKey != "from the explicit file" {
		t.Fatal("cipher key does not match the value from the explicit file")
	}
	if len(cfg.Backup.Targets) != 1 || cfg.Backup.Targets[0].Retention != 10 {
		t.Fatalf("targets = %+v, want one target with the default retention", cfg.Backup.Targets)
	}
}

func TestLoadConfigAppliesDefaultsToAnExplicitPath(t *testing.T) {
	cfg := LoadConfig(writeTestConfig(t, "app:\n  port: 9124\n"))

	if cfg.App.Port != 9124 {
		t.Fatalf("port = %d, want 9124", cfg.App.Port)
	}
	if !cfg.App.OpenBrowser {
		t.Fatal("open_browser = false, want the default true")
	}
	if cfg.Database.Filename != "finn.db" {
		t.Fatalf("database filename = %q, want the default finn.db", cfg.Database.Filename)
	}
	if cfg.Backup.IntervalHours != 12 {
		t.Fatalf("interval hours = %d, want the default 12", cfg.Backup.IntervalHours)
	}
	if cfg.Backup.Enabled {
		t.Fatal("backup enabled = true, want the default false")
	}
}

func TestLoadConfigMCPAccountNameAnonymization(t *testing.T) {
	for _, tc := range []struct {
		name, yaml, env, legacyEnv string
		want                       bool
	}{
		{"default", "{}", "", "", false},
		{"config", "anonymize_account_names: true", "", "", true},
		{"environment alone", "{}", "true", "", false},
		{"environment cannot enable", "anonymize_account_names: false", "true", "true", false},
		{"environment cannot disable", "anonymize_account_names: true", "false", "false", true},
		{"original config", "account_aliases: true", "", "", true},
		{"original environment", "{}", "", "true", false},
		{"original config ignores environment", "account_aliases: true", "", "false", true},
		{"original config still enabled", "anonymize_account_names: false\n  account_aliases: true", "", "", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("FINN_MCP_ANONYMIZE_ACCOUNT_NAMES", tc.env)
			t.Setenv("FINN_MCP_ACCOUNT_ALIASES", tc.legacyEnv)
			cfg, err := loadConfig(writeTestConfig(t, "mcp:\n  "+tc.yaml+"\n"), true)
			if err != nil {
				t.Fatal(err)
			}
			if cfg.MCP.AnonymizeAccountNames != tc.want {
				t.Fatalf("anonymize_account_names = %t, want %t", cfg.MCP.AnonymizeAccountNames, tc.want)
			}
		})
	}
}

func TestLoadConfigExpandsHomeInTargetPaths(t *testing.T) {
	t.Setenv("HOME", "/tmp/finn-home")
	cfg := LoadConfig(writeTestConfig(t, `
backup:
  targets:
    - name: local
      path: $HOME/backups
      retention: 3
`))

	if len(cfg.Backup.Targets) != 1 {
		t.Fatalf("targets = %+v, want one", cfg.Backup.Targets)
	}
	if cfg.Backup.Targets[0].Path != "/tmp/finn-home/backups" {
		t.Fatalf("target path = %q, want the expanded home path", cfg.Backup.Targets[0].Path)
	}
	if cfg.Backup.Targets[0].Retention != 3 {
		t.Fatalf("retention = %d, want the configured 3", cfg.Backup.Targets[0].Retention)
	}
}

func TestLoadConfigPrefersEnvironmentCipherKey(t *testing.T) {
	t.Chdir(useTestHome(t))
	const key = "key from the environment"
	t.Setenv("FINN_BACKUP_CIPHER_KEY", key)

	for _, tc := range []struct{ name, path string }{
		{"no config", ""},
		{"no key", writeTestConfig(t, "backup:\n  enabled: true\n")},
		{"overrides file", writeTestConfig(t, "backup:\n  enabled: true\n  cipher_key: from-file\n")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if LoadConfig(tc.path).Backup.CipherKey != key {
				t.Fatal("cipher key does not match FINN_BACKUP_CIPHER_KEY")
			}
		})
	}
}

func TestLoadConfigPrefersTheExplicitPathOverTheEnvironmentHome(t *testing.T) {
	home := useTestHome(t)
	if err := os.MkdirAll(filepath.Join(home, ".finn"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".finn", "config.yml"), []byte("app:\n  port: 7000\n"), 0600); err != nil {
		t.Fatal(err)
	}

	cfg := LoadConfig(writeTestConfig(t, "app:\n  port: 9125\n"))

	if cfg.App.Port != 9125 {
		t.Fatalf("port = %d, want the explicit file to win over ~/.finn/config.yml", cfg.App.Port)
	}
}

func TestMCPConfigFailsClosed(t *testing.T) {
	t.Chdir(useTestHome(t))
	if cfg, err := loadConfig("", true); err != nil || cfg.MCP.AnonymizeAccountNames {
		t.Fatalf("unexpected defaults without a file: %v", err)
	}
	for _, body := range []string{
		"mcp: [",
		"mcp: true",
		"mcp:\n  anonymize_acount_names: true",
		"mcp:\n  anonymize_account_names: null",
		"mcp:\n  account_aliases: typo",
	} {
		if err := os.WriteFile("config.yaml", []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := loadConfig("", true); err == nil {
			t.Errorf("accepted broken configuration %q", body)
		}
	}
}

func TestMCPStartupDoesNotLogPrivatePaths(t *testing.T) {
	private := t.TempDir()
	path := writeTestConfig(t, "mcp:\n  anonymize_account_names: true\ndatabase:\n  filename: "+filepath.Join(private, "missing.db")+"\n")
	var logs bytes.Buffer
	old := log.Writer()
	log.SetOutput(&logs)
	defer log.SetOutput(old)
	t.Setenv("FINN_DATABASE_FILENAME", "")
	_, err := executeCLI(t, "mcp", "--config", path)
	if err == nil || strings.Contains(err.Error(), private) || strings.Contains(logs.String(), path) {
		t.Fatalf("expected a path-free startup error: %v, logs: %s", err, logs.String())
	}
}
