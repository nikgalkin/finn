package main

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/gin-gonic/gin"
)

type snapshotBalanceAmount struct {
	OrganizationIndex *int     `json:"organizationIndex" binding:"required,gte=0"`
	BalanceIndex      *int     `json:"balanceIndex" binding:"required,gte=0"`
	Amount            *float64 `json:"amount" binding:"required"`
}

func setupSnapshotBalanceAPI(api *gin.RouterGroup, db *sql.DB) {
	api.PATCH("/snapshots/:month/balances", func(c *gin.Context) {
		var req struct {
			SnapshotID   int64                   `json:"snapshotID" binding:"required,gt=0"`
			ExpectedData string                  `json:"expectedData" binding:"required"`
			Amounts      []snapshotBalanceAmount `json:"amounts" binding:"required,min=1,dive"`
		}
		if err := c.ShouldBindJSON(&req); err != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid snapshot balance changes."})
			return
		}

		// Keep unrelated numeric values exactly as stored in the snapshot.
		decoder := json.NewDecoder(strings.NewReader(req.ExpectedData))
		decoder.UseNumber()
		var snapshot map[string]any
		if err := decoder.Decode(&snapshot); err != nil {
			c.JSON(http.StatusBadRequest, gin.H{"error": "Could not read the snapshot."})
			return
		}
		organizations, _ := snapshot["organizations"].([]any)
		for _, change := range req.Amounts {
			if !setSnapshotBalanceAmount(organizations, change) {
				c.JSON(http.StatusBadRequest, gin.H{"error": "Invalid snapshot balance row."})
				return
			}
		}
		data, err := json.Marshal(snapshot)
		if err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": "Could not encode the snapshot."})
			return
		}
		// Compare with the reviewed data before updating. Repeating the same
		// replacement after a lost response is safe.
		var id int64
		err = db.QueryRow(`UPDATE snapshots SET data = ?
			WHERE id = ? AND month = ? AND (data = ? OR data = ?) RETURNING id`,
			string(data), req.SnapshotID, c.Param("month"), req.ExpectedData, string(data)).Scan(&id)
		if err == sql.ErrNoRows {
			c.JSON(http.StatusConflict, gin.H{"error": "The snapshot changed. Reload the preview to review the latest balances."})
			return
		}
		if err != nil {
			c.JSON(http.StatusInternalServerError, gin.H{"error": "Could not update the snapshot."})
			return
		}
		c.JSON(http.StatusOK, gin.H{"status": "ok"})
	})
}

func setSnapshotBalanceAmount(organizations []any, change snapshotBalanceAmount) bool {
	if *change.OrganizationIndex >= len(organizations) {
		return false
	}
	organization, _ := organizations[*change.OrganizationIndex].(map[string]any)
	balances, _ := organization["balances"].([]any)
	if *change.BalanceIndex >= len(balances) {
		return false
	}
	balance, _ := balances[*change.BalanceIndex].(map[string]any)
	if balance == nil {
		return false
	}
	balance["amount"] = *change.Amount
	return true
}
