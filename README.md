# Gate #72 offline components

This branch is an independent tooling export, not a serving build or a merge candidate. The first export contains the reviewed-scope measurement tooling from `335ed4316e2a04539b0348e2b68ba47da68a2755`, including protocol source from `3ed1eca018bf05518c4ed48dcfb221b9f49f2655`. No application/provider history, private captures, approval, or production state is included. The fixture manifests and Node oracle captures used by the real gate are separate, controlled inputs and are not supplied here.

The analysis helpers and offline contract tests can be used without the serving application. From `go-pipe/benchmark/measure`, run `python -m pytest -q test_gate.py test_evidence.py` and, in a separate process with both the current directory and its `adapter` directory on `PYTHONPATH`, `python -m pytest -q adapter`. Build and test the Go protocol executable separately as described in the [supervisor README](go-pipe/benchmark/measure/adapter/supervisor/README.md). This protocol build intentionally refuses `setup`; do not put it in a gate execution plan.

No full-request or performance results, cgroup setup, `buildReceipt`, or sandbox approvals are implied. Do not run #72 from this export unless it is later completed with actual serving builds, reviewed instrumentation and external approvals.
