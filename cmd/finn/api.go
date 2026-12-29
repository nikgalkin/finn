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
	settings, err := decodeJSONObject(value)
	if err != nil {
		return "", fmt.Errorf("decode settings: %w", err)
	}

	delete(settings, "localAI")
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
	delete(cashFlow, "applyToSnapshot")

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

const databaseHeader = "X-Finn-Database"

// newCORSMiddleware is the outer layer: only a page served from this machine may
// read a response. The loopback check on the API group is what actually blocks a
// foreign origin from driving the endpoints.
func newCORSMiddleware() gin.HandlerFunc {
	corsConfig := cors.DefaultConfig()
	corsConfig.AllowOriginFunc = isLoopbackOrigin
	corsConfig.AllowHeaders = append(corsConfig.AllowHeaders, databaseHeader)
	return cors.New(corsConfig)
}

// requireLocalRequest keeps every endpoint of a group reachable only from this
// machine. The snapshot, settings and flow endpoints all read or write the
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

func setupAPI(r *gin.Engine, db *sql.DB, scope string, requestShutdown func(), runShutdownBackup func() BackupReport) *gin.RouterGroup {
	api := r.Group("/api")
	api.Use(requireLocalRequest("this API is only available locally"))

	// A tab can outlive the server. Older clients may omit the header, so
	// require it on mutations and check it on reads whenever supplied.
	api.Use(func(c *gin.Context) {
		expected := c.GetHeader(databaseHeader)
		if expected == "" {
			switch c.Request.Method {
			case http.MethodGet, http.MethodHead, http.MethodOptions:
				return
			}
			c.AbortWithStatusJSON(http.StatusPreconditionFailed, gin.H{"error": "Missing X-Finn-Database. Reload Finn or get databaseScope from GET /api/settings."})
		} else if expected != scope {
			c.AbortWithStatusJSON(http.StatusPreconditionFailed, gin.H{"error": "The database changed. Reopen the original database and reload this tab."})
		}
	})

	api.GET("/version", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{"version": version})
	})

	setupFlowAPI(api, db)
	setupSnapshotCommentAPI(api, db)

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
		orgs, err := loadDirectory(c.Request.Context(), db)
		if err != nil {
			c.JSON(500, gin.H{"error": err.Error()})
			return
		}
		names := orgs.names()
		rows, err := db.Query("SELECT id, month, data, coalesce(duration_seconds,0) FROM snapshots ORDER BY month DESC")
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
			data, err = snapshotJSON(data, names, false)
			if err != nil {
				c.JSON(500, gin.H{"error": month + ": " + err.Error()})
				return
			}
			snapshots = append(snapshots, gin.H{"id": id, "month": month, "data": data, "duration_seconds": durationSeconds})
		}
		if err := rows.Err(); err != nil {
			c.JSON(500, gin.H{"error": err.Error()})
			return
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
		orgs, err := loadDirectory(c.Request.Context(), db)
		if err != nil {
			c.JSON(500, gin.H{"error": err.Error()})
			return
		}
		expanded, err := snapshotJSON(data, orgs.names(), false)
		if err != nil {
			c.JSON(500, gin.H{"error": month + ": " + err.Error()})
			return
		}
		c.JSON(http.StatusOK, gin.H{"id": id, "month": month, "data": expanded, "duration_seconds": durationSeconds, "revision": snapshotRevision(id, durationSeconds, data)})
	})

	saveSnapshot := func(c *gin.Context) {
		var req struct {
			SnapshotRequest
			ExpectedRevision string `json:"expectedRevision"`
		}
		if err := c.ShouldBindJSON(&req); err != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": err.Error()})
			return
		}
		ctx := c.Request.Context()
		tx, err := db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelSerializable})
		if err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		defer tx.Rollback()
		orgs, err := loadDirectory(ctx, tx)
		if err != nil {
			c.JSON(500, gin.H{"error": err.Error()})
			return
		}
		req.Data, err = snapshotJSON(req.Data, orgs.names(), true)
		if err != nil {
			c.JSON(400, gin.H{"error": err.Error()})
			return
		}
		if origMonth := c.Param("month"); origMonth != "" {
			if req.ExpectedRevision == "" {
				c.JSON(http.StatusBadRequest, gin.H{"error": "A snapshot revision is required."})
				return
			}
			var id int64
			var data string
			var duration int
			err = tx.QueryRowContext(ctx, "SELECT id,data,coalesce(duration_seconds,0) FROM snapshots WHERE month = ?", origMonth).Scan(&id, &data, &duration)
			if errors.Is(err, sql.ErrNoRows) {
				c.JSON(http.StatusConflict, gin.H{"error": "The original snapshot no longer exists. Choose a month and save the draft as a new snapshot.", "code": "snapshot_missing"})
				return
			}
			if err == nil && snapshotRevision(id, duration, data) != req.ExpectedRevision {
				c.JSON(http.StatusConflict, gin.H{"error": "The saved snapshot changed while you were editing. Your draft is still open.", "code": "snapshot_changed"})
				return
			}
			if err == nil {
				_, err = tx.ExecContext(ctx, "UPDATE snapshots SET month=?, data=?, duration_seconds=? WHERE id=?", req.Month, req.Data, max(req.DurationSeconds, 0), id)
			}
		} else {
			_, err = tx.ExecContext(ctx, "INSERT INTO snapshots (month,data,duration_seconds) VALUES (?,?,?)", req.Month, req.Data, max(req.DurationSeconds, 0))
		}
		if errors.Is(err, sqlite3.CONSTRAINT_UNIQUE) {
			c.JSON(http.StatusConflict, gin.H{"error": "A snapshot for the requested month already exists."})
			return
		}
		if err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		if err := tx.Commit(); err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}
		c.JSON(http.StatusOK, gin.H{"status": "ok"})
	}
	api.PUT("/snapshots/:month", saveSnapshot)
	api.POST("/snapshots", saveSnapshot)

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
		// The tools for diagnosing and repairing settings still need a scope.
		fail := func(err error) {
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error(), "databaseScope": scope})
		}
		var value string
		err := db.QueryRow("SELECT value FROM settings WHERE key = 'master_data'").Scan(&value)
		if err != nil {
			if err == sql.ErrNoRows {
				value = `{"autoFetchCurrencies":["USD","EUR","UZS"]}`
			} else {
				fail(err)
				return
			}
		}
		orgs, err := loadDirectory(c.Request.Context(), db)
		if err != nil {
			fail(err)
			return
		}
		value, err = withDirectory(value, orgs)
		if err == nil {
			value, err = settingsWithDefaults(value)
		}
		if err != nil {
			fail(err)
			return
		}
		c.JSON(http.StatusOK, gin.H{"value": value, "directoryRevision": directoryRevision(orgs), "databaseScope": scope})
	})

	api.POST("/settings", func(c *gin.Context) { saveSettings(c, db) })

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
	return api
}
