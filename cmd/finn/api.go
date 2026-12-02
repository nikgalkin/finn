package main

import (
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/gin-contrib/cors"
	"github.com/gin-gonic/gin"
	"github.com/ncruces/go-sqlite3"
)

var (
	defaultFlowCategories = []string{"salary", "other income", "purchase", "flat rent", "loan given", "loan returned"}
	defaultCurrencies     = []string{"RUB", "USD", "EUR", "UZS"}
	defaultBalanceTags    = []string{"deposit", "cash", "stocks", "checking", "debt"}
)

func settingsWithDefaults(value string) (string, error) {
	settings := make(map[string]any)
	if err := json.Unmarshal([]byte(value), &settings); err != nil {
		return "", fmt.Errorf("decode settings: %w", err)
	}

	if currencies, exists := settings["currencies"]; !exists || currencies == nil {
		settings["currencies"] = defaultCurrencies
	}
	if tags, exists := settings["tags"]; !exists || tags == nil {
		settings["tags"] = defaultBalanceTags
	}

	cashFlow, ok := settings["cashFlow"].(map[string]any)
	if !ok {
		cashFlow = make(map[string]any)
		settings["cashFlow"] = cashFlow
	}
	if categories, exists := cashFlow["categories"]; !exists || categories == nil {
		cashFlow["categories"] = defaultFlowCategories
	}
	if _, ok := cashFlow["applyToSnapshot"].(bool); !ok {
		cashFlow["applyToSnapshot"] = true
	}

	normalized, err := json.Marshal(settings)
	if err != nil {
		return "", fmt.Errorf("encode settings: %w", err)
	}
	return string(normalized), nil
}

type SnapshotRequest struct {
	Month           string `json:"month" binding:"required"`
	Data            string `json:"data" binding:"required"`
	DurationSeconds int    `json:"duration_seconds"`
}

func snapshotRevision(id int64, durationSeconds int, data string) string {
	return fmt.Sprintf("%x", sha256.Sum256(fmt.Appendf(nil, "%d:%d:%s", id, durationSeconds, data)))
}

// isLoopbackOrigin reports whether a browser Origin header belongs to this
// machine. It is the CORS gate, so a page on any other origin cannot read a
// response even when the request itself reaches the server.
func isLoopbackOrigin(origin string) bool {
	parsedOrigin, err := url.Parse(origin)
	if err != nil {
		return false
	}

	originHost := strings.ToLower(parsedOrigin.Hostname())
	if originHost == "localhost" {
		return true
	}

	originIP := net.ParseIP(originHost)
	return originIP != nil && originIP.IsLoopback()
}

// isLocalRequest guards endpoints that must never be reachable from another
// origin. Without this check any page open in the browser could drive these
// endpoints against the local server, whatever CORS lets it read back.
func isLocalRequest(r *http.Request) bool {
	remoteHost, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil || !net.ParseIP(remoteHost).IsLoopback() {
		return false
	}

	origin := r.Header.Get("Origin")
	if origin == "" {
		return true
	}

	return isLoopbackOrigin(origin)
}

// newCORSMiddleware is the outer layer: only a page served from this machine may
// read a response. The loopback check on the API group is what actually blocks a
// foreign origin from driving the endpoints.
func newCORSMiddleware() gin.HandlerFunc {
	corsConfig := cors.DefaultConfig()
	corsConfig.AllowOriginFunc = isLoopbackOrigin
	return cors.New(corsConfig)
}

// requireLocalRequest keeps every endpoint of a group reachable only from this
// machine. The snapshot, settings, flow and AI endpoints all read or write the
// user's financial data, so a page on any other origin must not reach them.
func requireLocalRequest(message string) gin.HandlerFunc {
	return func(c *gin.Context) {
		if !isLocalRequest(c.Request) {
			c.AbortWithStatusJSON(http.StatusForbidden, gin.H{"error": message})
			return
		}
		c.Next()
	}
}

func setupAPI(r *gin.Engine, db *sql.DB, requestShutdown func(), runShutdownBackup func() BackupReport) {
	api := r.Group("/api")
	api.Use(requireLocalRequest("this API is only available locally"))

	api.GET("/version", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"version": version})
	})

	setupAIAPI(api, db)
	setupFlowAPI(api, db)
	setupSnapshotCommentAPI(api, db)
	setupSnapshotBalanceAPI(api, db)

	api.POST("/shutdown", func(c *gin.Context) {
		if c.Query("skip_backup") == "true" {
			c.JSON(http.StatusAccepted, gin.H{"status": "shutting_down", "backup": gin.H{"status": "bypassed"}})
			c.Writer.Flush()
			go func() {
				time.Sleep(200 * time.Millisecond)
				requestShutdown()
			}()
			return
		}

		backupReport := runShutdownBackup()
		if backupReport.Status == backupStatusFailed {
			c.JSON(http.StatusServiceUnavailable, gin.H{"status": "backup_failed", "backup": backupReport})
			return
		}

		c.JSON(http.StatusAccepted, gin.H{"status": "shutting_down", "backup": backupReport})
		c.Writer.Flush()

		go func() {
			time.Sleep(200 * time.Millisecond)
			requestShutdown()
		}()
	})

	api.GET("/snapshots", func(c *gin.Context) {
		rows, err := db.Query("SELECT id, month, data, duration_seconds FROM snapshots ORDER BY month DESC")
		if err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		defer rows.Close()

		var snapshots []gin.H
		for rows.Next() {
			var id int
			var month string
			var data string
			var durationSeconds int
			if err := rows.Scan(&id, &month, &data, &durationSeconds); err != nil {
				c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
				return
			}
			snapshots = append(snapshots, gin.H{"id": id, "month": month, "data": data, "duration_seconds": durationSeconds})
		}
		c.JSON(http.StatusOK, snapshots)
	})

	api.GET("/snapshots/:month", func(c *gin.Context) {
		month := c.Param("month")
		var id int64
		var data string
		var durationSeconds int
		err := db.QueryRow("SELECT id, data, coalesce(duration_seconds, 0) FROM snapshots WHERE month = ?", month).Scan(&id, &data, &durationSeconds)
		if err != nil {
			if err == sql.ErrNoRows {
				c.JSON(http.StatusNotFound, gin.H{"error": "not found"})
			} else {
				c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			}
			return
		}
		c.JSON(http.StatusOK, gin.H{"id": id, "month": month, "data": data, "duration_seconds": durationSeconds, "revision": snapshotRevision(id, durationSeconds, data)})
	})

	api.PUT("/snapshots/:month", func(c *gin.Context) {
		origMonth := c.Param("month")
		var req struct {
			SnapshotRequest
			ExpectedRevision string `json:"expectedRevision" binding:"required"`
		}
		if err := c.ShouldBindJSON(&req); err != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
			return
		}

		conflict := func() {
			c.JSON(http.StatusConflict, gin.H{"error": "The saved snapshot changed while you were editing. Your draft is still open.", "code": "snapshot_changed"})
		}
		missing := func() {
			c.JSON(http.StatusConflict, gin.H{"error": "The original snapshot no longer exists. Choose a month and save the draft as a new snapshot.", "code": "snapshot_missing"})
		}
		ctx := c.Request.Context()
		var id int64
		var data string
		var durationSeconds int
		err := db.QueryRowContext(ctx, "SELECT id, data, coalesce(duration_seconds, 0) FROM snapshots WHERE month = ?", origMonth).Scan(&id, &data, &durationSeconds)
		if err == sql.ErrNoRows {
			missing()
			return
		}
		if err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		if req.ExpectedRevision != snapshotRevision(id, durationSeconds, data) {
			conflict()
			return
		}
		err = db.QueryRowContext(ctx, `UPDATE snapshots SET month = ?, data = ?, duration_seconds = ?
			WHERE id = ? AND month = ? AND data = ? AND coalesce(duration_seconds, 0) = ? RETURNING id`,
			req.Month, req.Data, max(req.DurationSeconds, 0), id, origMonth, data, durationSeconds).Scan(&id)
		switch {
		case err == sql.ErrNoRows:
			var exists bool
			err := db.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM snapshots WHERE month = ?)", origMonth).Scan(&exists)
			switch {
			case err != nil:
				c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			case exists:
				conflict()
			default:
				missing()
			}
			return
		case errors.Is(err, sqlite3.CONSTRAINT_UNIQUE):
			c.JSON(http.StatusConflict, gin.H{"error": "A snapshot for the requested month already exists."})
			return
		case err != nil:
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		c.JSON(http.StatusOK, gin.H{"status": "ok"})
	})

	api.POST("/snapshots", func(c *gin.Context) {
		var req SnapshotRequest
		if err := c.ShouldBindJSON(&req); err != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
			return
		}

		_, err := db.ExecContext(c.Request.Context(), "INSERT INTO snapshots (month, data, duration_seconds) VALUES (?, ?, ?)", req.Month, req.Data, max(req.DurationSeconds, 0))
		if errors.Is(err, sqlite3.CONSTRAINT_UNIQUE) {
			c.JSON(http.StatusConflict, gin.H{"error": "snapshot for this month already exists"})
			return
		}
		if err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		c.JSON(http.StatusOK, gin.H{"status": "ok"})
	})

	api.DELETE("/snapshots/:month", func(c *gin.Context) {
		month := c.Param("month")
		_, err := db.Exec("DELETE FROM snapshots WHERE month = ?", month)
		if err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		c.JSON(http.StatusOK, gin.H{"status": "ok"})
	})

	api.GET("/settings", func(c *gin.Context) {
		var value string
		err := db.QueryRow("SELECT value FROM settings WHERE key = 'master_data'").Scan(&value)
		if err != nil {
			if err == sql.ErrNoRows {
				value = `{"organizations":["AlfaBank","KapitalBank","Cash"],
					"autoFetchCurrencies":["USD","EUR","UZS"]}`
			} else {
				c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
				return
			}
		}
		value, err = settingsWithDefaults(value)
		if err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		c.JSON(http.StatusOK, gin.H{"value": value})
	})

	api.POST("/settings", func(c *gin.Context) {
		var req struct {
			Value string `json:"value" binding:"required"`
		}
		if err := c.ShouldBindJSON(&req); err != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
			return
		}
		_, err := db.Exec("INSERT INTO settings (key, value) VALUES ('master_data', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", req.Value)
		if err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		c.JSON(http.StatusOK, gin.H{"status": "ok"})
	})

	api.GET("/rates", func(c *gin.Context) {
		rows, err := db.Query("SELECT month, json_extract(data, '$.rates') as rates FROM snapshots ORDER BY month ASC")
		if err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		defer rows.Close()

		var ratesHistory []gin.H
		for rows.Next() {
			var month string
			var ratesJson string
			if err := rows.Scan(&month, &ratesJson); err != nil {
				continue
			}
			ratesHistory = append(ratesHistory, gin.H{"month": month, "rates": ratesJson})
		}
		c.JSON(http.StatusOK, ratesHistory)
	})
}
