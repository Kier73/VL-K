// Canonical JSON/WASM Kernel Intention & Realization ABI (vlk.kernel-intention.v1 / vlk.core.run@1).
// Zero-float canonical boundary, domain-separated SHA-256 commitments, C0.8 realization dispatch,
// K0/K1 WASM or exact BigInt bindings, CAS advance, and epoch-fenced publication.
import {createHash} from 'node:crypto';
import {createInterface} from 'node:readline';
import {pathToFileURL} from 'node:url';
import {realize,RealizationRefusal} from './realization.mjs';
import {dependencyIntention} from './dependency-ground.mjs';
import {drivenBinding} from './driven-ground.mjs';

export const OPERATOR_ID = 'vlk.core.run@1';
export const INTENTION_SCHEMA = 'vlk.kernel-intention.v1';
export const RECEIPT_SCHEMA = 'vlk.realization-receipt.v1';
export const CAPSULE_SCHEMA = 'vl.key-state-capsule.v1';
export const COMMIT_SCHEMA = 'vlk.fenced-commit.v1';

const M32 = 0xffffffffn;
const MOD32 = 1n << 32n;
const MAX_U64 = (1n << 64n) - 1n;
const VALID_OPS = new Set(['set','copy','add','mul','addr','mulr']);
const GROUNDED_TIERS = new Set(['WITNESS_GROUNDED','PREFIX_GROUNDED']);
const GENESIS_DIGEST = '0'.repeat(64);

export function assertZeroFloat(value, path = '$') {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new TypeError(`non-integer or unsafe number at ${path}`);
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) assertZeroFloat(value[i], `${path}[${i}]`);
    return;
  }
  if (typeof value === 'object') {
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
      throw new TypeError(`non-plain object at ${path}`);
    }
    for (const k of Object.keys(value)) assertZeroFloat(value[k], `${path}.${k}`);
    return;
  }
  throw new TypeError(`unsupported type ${typeof value} at ${path}`);
}

export function canonicalJson(value) {
  assertZeroFloat(value);
  const encode = v => {
    if (v === null || typeof v !== 'object') return JSON.stringify(v);
    if (Array.isArray(v)) return '[' + v.map(encode).join(',') + ']';
    const keys = Object.keys(v).sort();
    return '{' + keys.map(k => JSON.stringify(k) + ':' + encode(v[k])).join(',') + '}';
  };
  return encode(value);
}

export function domainDigest(domain, body, excludeKeys = ['digest']) {
  if (typeof domain !== 'string' || !domain.length) throw new TypeError('invalid digest domain');
  assertZeroFloat(body);
  const filtered = {};
  for (const k of Object.keys(body)) {
    if (!excludeKeys.includes(k)) filtered[k] = body[k];
  }
  const h = createHash('sha256');
  h.update(domain, 'utf8');
  h.update(Buffer.from([0]));
  h.update(canonicalJson(filtered), 'utf8');
  return h.digest('hex');
}

function parseU64(s) {
  if (typeof s !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(s)) throw new RangeError('expected canonical u64 decimal string');
  const n = BigInt(s);
  if (n > MAX_U64) throw new RangeError('u64 overflow');
  return n;
}

function isU32(x) {
  return Number.isInteger(x) && x >= 0 && x <= 0xffffffff;
}

function validateProgram(program) {
  if (!Array.isArray(program) || program.length > 64) throw new TypeError('invalid program length');
  return program.map(ins => {
    if (!Array.isArray(ins) || ins.length !== 3 || !VALID_OPS.has(ins[0])) throw new TypeError('invalid instruction');
    const [op, d, x] = ins;
    if (!Number.isInteger(d) || d < 0 || d > 3) throw new RangeError('invalid destination register');
    if (['copy','addr','mulr'].includes(op)) {
      if (!Number.isInteger(x) || x < 0 || x > 3) throw new RangeError('invalid source register');
    } else if (!isU32(x)) {
      throw new RangeError('invalid u32 immediate');
    }
    return Object.freeze([op, d, x]);
  });
}

// Exact K1 5x5 affine matrix compiler and binary powering over Z/(2^32), matching src/vlk1.c.
function compileAffineMatrix(program) {
  const mat = Array.from({length: 5}, (_, r) => Array.from({length: 5}, (_, c) => (r === c ? 1n : 0n)));
  for (const [op, d, x] of program) {
    if (op === 'mulr') return null;
    if (op === 'set') {
      for (let c = 0; c < 4; c++) mat[d][c] = 0n;
      mat[d][4] = BigInt(x);
    } else if (op === 'copy') {
      mat[d] = mat[x].slice();
    } else if (op === 'add') {
      mat[d][4] = (mat[d][4] + BigInt(x)) & M32;
    } else if (op === 'mul') {
      const k = BigInt(x);
      for (let c = 0; c < 5; c++) mat[d][c] = (mat[d][c] * k) & M32;
    } else if (op === 'addr') {
      for (let c = 0; c < 5; c++) mat[d][c] = (mat[d][c] + mat[x][c]) & M32;
    }
  }
  return mat;
}

function matMul5(A, B) {
  const out = Array.from({length: 5}, () => [0n,0n,0n,0n,0n]);
  for (let i = 0; i < 5; i++) {
    for (let k = 0; k < 5; k++) {
      const aik = A[i][k];
      if (!aik) continue;
      for (let j = 0; j < 5; j++) out[i][j] = (out[i][j] + aik * B[k][j]) & M32;
    }
  }
  return out;
}

function matVec5(M, v) {
  const out = [0n,0n,0n,0n,0n];
  for (let i = 0; i < 5; i++) {
    let s = 0n;
    for (let j = 0; j < 5; j++) s = (s + M[i][j] * v[j]) & M32;
    out[i] = s;
  }
  return out;
}

function matPowApply(M, seed, steps) {
  let base = M;
  let vec = [...seed.map(BigInt), 1n];
  let n = steps;
  while (n > 0n) {
    if (n & 1n) vec = matVec5(base, vec);
    n >>= 1n;
    if (n > 0n) base = matMul5(base, base);
  }
  return vec.slice(0, 4).map(Number);
}

function runK1Reference(seed, program, steps) {
  const r = seed.map(BigInt);
  for (let i = 0n; i < steps; i++) {
    for (const [op, d, x] of program) {
      if (op === 'set') r[d] = BigInt(x);
      else if (op === 'copy') r[d] = r[x];
      else if (op === 'add') r[d] = (r[d] + BigInt(x)) & M32;
      else if (op === 'mul') r[d] = (r[d] * BigInt(x)) & M32;
      else if (op === 'addr') r[d] = (r[d] + r[x]) & M32;
      else if (op === 'mulr') r[d] = (r[d] * r[x]) & M32;
    }
  }
  return r.map(Number);
}

function popcountAndBits(n) {
  let pop = 0, bits = 0, x = n;
  while (x > 0n) { if (x & 1n) pop++; bits++; x >>= 1n; }
  return {pop, bits};
}

function k1GroundCost(programLen, steps) {
  if (steps === 0n || programLen === 0) return 1;
  const {pop, bits} = popcountAndBits(steps);
  return 5 * programLen + 25 * pop + 125 * Math.max(0, bits - 1);
}

function buildK1Candidates(wasmKernel) {
  const candidates = [];
  if (wasmKernel) {
    candidates.push({
      id: 'wasm-k1-ground',
      probe(i) {
        if (i.domain !== 'vlk.k1-block.v1' && i.domain !== 'vlk.affine-u32.v1') return null;
        if (!compileAffineMatrix(i.program)) return null;
        const cost = k1GroundCost(i.program.length, i.steps);
        return cost <= 1000000 ? cost : null;
      },
      run(i, cost) {
        const res = wasmKernel.evaluate({seed: i.seed, program: i.program, steps: i.steps, budget: cost, mode: 'ground'});
        if (res.status !== 0) throw new Error(`wasm ground failed: ${res.status}`);
        return {registers: res.registers, backend: 'wasm', method: res.method, work: res.work};
      },
      admit(i, p) {
        const mat = compileAffineMatrix(i.program);
        const expected = matPowApply(mat, i.seed, i.steps);
        if (JSON.stringify(p.registers) !== JSON.stringify(expected)) throw new Error('wasm ground oracle mismatch');
        return p;
      }
    });
    candidates.push({
      id: 'wasm-k1-reference',
      probe(i) {
        if (i.domain !== 'vlk.k1-block.v1' && i.domain !== 'vlk.affine-u32.v1') return null;
        if (i.steps > 100000n) return null;
        const cost = Math.max(1, Number(i.steps) * Math.max(1, i.program.length));
        return cost <= 1000000 ? cost : null;
      },
      run(i, cost) {
        const res = wasmKernel.evaluate({seed: i.seed, program: i.program, steps: i.steps, budget: cost, mode: 'reference'});
        if (res.status !== 0) throw new Error(`wasm ref failed: ${res.status}`);
        return {registers: res.registers, backend: 'wasm', method: res.method, work: res.work};
      },
      admit(i, p) {
        const expected = runK1Reference(i.seed, i.program, i.steps);
        if (JSON.stringify(p.registers) !== JSON.stringify(expected)) throw new Error('wasm ref oracle mismatch');
        return p;
      }
    });
  }
  candidates.push({
    id: 'bigint-k1-ground',
    probe(i) {
      if (i.domain !== 'vlk.k1-block.v1' && i.domain !== 'vlk.affine-u32.v1') return null;
      if (!compileAffineMatrix(i.program)) return null;
      const cost = k1GroundCost(i.program.length, i.steps);
      return cost <= 1000000 ? cost : null;
    },
    run(i, cost) {
      const mat = compileAffineMatrix(i.program);
      const registers = i.steps === 0n || i.program.length === 0 ? i.seed.slice() : matPowApply(mat, i.seed, i.steps);
      return {registers, backend: 'bigint', method: i.steps === 0n || i.program.length === 0 ? 'identity' : 'ground', work: cost};
    },
    admit(i, p) {
      if (i.steps <= 64n) {
        const ref = runK1Reference(i.seed, i.program, i.steps);
        if (JSON.stringify(p.registers) !== JSON.stringify(ref)) throw new Error('ground-vs-ref contradiction');
      } else {
        // Independent algebraic self-check: split steps = (steps - 1) + 1.
        const mat = compileAffineMatrix(i.program);
        const prev = matPowApply(mat, i.seed, i.steps - 1n);
        const step1 = runK1Reference(prev, i.program, 1n);
        if (JSON.stringify(p.registers) !== JSON.stringify(step1)) throw new Error('ground step-consistency contradiction');
      }
      return p;
    }
  });
  candidates.push({
    id: 'bigint-k1-reference',
    probe(i) {
      if (i.domain !== 'vlk.k1-block.v1' && i.domain !== 'vlk.affine-u32.v1') return null;
      if (i.steps > 10000n) return null;
      return Math.max(1, Number(i.steps) * Math.max(1, i.program.length));
    },
    run(i, cost) {
      const registers = runK1Reference(i.seed, i.program, i.steps);
      return {registers, backend: 'bigint', method: i.steps === 0n ? 'identity' : 'reference', work: cost};
    },
    admit(i, p) {
      if (!Array.isArray(p.registers) || p.registers.length !== 4 || !p.registers.every(isU32)) throw new Error('invalid register vector');
      return p;
    }
  });
  return candidates;
}

export function verifyReceipt(receipt) {
  assertZeroFloat(receipt);
  if (receipt.schema !== RECEIPT_SCHEMA) throw new Error('unexpected receipt schema');
  if (typeof receipt.digest !== 'string' || !/^[0-9a-f]{64}$/.test(receipt.digest)) throw new Error('invalid receipt digest');
  const expected = domainDigest(RECEIPT_SCHEMA, receipt, ['digest']);
  if (receipt.digest !== expected) throw new Error('receipt digest mismatch');
  return true;
}

export function verifyCapsule(capsule) {
  assertZeroFloat(capsule);
  if (capsule.schema !== CAPSULE_SCHEMA) throw new Error('unexpected capsule schema');
  if (typeof capsule.digest !== 'string' || !/^[0-9a-f]{64}$/.test(capsule.digest)) throw new Error('invalid capsule digest');
  const expected = domainDigest(CAPSULE_SCHEMA, capsule, ['digest']);
  if (capsule.digest !== expected) throw new Error('capsule digest mismatch');
  return true;
}

export function createKernelRuntime({wasmKernel = null, authorityId = 'vlk.local', initialEpoch = 0, pinnedSources = null} = {}) {
  if (typeof authorityId !== 'string' || !authorityId.length) throw new TypeError('invalid authorityId');
  if (!Number.isSafeInteger(initialEpoch) || initialEpoch < 0) throw new TypeError('invalid initialEpoch');
  const sessions = new Map();
  let currentEpoch = initialEpoch;
  let headDigest = GENESIS_DIGEST;
  const commits = [];

  function normalizeIntention(raw) {
    assertZeroFloat(raw);
    if (!raw || raw.schema !== INTENTION_SCHEMA) throw new Error(`expected schema ${INTENTION_SCHEMA}`);
    const domain = raw.domain;
    if (!['vlk.affine-u32.v1','vlk.k1-block.v1','vlk.driven-u32.v1'].includes(domain)) throw new Error(`unsupported domain: ${domain}`);
    const budget = raw.budget;
    if (!Number.isSafeInteger(budget) || budget < 0 || budget > 10000000) throw new RangeError('invalid budget');
    const steps = parseU64(raw.coordinate);
    if (raw.revision_pin !== undefined && raw.revision_pin !== null) {
      const pin = raw.revision_pin;
      if (typeof pin.source_digest !== 'string' || !/^[0-9a-f]{64}$/.test(pin.source_digest)) throw new Error('invalid revision_pin.source_digest');
      if (pinnedSources && !pinnedSources.has(pin.source_digest)) throw new Error('source_pin_drift: unpinned source_digest');
    }
    let seed, program, layers, observed;
    if (domain === 'vlk.affine-u32.v1') {
      if (!isU32(raw.seed) || !isU32(raw.a) || !isU32(raw.b)) throw new RangeError('invalid affine u32 parameters');
      seed = Object.freeze([raw.seed, 0, 0, 0]);
      program = Object.freeze([Object.freeze(['mul', 0, raw.a]), Object.freeze(['add', 0, raw.b])]);
    } else if (domain === 'vlk.k1-block.v1') {
      if (!Array.isArray(raw.seed) || raw.seed.length !== 4 || !raw.seed.every(isU32)) throw new RangeError('invalid 4-register seed');
      seed = Object.freeze(raw.seed.slice());
      program = Object.freeze(validateProgram(raw.program));
    } else {
      if (!Array.isArray(raw.seed) || raw.seed.length !== 4 || !raw.seed.every(isU32)) throw new RangeError('invalid driven seed');
      if (!Array.isArray(raw.layers) || raw.layers.length < 1 || raw.layers.length > 64) throw new RangeError('invalid driven layers');
      seed = Object.freeze(raw.seed.slice());
      layers = Object.freeze(raw.layers.map(p => Object.freeze(validateProgram(p))));
      observed = Object.freeze(Array.isArray(raw.observed) ? raw.observed.slice() : [0,1,2,3]);
    }
    const intentionDigest = domainDigest(INTENTION_SCHEMA, raw, []);
    return Object.freeze({
      raw, domain, budget, steps, coordinate: raw.coordinate, seed, program, layers, observed,
      ground_version: String(raw.ground_version ?? '1'),
      intention_digest: intentionDigest
    });
  }

  function admit(rawIntention) {
    try {
      const norm = normalizeIntention(rawIntention);
      return Object.freeze({
        decision: 'ADMITTED',
        operator_id: OPERATOR_ID,
        domain: norm.domain,
        ground_version: norm.ground_version,
        coordinate: norm.coordinate,
        budget: norm.budget,
        epistemic_tier: 'WITNESS_GROUNDED',
        intention_digest: norm.intention_digest
      });
    } catch (err) {
      return Object.freeze({
        decision: 'REFUSED',
        operator_id: OPERATOR_ID,
        epistemic_tier: 'REFUSED',
        reason: err.message
      });
    }
  }

  async function observe(rawIntention) {
    const admission = admit(rawIntention);
    if (admission.decision !== 'ADMITTED') {
      const body = {
        schema: RECEIPT_SCHEMA,
        operator_id: OPERATOR_ID,
        decision: 'REFUSED',
        epistemic_tier: 'REFUSED',
        reason: admission.reason,
        selected: null,
        charged: 0
      };
      return {
        ok: false,
        receipt: Object.freeze({...body, digest: domainDigest(RECEIPT_SCHEMA, body)}),
        capsule: null
      };
    }
    const norm = normalizeIntention(rawIntention);
    try {
      let value, dispReceipt;
      if (norm.domain === 'vlk.driven-u32.v1') {
        const dep = dependencyIntention(norm.layers, 32, norm.observed, norm.seed, norm.steps);
        const out = await realize(dep, [drivenBinding()], norm.budget);
        value = {registers: out.value, backend: 'bigint', method: 'driven-ground', work: out.receipt.charged};
        dispReceipt = out.receipt;
      } else {
        const req = Object.freeze({domain: norm.domain, seed: norm.seed, program: norm.program, steps: norm.steps});
        const out = await realize(req, buildK1Candidates(wasmKernel), norm.budget);
        value = out.value;
        dispReceipt = out.receipt;
      }
      const capsuleBody = {
        schema: CAPSULE_SCHEMA,
        operator_id: OPERATOR_ID,
        ground_id: norm.domain,
        ground_version: norm.ground_version,
        coordinate: norm.coordinate,
        state: {registers: value.registers},
        epistemic_tier: 'WITNESS_GROUNDED'
      };
      const capsule = Object.freeze({...capsuleBody, digest: domainDigest(CAPSULE_SCHEMA, capsuleBody)});
      const receiptBody = {
        schema: RECEIPT_SCHEMA,
        operator_id: OPERATOR_ID,
        decision: 'ADMITTED',
        domain: norm.domain,
        ground_version: norm.ground_version,
        intention_digest: norm.intention_digest,
        coordinate: norm.coordinate,
        selected: dispReceipt.selected,
        backend: value.backend,
        method: value.method,
        budget: dispReceipt.budget,
        charged: dispReceipt.charged,
        work: value.work,
        trace: dispReceipt.trace.map(t => (t.cost === undefined ? {id: t.id, status: t.status} : {id: t.id, status: t.status, cost: t.cost})),
        epistemic_tier: 'WITNESS_GROUNDED',
        capsule_digest: capsule.digest
      };
      const receipt = Object.freeze({...receiptBody, digest: domainDigest(RECEIPT_SCHEMA, receiptBody)});
      return {ok: true, value: value.registers, receipt, capsule, diagnostics: {timing_ms: dispReceipt.timing}};
    } catch (err) {
      const r = err instanceof RealizationRefusal ? err.receipt : null;
      const body = {
        schema: RECEIPT_SCHEMA,
        operator_id: OPERATOR_ID,
        decision: 'REFUSED',
        domain: norm.domain,
        intention_digest: norm.intention_digest,
        coordinate: norm.coordinate,
        selected: null,
        budget: norm.budget,
        charged: r ? r.charged : 0,
        trace: r ? r.trace.map(t => (t.cost === undefined ? {id: t.id, status: t.status} : {id: t.id, status: t.status, cost: t.cost})) : [],
        epistemic_tier: 'REFUSED',
        reason: err.message
      };
      return {
        ok: false,
        receipt: Object.freeze({...body, digest: domainDigest(RECEIPT_SCHEMA, body)}),
        capsule: null
      };
    }
  }

  async function advance(req) {
    assertZeroFloat(req);
    const {session_id, expected_coordinate, expected_state_digest, intention} = req;
    if (typeof session_id !== 'string' || !session_id.length) throw new TypeError('invalid session_id');
    const expCoord = parseU64(expected_coordinate);
    const targetCoord = parseU64(intention?.coordinate);
    if (targetCoord < expCoord) {
      return {ok: false, error: 'backward_coordinate_refused', session: sessions.get(session_id) ?? null};
    }
    const existing = sessions.get(session_id);
    if (existing) {
      if (existing.coordinate !== expected_coordinate || existing.state_digest !== expected_state_digest) {
        return {ok: false, error: 'cas_state_mismatch', session: existing};
      }
    } else if (expected_state_digest !== GENESIS_DIGEST || expCoord !== 0n) {
      return {ok: false, error: 'cas_genesis_mismatch', session: null};
    }
    const deltaIntention = existing
      ? {...intention, seed: existing.registers, coordinate: String(targetCoord - expCoord)}
      : intention;
    const obs = await observe(deltaIntention);
    if (!obs.ok) return {ok: false, error: 'realization_refused', receipt: obs.receipt, session: existing ?? null};
    const nextCapsuleBody = {
      schema: CAPSULE_SCHEMA,
      operator_id: OPERATOR_ID,
      ground_id: obs.capsule.ground_id,
      ground_version: obs.capsule.ground_version,
      coordinate: String(targetCoord),
      state: {registers: obs.value},
      epistemic_tier: obs.capsule.epistemic_tier
    };
    const nextCapsule = Object.freeze({...nextCapsuleBody, digest: domainDigest(CAPSULE_SCHEMA, nextCapsuleBody)});
    const nextSession = Object.freeze({
      session_id,
      coordinate: String(targetCoord),
      registers: obs.value,
      state_digest: nextCapsule.digest
    });
    sessions.set(session_id, nextSession);
    return {ok: true, session: nextSession, receipt: obs.receipt, capsule: nextCapsule};
  }

  function commitFenced(req) {
    assertZeroFloat(req);
    const {authority_id, epoch, expected_head_digest, receipt} = req;
    if (authority_id !== authorityId) return {ok: false, error: 'authority_mismatch'};
    if (!Number.isSafeInteger(epoch) || epoch <= currentEpoch) return {ok: false, error: 'stale_epoch_refused', current_epoch: currentEpoch};
    if (expected_head_digest !== headDigest) return {ok: false, error: 'head_digest_mismatch', current_head_digest: headDigest};
    try {
      verifyReceipt(receipt);
    } catch (err) {
      return {ok: false, error: `receipt_verification_failed: ${err.message}`};
    }
    if (receipt.decision !== 'ADMITTED' || !GROUNDED_TIERS.has(receipt.epistemic_tier)) {
      return {ok: false, error: 'ungrounded_epistemic_tier_refused', epistemic_tier: receipt.epistemic_tier};
    }
    const commitBody = {
      schema: COMMIT_SCHEMA,
      operator_id: OPERATOR_ID,
      authority_id: authorityId,
      epoch,
      prev_head_digest: headDigest,
      receipt_digest: receipt.digest,
      capsule_digest: receipt.capsule_digest ?? null,
      epistemic_tier: receipt.epistemic_tier
    };
    const commit = Object.freeze({...commitBody, digest: domainDigest(COMMIT_SCHEMA, commitBody)});
    currentEpoch = epoch;
    headDigest = commit.digest;
    commits.push(commit);
    return {ok: true, commit, current_epoch: currentEpoch, head_digest: headDigest};
  }

  return Object.freeze({
    admit,
    observe,
    advance,
    commitFenced,
    authorityState: () => Object.freeze({authority_id: authorityId, current_epoch: currentEpoch, head_digest: headDigest, commits: commits.length}),
    sessionState: id => sessions.get(id) ?? null
  });
}

// JSON-lines stdio entrypoint when run directly: `node js/kernel-abi.mjs`.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const rt = createKernelRuntime();
  const rl = createInterface({input: process.stdin, crlfDelay: Infinity});
  (async () => {
    for await (const line of rl) {
      if (!line.trim()) continue;
      let res;
      try {
        const msg = JSON.parse(line);
        if (msg.op === 'admit') res = {ok: true, result: rt.admit(msg.payload)};
        else if (msg.op === 'observe') res = await rt.observe(msg.payload);
        else if (msg.op === 'advance') res = await rt.advance(msg.payload);
        else if (msg.op === 'commit_fenced') res = rt.commitFenced(msg.payload);
        else if (msg.op === 'verify') {
          if (msg.payload?.schema === RECEIPT_SCHEMA) res = {ok: verifyReceipt(msg.payload)};
          else if (msg.payload?.schema === CAPSULE_SCHEMA) res = {ok: verifyCapsule(msg.payload)};
          else res = {ok: false, error: 'unknown schema'};
        } else res = {ok: false, error: 'unknown op'};
      } catch (err) {
        res = {ok: false, error: err.message};
      }
      process.stdout.write(JSON.stringify(res) + '\n');
    }
  })();
}
