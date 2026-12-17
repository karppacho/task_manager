# Load observer

The diagnostic uses a dedicated loopback PostgreSQL instance and a previously reviewed synthetic load plan. Reference values in unit tests are synthetic.

For an independent run, supply the reviewed source revisions in FINISH_BASELINE_SHA and FINISH_CANDIDATE_SHA. Set FINISH_RESOURCE_ID, FINISH_CREATED_AT, FINISH_MANIFEST_DIGESTS (four comma-separated SHA-256 digests) and FINISH_SNAPSHOT_SHA256 for the reviewed synthetic resource. Use the review_demo run ID. The observer checks the manifest, resource ownership, fingerprint, source revisions and trial before running.

Keep the manifests, database URLs, snapshots and generated reports outside version control.
