package main

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"hash"
	"io"
	"log"
	"math"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/ncruces/go-sqlite3"
	"github.com/ncruces/go-sqlite3/vfs"
	"golang.org/x/crypto/argon2"
)

const (
	backupPrefix     = "finn_backup_"
	backupTimeFormat = "2006_01_02_150405"
	backupHashLength = 32
	extEncrypted     = "enc"
	extRaw           = "db"
)

// An encrypted backup starts with a header that carries everything needed to
// derive the key again. The parameters below can change without breaking files
// already written, because every file states the ones it was made with.
const (
	backupMagic         = "FINN"
	backupFormatVersion = 1

	backupKDFRaw         = 0
	backupKDFArgon2id    = 1
	backupKeyLength      = 32
	backupSaltLength     = 16
	backupSaltMaxLength  = 64
	argon2Time           = 3
	argon2MemoryKiB      = 64 * 1024
	argon2Parallelism    = 4
	argon2MaxTime        = 10
	argon2MaxMemoryKiB   = 256 * 1024
	argon2MaxParallelism = 16
	backupHeaderPrefix   = len(backupMagic) + 1 + 1 + 4 + 4 + 1 + 1
)

const (
	backupStatusDisabled = "disabled"
	backupStatusSkipped  = "skipped"
	backupStatusSuccess  = "success"
	backupStatusPartial  = "partial"
	backupStatusFailed   = "failed"
)

var backupJobMutex sync.Mutex

type BackupTargetResult struct {
	Name   string `json:"name"`
	Path   string `json:"path"`
	Status string `json:"status"`
	Error  string `json:"error,omitempty"`
}

type BackupReport struct {
	Status      string               `json:"status"`
	Fingerprint string               `json:"fingerprint,omitempty"`
	Targets     []BackupTargetResult `json:"targets,omitempty"`
	Error       string               `json:"error,omitempty"`
}

func writeFingerprintString(h hash.Hash, value string) {
	var length [8]byte
	binary.BigEndian.PutUint64(length[:], uint64(len(value)))
	_, _ = h.Write(length[:])
	_, _ = h.Write([]byte(value))
}

// databaseFingerprint hashes the logical database state rather than SQLite file
// bytes, which may change because of WAL bookkeeping even when user data does not.
func databaseFingerprint(db *sql.DB) (string, error) {
	h := sha256.New()

	rows, err := db.Query("SELECT id, month, data, duration_seconds FROM snapshots ORDER BY id")
	if err != nil {
		return "", err
	}
	for rows.Next() {
		var id int64
		var month, data string
		var duration sql.NullInt64
		if err := rows.Scan(&id, &month, &data, &duration); err != nil {
			rows.Close()
			return "", err
		}
		_, _ = h.Write([]byte{'S'})
		var number [8]byte
		binary.BigEndian.PutUint64(number[:], uint64(id))
		_, _ = h.Write(number[:])
		writeFingerprintString(h, month)
		writeFingerprintString(h, data)
		if duration.Valid {
			_, _ = h.Write([]byte{1})
			binary.BigEndian.PutUint64(number[:], uint64(duration.Int64))
			_, _ = h.Write(number[:])
		} else {
			_, _ = h.Write([]byte{0})
		}
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return "", err
	}
	rows.Close()

	rows, err = db.Query("SELECT key, value FROM settings ORDER BY key")
	if err != nil {
		return "", err
	}
	for rows.Next() {
		var key, value string
		if err := rows.Scan(&key, &value); err != nil {
			rows.Close()
			return "", err
		}
		_, _ = h.Write([]byte{'C'})
		writeFingerprintString(h, key)
		writeFingerprintString(h, value)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return "", err
	}
	rows.Close()

	rows, err = db.Query(`
		SELECT id, month, entry_type, direction, counterparty, account, tag, currency, amount, tax_rate, category, comment, to_account, to_tag, to_currency, to_amount
		FROM flow_entries
		ORDER BY id
	`)
	if err != nil {
		return "", err
	}
	for rows.Next() {
		var id int64
		var month, entryType, direction, counterparty, account, tag, currency, category, comment, toAccount, toTag, toCurrency string
		var amount, taxRate, toAmount float64
		if err := rows.Scan(&id, &month, &entryType, &direction, &counterparty, &account, &tag, &currency, &amount, &taxRate, &category, &comment, &toAccount, &toTag, &toCurrency, &toAmount); err != nil {
			rows.Close()
			return "", err
		}
		_, _ = h.Write([]byte{'F'})
		var number [8]byte
		binary.BigEndian.PutUint64(number[:], uint64(id))
		_, _ = h.Write(number[:])
		writeFingerprintString(h, month)
		writeFingerprintString(h, entryType)
		writeFingerprintString(h, direction)
		writeFingerprintString(h, counterparty)
		writeFingerprintString(h, account)
		writeFingerprintString(h, tag)
		writeFingerprintString(h, currency)
		binary.BigEndian.PutUint64(number[:], math.Float64bits(amount))
		_, _ = h.Write(number[:])
		binary.BigEndian.PutUint64(number[:], math.Float64bits(taxRate))
		_, _ = h.Write(number[:])
		writeFingerprintString(h, category)
		writeFingerprintString(h, comment)
		writeFingerprintString(h, toAccount)
		writeFingerprintString(h, toTag)
		writeFingerprintString(h, toCurrency)
		binary.BigEndian.PutUint64(number[:], math.Float64bits(toAmount))
		_, _ = h.Write(number[:])
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return "", err
	}
	rows.Close()

	// Older backup filenames used a fingerprint of snapshots, settings and flows.
	var hasMigrations, hasDirectory bool
	var receiptVersion int
	if err := db.QueryRow("SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE name='schema_migrations')").Scan(&hasMigrations); err != nil {
		return "", err
	}
	if hasMigrations {
		err := db.QueryRow(`SELECT coalesce(max(version), 0),
			EXISTS(SELECT 1 FROM schema_migrations WHERE version=9)
			FROM schema_migrations WHERE version IN (7,8)`).Scan(&receiptVersion, &hasDirectory)
		if err != nil {
			return "", err
		}
	}
	if hasDirectory {
		rows, err := db.Query(`SELECT json_array(id,name,country,color,mcp_alias,archived_at,sort_order,extra)
			FROM organizations ORDER BY id`)
		if err != nil {
			return "", err
		}
		defer rows.Close()
		for rows.Next() {
			var data string
			if err := rows.Scan(&data); err != nil {
				return "", err
			}
			_, _ = h.Write([]byte{'O'})
			writeFingerprintString(h, data)
		}
		if err := rows.Err(); err != nil {
			return "", err
		}
	}
	if receiptVersion != 0 {
		query := "SELECT draft_id, 0, result FROM mcp_cash_flow_receipts ORDER BY draft_id"
		if receiptVersion == 7 {
			// Match the fingerprint in backups made before journal-only writes.
			query = "SELECT * FROM mcp_cash_flow_snapshot_transactions ORDER BY 1"
		}
		receipts, err := db.Query(query)
		if err != nil {
			return "", err
		}
		defer receipts.Close()
		for receipts.Next() {
			var id, result string
			var snapshotID int64
			if err := receipts.Scan(&id, &snapshotID, &result); err != nil {
				return "", err
			}
			_, _ = h.Write([]byte{'R'})
			writeFingerprintString(h, id)
			var number [8]byte
			binary.BigEndian.PutUint64(number[:], uint64(snapshotID))
			_, _ = h.Write(number[:])
			writeFingerprintString(h, result)
		}
		if err := receipts.Err(); err != nil {
			return "", err
		}
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func fingerprintFromBackupName(name string) string {
	extension := filepath.Ext(name)
	if extension != "."+extRaw && extension != "."+extEncrypted {
		return ""
	}
	base := strings.TrimSuffix(name, extension)
	separator := strings.LastIndexByte(base, '_')
	if separator < 0 {
		return ""
	}
	fingerprint := base[separator+1:]
	if len(fingerprint) != backupHashLength && len(fingerprint) != sha256.Size*2 {
		return ""
	}
	if _, err := hex.DecodeString(fingerprint); err != nil {
		return ""
	}
	return strings.ToLower(fingerprint)
}

func latestBackupFingerprint(target BackupTarget) (string, error) {
	files, err := os.ReadDir(target.Path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", nil
		}
		return "", fmt.Errorf("failed to read backup directory: %w", err)
	}

	var latestName string
	var latestModTime time.Time
	for _, file := range files {
		if file.IsDir() || !strings.HasPrefix(file.Name(), backupPrefix) {
			continue
		}
		info, err := file.Info()
		if err != nil {
			return "", fmt.Errorf("failed to inspect backup file %q: %w", file.Name(), err)
		}
		if latestName == "" || info.ModTime().After(latestModTime) || (info.ModTime().Equal(latestModTime) && file.Name() > latestName) {
			latestName = file.Name()
			latestModTime = info.ModTime()
		}
	}

	return fingerprintFromBackupName(latestName), nil
}

func compactBackupVersion(value string) string {
	value = strings.TrimSpace(value)
	if strings.HasPrefix(strings.ToLower(value), "v") {
		value = value[1:]
	}
	var label strings.Builder
	lastWasSeparator := false
	for _, character := range value {
		isLetter := character >= 'a' && character <= 'z' || character >= 'A' && character <= 'Z'
		isDigit := character >= '0' && character <= '9'
		if character == '.' {
			continue
		}
		if isLetter || isDigit || character == '-' {
			label.WriteRune(character)
			lastWasSeparator = character == '-'
			continue
		}
		if label.Len() > 0 && !lastWasSeparator {
			label.WriteByte('-')
			lastWasSeparator = true
		}
	}
	compact := strings.Trim(label.String(), "-")
	if compact == "" {
		compact = "dev"
	}
	return "v" + compact
}

func backupFilename(timestamp, fingerprint, extension string, sequence int) string {
	shortFingerprint := fingerprint[:backupHashLength]
	versionLabel := compactBackupVersion(version)
	if sequence == 1 {
		return fmt.Sprintf("%s%s_%s_%s.%s", backupPrefix, timestamp, versionLabel, shortFingerprint, extension)
	}
	return fmt.Sprintf("%s%s_%d_%s_%s.%s", backupPrefix, timestamp, sequence, versionLabel, shortFingerprint, extension)
}

func generateBackupCipherKey() (string, error) {
	key := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, key); err != nil {
		return "", fmt.Errorf("failed to generate random backup key: %w", err)
	}
	return base64.StdEncoding.EncodeToString(key), nil
}

func writeBackupFile(target BackupTarget, timestamp, fingerprint, extension string, data []byte) (string, error) {
	for sequence := 1; ; sequence++ {
		targetFile := filepath.Join(target.Path, backupFilename(timestamp, fingerprint, extension, sequence))
		file, err := os.OpenFile(targetFile, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
		if errors.Is(err, os.ErrExist) {
			continue
		}
		if err != nil {
			return "", err
		}
		if _, err := file.Write(data); err != nil {
			_ = file.Close()
			_ = os.Remove(targetFile)
			return "", err
		}
		if err := file.Close(); err != nil {
			_ = os.Remove(targetFile)
			return "", err
		}
		return targetFile, nil
	}
}

// rawBackupKey reports whether the configured key is a generated 32-byte key.
// Such a key already carries full entropy, so stretching it would only cost
// time. Anything else is treated as a human passphrase.
func rawBackupKey(passphrase string) ([]byte, bool) {
	decoded, err := base64.StdEncoding.DecodeString(strings.TrimSpace(passphrase))
	if err != nil || len(decoded) != backupKeyLength {
		return nil, false
	}
	return decoded, true
}

type backupHeader struct {
	kdf         byte
	time        uint32
	memory      uint32
	parallelism uint8
	salt        []byte
}

func (header backupHeader) bytes() []byte {
	encoded := make([]byte, 0, backupHeaderPrefix+len(header.salt))
	encoded = append(encoded, backupMagic...)
	encoded = append(encoded, backupFormatVersion, header.kdf)
	encoded = binary.BigEndian.AppendUint32(encoded, header.time)
	encoded = binary.BigEndian.AppendUint32(encoded, header.memory)
	encoded = append(encoded, header.parallelism, byte(len(header.salt)))
	return append(encoded, header.salt...)
}

func parseBackupHeader(payload []byte) (backupHeader, []byte, error) {
	if len(payload) < backupHeaderPrefix || string(payload[:len(backupMagic)]) != backupMagic {
		return backupHeader{}, nil, errors.New("this file was not written by this version of Finn; restore it with the version that created it")
	}

	cursor := len(backupMagic)
	if version := payload[cursor]; version != backupFormatVersion {
		return backupHeader{}, nil, fmt.Errorf("unsupported backup format version %d", version)
	}
	cursor++

	header := backupHeader{kdf: payload[cursor]}
	cursor++
	header.time = binary.BigEndian.Uint32(payload[cursor:])
	cursor += 4
	header.memory = binary.BigEndian.Uint32(payload[cursor:])
	cursor += 4
	header.parallelism = payload[cursor]
	cursor++
	saltLength := int(payload[cursor])
	cursor++

	if len(payload) < cursor+saltLength {
		return backupHeader{}, nil, errors.New("backup header is truncated")
	}
	header.salt = payload[cursor : cursor+saltLength]

	return header, payload[cursor+saltLength:], nil
}

func (header backupHeader) validate() error {
	switch header.kdf {
	case backupKDFRaw:
		if header.time != 0 || header.memory != 0 || header.parallelism != 0 || len(header.salt) != 0 {
			return errors.New("backup header carries invalid raw-key parameters")
		}
	case backupKDFArgon2id:
		if header.time == 0 || header.time > argon2MaxTime {
			return fmt.Errorf("backup header carries an unsupported Argon2id time cost %d", header.time)
		}
		if header.parallelism == 0 || header.parallelism > argon2MaxParallelism {
			return fmt.Errorf("backup header carries unsupported Argon2id parallelism %d", header.parallelism)
		}
		minimumMemory := 8 * uint32(header.parallelism)
		if header.memory < minimumMemory || header.memory > argon2MaxMemoryKiB {
			return fmt.Errorf("backup header carries an unsupported Argon2id memory cost %d KiB", header.memory)
		}
		if len(header.salt) < backupSaltLength || len(header.salt) > backupSaltMaxLength {
			return fmt.Errorf("backup header carries an unsupported Argon2id salt length %d", len(header.salt))
		}
	default:
		return fmt.Errorf("unsupported key derivation %d", header.kdf)
	}
	return nil
}

func (header backupHeader) deriveKey(passphrase string) ([]byte, error) {
	if err := header.validate(); err != nil {
		return nil, err
	}

	switch header.kdf {
	case backupKDFRaw:
		key, ok := rawBackupKey(passphrase)
		if !ok {
			return nil, errors.New("this backup was written with a generated key, but the configured backup.cipher_key is not one")
		}
		return key, nil
	case backupKDFArgon2id:
		return argon2.IDKey([]byte(passphrase), header.salt, header.time, header.memory, header.parallelism, backupKeyLength), nil
	}
	panic("validated backup header has an unknown key derivation")
}

func newBackupHeader(passphrase string) (backupHeader, error) {
	if _, ok := rawBackupKey(passphrase); ok {
		return backupHeader{kdf: backupKDFRaw}, nil
	}

	salt := make([]byte, backupSaltLength)
	if _, err := io.ReadFull(rand.Reader, salt); err != nil {
		return backupHeader{}, fmt.Errorf("failed to generate backup salt: %w", err)
	}
	return backupHeader{
		kdf:         backupKDFArgon2id,
		time:        argon2Time,
		memory:      argon2MemoryKiB,
		parallelism: argon2Parallelism,
		salt:        salt,
	}, nil
}

// encryptData seals the bytes with AES-256-GCM. The header is authenticated as
// additional data, so tampering with the salt or the Argon2id parameters fails
// the open instead of silently deriving a different key.
func encryptData(plaintext []byte, passphrase string) ([]byte, error) {
	header, err := newBackupHeader(passphrase)
	if err != nil {
		return nil, err
	}

	key, err := header.deriveKey(passphrase)
	if err != nil {
		return nil, err
	}

	aesGCM, err := newBackupCipher(key)
	if err != nil {
		return nil, err
	}

	nonce := make([]byte, aesGCM.NonceSize())
	if _, err = io.ReadFull(rand.Reader, nonce); err != nil {
		return nil, err
	}

	encodedHeader := header.bytes()
	sealed := aesGCM.Seal(nil, nonce, plaintext, encodedHeader)
	return append(append(encodedHeader, nonce...), sealed...), nil
}

// decryptData unseals the encrypted bytes using AES-256-GCM
func decryptData(payload []byte, passphrase string) ([]byte, error) {
	header, body, err := parseBackupHeader(payload)
	if err != nil {
		return nil, err
	}

	key, err := header.deriveKey(passphrase)
	if err != nil {
		return nil, err
	}

	aesGCM, err := newBackupCipher(key)
	if err != nil {
		return nil, err
	}

	nonceSize := aesGCM.NonceSize()
	if len(body) < nonceSize {
		return nil, fmt.Errorf("ciphertext too short")
	}

	nonce, encryptedPayload := body[:nonceSize], body[nonceSize:]
	plaintext, err := aesGCM.Open(nil, nonce, encryptedPayload, header.bytes())
	if err != nil {
		return nil, fmt.Errorf("decryption failed (bad key or corrupted data)")
	}

	return plaintext, nil
}

func newBackupCipher(key []byte) (cipher.AEAD, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

// rotateBackups keeps only the N newest backups in the specified target directory
func rotateBackups(target BackupTarget) error {
	files, err := os.ReadDir(target.Path)
	if err != nil {
		return fmt.Errorf("failed to read directory: %w", err)
	}

	var backupFiles []os.FileInfo
	for _, f := range files {
		if !f.IsDir() && strings.HasPrefix(f.Name(), backupPrefix) {
			info, err := f.Info()
			if err != nil {
				return fmt.Errorf("failed to inspect backup file %q: %w", f.Name(), err)
			}
			backupFiles = append(backupFiles, info)
		}
	}

	if len(backupFiles) <= target.Retention {
		return nil
	}

	sort.Slice(backupFiles, func(i, j int) bool {
		return backupFiles[i].ModTime().Before(backupFiles[j].ModTime())
	})

	overflowCount := len(backupFiles) - target.Retention
	log.Printf("🧹 Rotation [%s]: Found %d backups (limit is %d). Cleaning up %d oldest file(s)...\n",
		target.Name, len(backupFiles), target.Retention, overflowCount)

	for i := 0; i < overflowCount; i++ {
		fileToDelete := filepath.Join(target.Path, backupFiles[i].Name())
		if err := os.Remove(fileToDelete); err != nil {
			return fmt.Errorf("failed to delete old backup %q: %w", backupFiles[i].Name(), err)
		}
		log.Printf("🗑️  Rotation [%s]: Deleted obsolete backup: %s\n", target.Name, backupFiles[i].Name())
	}

	return nil
}

func verifyBackupFile(path string, expected []byte) error {
	actual, err := os.ReadFile(path)
	if err != nil {
		return fmt.Errorf("failed to read written backup: %w", err)
	}
	if sha256.Sum256(actual) != sha256.Sum256(expected) {
		return fmt.Errorf("written backup contents do not match the source data")
	}
	return nil
}

func finalizeBackupReport(report BackupReport) BackupReport {
	var current, created, warnings, failed int
	for _, target := range report.Targets {
		switch target.Status {
		case "current":
			current++
		case "created":
			created++
		case "created_with_warning":
			created++
			warnings++
		case "failed":
			failed++
		}
	}

	switch {
	case failed > 0 && current+created > 0:
		report.Status = backupStatusPartial
	case failed > 0:
		report.Status = backupStatusFailed
	case warnings > 0:
		report.Status = backupStatusPartial
	case created > 0:
		report.Status = backupStatusSuccess
	default:
		report.Status = backupStatusSkipped
	}
	return report
}

func failPendingTargets(report *BackupReport, message string) {
	for i := range report.Targets {
		if report.Targets[i].Status == "pending" {
			report.Targets[i].Status = "failed"
			report.Targets[i].Error = message
		}
	}
}

// RunBackupJob creates a consistent snapshot only for targets whose latest
// successful backup does not match the current logical database state.
func RunBackupJob(cfg *Config, db *sql.DB) BackupReport {
	backupJobMutex.Lock()
	defer backupJobMutex.Unlock()

	if !cfg.Backup.Enabled {
		return BackupReport{Status: backupStatusDisabled}
	}
	if len(cfg.Backup.Targets) == 0 {
		return BackupReport{Status: backupStatusFailed, Error: "backup is enabled but no targets are configured"}
	}

	fingerprint, err := databaseFingerprint(db)
	if err != nil {
		message := fmt.Sprintf("failed to calculate database fingerprint: %v", err)
		log.Printf("❌ Backup: %s\n", message)
		return BackupReport{Status: backupStatusFailed, Error: message}
	}

	report := BackupReport{
		Fingerprint: fingerprint,
		Targets:     make([]BackupTargetResult, len(cfg.Backup.Targets)),
	}
	pendingCount := 0
	for i, target := range cfg.Backup.Targets {
		status := "pending"
		storedFingerprint, inspectErr := latestBackupFingerprint(target)
		var targetError string
		if inspectErr != nil {
			targetError = fmt.Sprintf("could not inspect existing backups before creating a new one: %v", inspectErr)
			pendingCount++
			log.Printf("⚠️  Backup [Target %s]: Cannot inspect %s; write will still be attempted: %v\n", target.Name, target.Path, inspectErr)
		} else if cfg.Backup.OnlyIfChanged && storedFingerprint != "" && strings.HasPrefix(fingerprint, storedFingerprint) {
			status = "current"
			log.Printf("⏭️  Backup [Target %s]: Database is unchanged; keeping the existing backup.\n", target.Name)
		} else {
			pendingCount++
		}
		report.Targets[i] = BackupTargetResult{Name: target.Name, Path: target.Path, Status: status, Error: targetError}
	}
	if !cfg.Backup.OnlyIfChanged {
		log.Println("ℹ️  Backup: only_if_changed is disabled; creating a new backup regardless of database changes.")
	}
	if pendingCount == 0 {
		return finalizeBackupReport(report)
	}

	tempFile, err := os.CreateTemp("", "finn-backup-*.db")
	if err != nil {
		failPendingTargets(&report, fmt.Sprintf("failed to allocate temporary backup file: %v", err))
		return finalizeBackupReport(report)
	}
	tempPath := tempFile.Name()
	if err := tempFile.Close(); err != nil {
		_ = os.Remove(tempPath)
		failPendingTargets(&report, fmt.Sprintf("failed to prepare temporary backup file: %v", err))
		return finalizeBackupReport(report)
	}
	// VACUUM INTO requires its destination not to exist.
	if err := os.Remove(tempPath); err != nil {
		failPendingTargets(&report, fmt.Sprintf("failed to prepare temporary backup path: %v", err))
		return finalizeBackupReport(report)
	}

	// Run SQLite VACUUM INTO to get a consistent backup snapshot safely
	log.Println("💾 Backup: Running SQLite VACUUM INTO to create consistent snapshot...")
	escapedPath := strings.ReplaceAll(tempPath, "'", "''")
	if _, err := db.Exec(fmt.Sprintf("VACUUM INTO '%s'", escapedPath)); err != nil {
		log.Printf("❌ Backup: SQLite VACUUM INTO failed: %v\n", err)
		failPendingTargets(&report, fmt.Sprintf("SQLite VACUUM INTO failed: %v", err))
		return finalizeBackupReport(report)
	}

	// Clean up temp file after reading
	defer func() {
		if err := os.Remove(tempPath); err != nil && !os.IsNotExist(err) {
			log.Printf("⚠️  Backup: Failed to clean up temporary backup file: %v\n", err)
		}
	}()

	dbBytes, err := os.ReadFile(tempPath)
	if err != nil {
		log.Printf("⚠️  Backup: Failed to read temporary backup file: %v\n", err)
		failPendingTargets(&report, fmt.Sprintf("failed to read temporary backup file: %v", err))
		return finalizeBackupReport(report)
	}

	var finalData []byte
	var extension string

	if cfg.Backup.CipherKey != "" {
		log.Println("🔒 Backup: Encrypting dataset with authenticated AES-256-GCM...")
		encrypted, err := encryptData(dbBytes, cfg.Backup.CipherKey)
		if err != nil {
			log.Printf("⚠️  Backup: Encryption failed: %v\n", err)
			failPendingTargets(&report, fmt.Sprintf("encryption failed: %v", err))
			return finalizeBackupReport(report)
		}
		finalData = encrypted
		extension = extEncrypted
	} else {
		log.Println("⚠️  Backup: Running without encryption (unsecured payload).")
		finalData = dbBytes
		extension = extRaw
	}

	timestamp := time.Now().Format(backupTimeFormat)
	for i, target := range cfg.Backup.Targets {
		if report.Targets[i].Status != "pending" {
			continue
		}
		var warnings []string
		if report.Targets[i].Error != "" {
			warnings = append(warnings, report.Targets[i].Error)
		}
		if err := os.MkdirAll(target.Path, 0755); err != nil {
			log.Printf("⚠️  Backup [Target %s]: Directory creation skipped at %s: %v\n", target.Name, target.Path, err)
			report.Targets[i].Status = "failed"
			report.Targets[i].Error = strings.Join(append(warnings, fmt.Sprintf("failed to create backup directory: %v", err)), "; ")
			continue
		}

		targetFile, err := writeBackupFile(target, timestamp, fingerprint, extension, finalData)
		if err != nil {
			log.Printf("❌ Backup [Target %s]: File write failed at %s: %v\n", target.Name, target.Path, err)
			report.Targets[i].Status = "failed"
			report.Targets[i].Error = strings.Join(append(warnings, fmt.Sprintf("failed to write backup file: %v", err)), "; ")
			continue
		}
		if err := verifyBackupFile(targetFile, finalData); err != nil {
			log.Printf("⚠️  Backup [Target %s]: Read-back verification failed at %s: %v\n", target.Name, targetFile, err)
			warnings = append(warnings, fmt.Sprintf("backup was written but read-back verification failed: %v", err))
		}
		if err := rotateBackups(target); err != nil {
			log.Printf("⚠️  Rotation [%s]: %v\n", target.Name, err)
			warnings = append(warnings, fmt.Sprintf("old backups may not be cleaned up: %v", err))
		}
		if len(warnings) > 0 {
			log.Printf("⚠️  Backup [Target %s]: Saved to %s with warnings\n", target.Name, targetFile)
			report.Targets[i].Status = "created_with_warning"
			report.Targets[i].Error = strings.Join(warnings, "; ")
			continue
		}
		log.Printf("✅ Backup [Target %s]: Saved and verified at %s\n", target.Name, targetFile)
		report.Targets[i].Status = "created"
	}

	return finalizeBackupReport(report)
}

func RunRestoreJob(cfg *Config, backupFilePath string) error {
	log.Printf("📥 Restore: Initializing recovery from %s...\n", backupFilePath)

	payload, err := os.ReadFile(backupFilePath)
	if err != nil {
		return fmt.Errorf("read backup: %w", err)
	}
	if strings.EqualFold(filepath.Ext(backupFilePath), "."+extEncrypted) {
		if cfg.Backup.CipherKey == "" {
			return errors.New("the backup is encrypted but no cipher key is configured")
		}
		log.Println("🔓 Restore: Decrypting dataset via AES-256-GCM...")
		payload, err = decryptData(payload, cfg.Backup.CipherKey)
		if err != nil {
			return fmt.Errorf("decrypt backup: %w", err)
		}
	}

	staged, err := os.CreateTemp("", "finn-restore-*.db")
	if err != nil {
		return fmt.Errorf("stage backup: %w", err)
	}
	defer os.Remove(staged.Name())
	_, writeErr := staged.Write(payload)
	if err := errors.Join(writeErr, staged.Close()); err != nil {
		return fmt.Errorf("stage backup: %w", err)
	}
	source, err := sqlite3.OpenFlags(staged.Name(), sqlite3.OPEN_READWRITE)
	if err != nil {
		return fmt.Errorf("open staged backup: %w", err)
	}
	if err := checkSQLiteIntegrity(source); err != nil {
		return fmt.Errorf("backup integrity check: %w", errors.Join(err, source.Close()))
	}
	// A restore can rewind organization IDs. Give only the staged copy a
	// new identity so old browser drafts cannot attach to unrelated rows.
	idErr := source.Exec(insertDatabaseIDSQL + " ON CONFLICT(key) DO UPDATE SET value=excluded.value")
	if err := errors.Join(idErr, source.Close()); err != nil {
		return fmt.Errorf("set restored database ID: %w", err)
	}

	dbPath := resolveDatabasePath(cfg.Database.Filename)
	_, statErr := os.Stat(dbPath)
	if statErr != nil && !errors.Is(statErr, os.ErrNotExist) {
		return fmt.Errorf("inspect current database: %w", statErr)
	}
	beforeReplace := func(database *sqlite3.Conn) error {
		if errors.Is(statErr, os.ErrNotExist) {
			return nil
		}
		path, err := saveSQLiteCopy(database, dbPath, ".bak_"+time.Now().Format("2006_01_02_150405")+"_")
		if err != nil {
			return fmt.Errorf("save the pre-restore database: %w", err)
		}
		log.Printf("💾 Restore: Saved emergency pre-restore database at %s\n", path)
		return nil
	}
	err = replaceSQLiteDatabase(dbPath, staged.Name(), sqlite3.OPEN_READWRITE|sqlite3.OPEN_CREATE|sqlite3.OPEN_URI, beforeReplace)
	if errors.Is(err, sqlite3.NOTADB) || errors.Is(err, sqlite3.CORRUPT) {
		verified, readErr := os.ReadFile(staged.Name())
		if readErr != nil {
			return fmt.Errorf("read staged backup: %w", readErr)
		}
		err = restoreDamagedDatabase(dbPath, verified)
	}
	if err != nil {
		return fmt.Errorf("restore backup: %w", err)
	}

	log.Println("✅ Restore: Database successfully recovered! You can now start the application normally.")
	return nil
}

// A damaged header can prevent BEGIN EXCLUSIVE. Take the same SQLite file
// locks via its VFS before preserving the unreadable files and installing
// the already verified backup. Keep the inode so idle handles see the restore.
func restoreDamagedDatabase(path string, verified []byte) (restoreErr error) {
	db, err := sqlite3.OpenFlags(path, sqlite3.OPEN_READWRITE)
	if err != nil {
		return err
	}
	defer db.Close()
	handle, err := db.FileControl("main", sqlite3.FCNTL_FILE_POINTER)
	if err != nil {
		return err
	}
	file, ok := handle.(vfs.File)
	if !ok {
		return errors.New("cannot lock the damaged SQLite file")
	}
	if err := file.Lock(vfs.LOCK_SHARED); err != nil {
		return databaseLockError(path, err)
	}
	defer file.Unlock(vfs.LOCK_NONE)
	if err := file.Lock(vfs.LOCK_EXCLUSIVE); err != nil {
		return databaseLockError(path, err)
	}
	size, err := file.Size()
	if err != nil {
		return err
	}
	dir, err := os.MkdirTemp(filepath.Dir(path), filepath.Base(path)+".bak_damaged_")
	if err != nil {
		return err
	}
	original := filepath.Join(dir, filepath.Base(path))
	copyFile, err := os.OpenFile(original, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
	if err != nil {
		return err
	}
	defer copyFile.Close()
	if _, err := io.CopyN(copyFile, io.NewSectionReader(file, 0, size), size); err != nil {
		return err
	}
	if err := copyFile.Sync(); err != nil {
		return err
	}
	log.Printf("Restore: preserving damaged database files in %s", dir)
	var moved []string
	var replacing bool
	defer func() {
		if restoreErr == nil {
			return
		}
		if replacing {
			_, err := io.CopyN(io.NewOffsetWriter(file, 0), io.NewSectionReader(copyFile, 0, size), size)
			restoreErr = errors.Join(restoreErr, err, file.Truncate(size), file.Sync(vfs.SYNC_FULL))
		}
		for _, suffix := range moved {
			restoreErr = errors.Join(restoreErr, os.Rename(original+suffix, path+suffix))
		}
		restoreErr = fmt.Errorf("restore damaged file (original in %s): %w", dir, restoreErr)
	}()
	for _, suffix := range []string{"-journal", "-wal", "-shm"} {
		err := os.Rename(path+suffix, original+suffix)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return err
		}
		moved = append(moved, suffix)
	}
	replacing = true
	if _, err := file.WriteAt(verified, 0); err != nil {
		return err
	}
	if err := file.Truncate(int64(len(verified))); err != nil {
		return err
	}
	return file.Sync(vfs.SYNC_FULL)
}

func saveSQLiteCopy(database *sqlite3.Conn, path, suffix string) (string, error) {
	file, err := os.CreateTemp(filepath.Dir(path), filepath.Base(path)+suffix)
	if err != nil {
		return "", err
	}
	if err = file.Close(); err == nil {
		err = database.Backup("main", file.Name())
	}
	if err != nil {
		os.Remove(file.Name())
		return "", err
	}
	return file.Name(), nil
}

// StartBackupScheduler handles the async ticking routine
func StartBackupScheduler(cfg *Config, db *sql.DB) {
	if !cfg.Backup.Enabled || cfg.Backup.IntervalHours <= 0 {
		return
	}

	ticker := time.NewTicker(time.Duration(cfg.Backup.IntervalHours) * time.Hour)
	go func() {
		for range ticker.C {
			log.Println("⏰ Backup: Scheduled trigger initialized.")
			RunBackupJob(cfg, db)
		}
	}()
	log.Printf("ℹ️  Backup: Background scheduler armed. Interval: every %d hours.\n", cfg.Backup.IntervalHours)
}
