---
title: "Go 1.27: go/core stableStringify misses non-finite floats inside structs (cache_key.go:290 unreached, coverage gate 99.8% locally; CI on go 1.22 is 100%)"
id: F-042
status: refined
from_idea: I-045
---

# Go 1.27: go/core stableStringify misses non-finite floats inside structs

## Problem

`stableStringify`'s `reflect.Struct` case (`go/core/cache_key.go:286-305`) rejects a non-finite
struct field through two paths: `errors.As(err, &*json.UnsupportedValueError)` +
`unsupported.Value.CanFloat()`, then a `rejectNonFiniteNumbers` walk whenever Marshal fails.
On Go 1.27 `encoding/json` returns `*json.UnsupportedValueError` with a zero `Value`
(`Value.IsValid() == false`), so the `CanFloat()` branch body is never reached. The rejection
still happens via the walk, but `go/core` coverage drops to 99.8% locally while CI (Go 1.22)
shows 100%: the gate result depends on the toolchain.

## Why now

The local toolchain is Go 1.27.1; a contributor running `scripts/check-go-coverage.sh`
locally gets a false failure.

## Sketch

Delete the `errors.As`/`CanFloat` branch. On any Marshal error, `rejectNonFiniteNumbers`
already walks the struct and panics with `ErrNonFiniteCacheArg` on a non-finite float or
`json.Number`, independent of the error's shape. One path, no version-dependent branch.

## Acceptance criteria

- [ ] `stableStringify` no longer inspects `json.UnsupportedValueError.Value`; non-finite struct fields are rejected only through `rejectNonFiniteNumbers`.
- [ ] `BuildCacheKeyE` returns `ErrNonFiniteCacheArg` for structs holding NaN, +Inf, -Inf (`float64` and `float32`), a nested struct, a pointer field, a map field, a slice field, and a `json.Number("NaN")` field.
- [ ] `go test -cover ./go/core/` reports 100.0% on Go 1.27 and on Go 1.22 (`GOTOOLCHAIN=go1.22.12`).
- [ ] `bash scripts/check-go-coverage.sh` thresholds are unchanged.
