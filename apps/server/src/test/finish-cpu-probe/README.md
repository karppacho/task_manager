# Offline CPU probe

This diagnostic compares local startup costs without sending application requests. It requires separate reviewed worktrees and exact commit IDs supplied in FINISH_BASE_SHA, FINISH_OBSERVER_SHA, FINISH_BASELINE_SHA and FINISH_CANDIDATE_SHA.

The script checks the selected commits and working trees before collecting metrics. Keep generated evidence under the ignored .tmp directory.
