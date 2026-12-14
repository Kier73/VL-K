# Canonical JSON/WASM Kernel Intention & Realization ABI (`vlk.kernel-intention.v1`)

This document specifies VL-K's transport-agnostic JSON/WASM kernel interface (`operator_id: "vlk.core.run@1"`) for integration with **The Virtual Layer** (`vl.canonical`, `vl.capsule`, `vl.triad`, `vl.authority`, `VLRouter`) and **E-CPU** (`mailcpu` `VirtualLayerRuntime`, receiver-owned Hypervisor admission, and M3 CAS publication).

## Governing Equations

1. **Zero-Float Canonical Commitment** (aligned with The Virtual Layer `vl.canonical`):
   $$\nu(B) = \operatorname{SHA256}\!\left(\text{domain} \parallel \texttt{0x00} \parallel \operatorname{canon}(B_{\setminus\{\nu\}})\right)$$
   where $\operatorname{canon}(\cdot)$ serializes JSON with lexicographically sorted object keys and fails closed if any floating-point number (`!Number.isInteger(x)`), `NaN`, or `±Infinity` appears anywhere in the payload. All $u64$ coordinates are encoded as canonical base-10 strings (`^(0|[1-9][0-9]{0,19})$`, $\le 2^{64}-1$). Wall-clock timings are never placed inside the canonical digest body.

2. **Receiver-Owned Realization Dispatch** (wrapping C0.8 `js/realization.mjs`):
   $$\mathcal{K}_{\text{VL-K}}(I, B) = \begin{cases} (V, R_{\text{admit}}) & \text{if } \exists\, c \in \mathcal{C}_{\text{receiver}}:\; \operatorname{Admit}_c(I, \operatorname{Run}_c(I)) = V \land \operatorname{Cost}(c) \le B \\ \text{Refusal}(R_{\text{refuse}}) & \text{otherwise} \end{cases}$$

3. **Epistemic & Authority Separation** (aligned with E-CPU `SAB` and VL `vl.triad`/`vl.authority`):
   $$\text{observed} \neq \text{authorized} \neq \text{physically realizable}$$
   Only receipts with epistemic tier `WITNESS_GROUNDED` or `PREFIX_GROUNDED` and a valid recomputed $\nu$ may cross `commit_fenced`. `HYPOTHESIS`, `FITTED`, and `REFUSED` proposals are rejected fail-closed.

## Kernel Verbs

| Verb | Purity | Purpose | Failure Semantics |
|---|---|---|---|
| `admit` | Pure | Validate schema, zero-float invariant, domain, coordinate bounds, budget, and optional `revision_pin` (`source_digest`, `ground_version`). | Returns `decision: "REFUSED"`, `epistemic_tier: "REFUSED"`. |
| `observe` | Pure | Route an admitted intention through C0.8 `realize()` over WASM (`js/vlk.mjs`) or exact BigInt bindings (`k1-affine-ground`, `k1-reference`, `driven-ground`), emitting a canonical `vlk.realization-receipt.v1` and a `vl.key-state-capsule.v1`-compatible `capsule`. | Explicit refusal receipt; zero state mutation. |
| `advance` | Session CAS | Forward compare-and-commit on a logical session (`t_target >= t_expected`, `state_digest == expected_state_digest`). | Leaves committed session state untouched on mismatch or budget failure. |
| `commit_fenced` | Authority CAS | Monotonic epoch-fenced publication (`epoch > current_epoch`, `expected_head_digest == current_head_digest`, verified receipt $\nu$, grounded epistemic tier). | Rejects stale epochs, tampered receipts, or ungrounded tiers. |

## Supported Domains

- `vlk.affine-u32.v1`: Scalar affine orbit $x_{t+1} = (a x_t + b) \bmod 2^{32}$ over 4-register state $[x_0, 0, 0, 0]$ for exact $u64$ coordinate $t$.
- `vlk.k1-block.v1`: General K1 4-register $\mathbb{Z}/2^{32}\mathbb{Z}$ instruction block (`set`, `copy`, `add`, `mul`, `addr`, `mulr`, up to 64 instructions), realized via import-free WASM (`dist/vlk.wasm` via `js/vlk.mjs`) when supplied or exact BigInt $5\times 5$ matrix binary powering (`src/vlk1.c` semantics) / bounded reference fallback.
- `vlk.driven-u32.v1`: C0.14 phase-stable nonlinear driver + affine continuation over `js/driven-ground.mjs`.

## Portable Capsule Mapping (`vl.key-state-capsule.v1`)

Every admitted `observe` or `advance` returns a `capsule` object:
```json
{
  "schema": "vl.key-state-capsule.v1",
  "operator_id": "vlk.core.run@1",
  "ground_id": "vlk.k1-block.v1",
  "ground_version": "1",
  "coordinate": "1000000000000",
  "state": {"registers": [1115770309, 906757858, 0, 0]},
  "epistemic_tier": "WITNESS_GROUNDED",
  "digest": "<64-hex domain-separated sha256>"
}
```
Callers in The Virtual Layer (`verifiers/audit.mjs`, `vl.capsule`) or E-CPU (`mailcpu` `VirtualLayerRuntime`) can independently verify `capsule.digest` and `receipt.digest` using `domainDigest` with zero external dependencies.

## CLI / Subprocess Entrypoint

`node js/kernel-abi.mjs` accepts newline-delimited JSON requests `{"op": "admit"|"observe"|"advance"|"commit_fenced"|"verify", "payload": {...}}` and writes one canonical JSON response per line, enabling immediate invocation from Python (`mailcpu` / `VLRouter`) on both Windows and Linux.
