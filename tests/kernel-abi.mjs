import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {
  OPERATOR_ID, INTENTION_SCHEMA, RECEIPT_SCHEMA, CAPSULE_SCHEMA,
  assertZeroFloat, canonicalJson, domainDigest, createKernelRuntime, verifyReceipt, verifyCapsule
} from '../js/kernel-abi.mjs';

const GENESIS = '0'.repeat(64);
const M32 = 0xffffffffn;

// 1. Zero-float boundary & canonical domain-separated digest stability.
assert.throws(() => assertZeroFloat({a: 1.5}), /non-integer/);
assert.throws(() => assertZeroFloat({a: Number.NaN}), /non-integer/);
assert.throws(() => assertZeroFloat({a: Number.POSITIVE_INFINITY}), /non-integer/);
assert.equal(canonicalJson({b: 2, a: [1, {d: 4, c: 3}]}), '{"a":[1,{"c":3,"d":4}],"b":2}');
assert.equal(
  domainDigest('vlk.test.v1', {b: 2, a: 1, digest: 'ignored'}),
  domainDigest('vlk.test.v1', {a: 1, b: 2})
);
assert.notEqual(
  domainDigest('vlk.test.v1', {a: 1}),
  domainDigest('vlk.test.v2', {a: 1})
);

const pinned = new Set(['a'.repeat(64)]);
const rt = createKernelRuntime({authorityId: 'vlk.test.auth', initialEpoch: 0, pinnedSources: pinned});

// 2. K1 Fibonacci 10^12 steps — matches README/C11/WASM exact expected registers.
const fibIntention = {
  schema: INTENTION_SCHEMA,
  domain: 'vlk.k1-block.v1',
  ground_version: '1',
  seed: [0, 1, 0, 0],
  program: [['addr', 0, 1], ['addr', 1, 0]],
  coordinate: '1000000000000',
  budget: 100000,
  revision_pin: {source_digest: 'a'.repeat(64), ground_version: '1'}
};
const fibAdm = rt.admit(fibIntention);
assert.equal(fibAdm.decision, 'ADMITTED');
assert.equal(fibAdm.operator_id, OPERATOR_ID);

const fibObs = await rt.observe(fibIntention);
assert.equal(fibObs.ok, true);
assert.deepEqual(fibObs.value, [1115770309, 906757858, 0, 0]);
assert.equal(fibObs.receipt.schema, RECEIPT_SCHEMA);
assert.equal(fibObs.receipt.method, 'ground');
assert.equal(fibObs.receipt.epistemic_tier, 'WITNESS_GROUNDED');
assert.equal(fibObs.capsule.schema, CAPSULE_SCHEMA);
assert.equal(verifyReceipt(fibObs.receipt), true);
assert.equal(verifyCapsule(fibObs.capsule), true);
assertZeroFloat(fibObs.receipt);
assertZeroFloat(fibObs.capsule);

// Unpinned source digest rejected fail-closed.
const driftAdm = rt.admit({...fibIntention, revision_pin: {source_digest: 'b'.repeat(64)}});
assert.equal(driftAdm.decision, 'REFUSED');
assert.match(driftAdm.reason, /source_pin_drift/);

// Tight budget rejected fail-closed.
const lowBudget = await rt.observe({...fibIntention, budget: 10});
assert.equal(lowBudget.ok, false);
assert.equal(lowBudget.receipt.decision, 'REFUSED');
assert.equal(lowBudget.receipt.epistemic_tier, 'REFUSED');
assert.equal(verifyReceipt(lowBudget.receipt), true);

// 3. Scalar affine u32 orbit at 10^12 steps verified against independent modular arithmetic.
const affObs = await rt.observe({
  schema: INTENTION_SCHEMA,
  domain: 'vlk.affine-u32.v1',
  seed: 7, a: 1, b: 3,
  coordinate: '1000000000000',
  budget: 100000
});
assert.equal(affObs.ok, true);
assert.equal(affObs.value[0], Number((7n + 3n * 1000000000000n) & M32));
assert.equal(verifyReceipt(affObs.receipt), true);

// 4. C0.14 driven nonlinear-to-affine domain through canonical ABI.
const roverProg = [['mulr',0,0],['mul',0,2],['add',0,3],['copy',3,2],['mulr',3,0],['addr',1,3],['add',2,3]];
const drivenObs = await rt.observe({
  schema: INTENTION_SCHEMA,
  domain: 'vlk.driven-u32.v1',
  seed: [7, 19, 31, 0],
  layers: Array.from({length: 16}, () => roverProg),
  observed: [0, 1, 2, 3],
  coordinate: '1000000000000',
  budget: 2000003
});
assert.equal(drivenObs.ok, true);
assert.equal(drivenObs.receipt.method, 'driven-ground');
assert.equal(verifyReceipt(drivenObs.receipt), true);
assert.equal(verifyCapsule(drivenObs.capsule), true);

// 5. Forward compare-and-commit (advance) CAS semantics.
const step100 = await rt.advance({
  session_id: 'sess-1',
  expected_coordinate: '0',
  expected_state_digest: GENESIS,
  intention: {...fibIntention, coordinate: '100', revision_pin: null}
});
assert.equal(step100.ok, true);
assert.equal(step100.session.coordinate, '100');

// Stale CAS digest refused without mutating session.
const staleCas = await rt.advance({
  session_id: 'sess-1',
  expected_coordinate: '100',
  expected_state_digest: GENESIS,
  intention: {...fibIntention, coordinate: '250', revision_pin: null}
});
assert.equal(staleCas.ok, false);
assert.equal(staleCas.error, 'cas_state_mismatch');

// Backward coordinate refused.
const backCas = await rt.advance({
  session_id: 'sess-1',
  expected_coordinate: '100',
  expected_state_digest: step100.session.state_digest,
  intention: {...fibIntention, coordinate: '50', revision_pin: null}
});
assert.equal(backCas.ok, false);
assert.equal(backCas.error, 'backward_coordinate_refused');

// Valid continuation 100 -> 250 matches direct 250-step observation.
const step250 = await rt.advance({
  session_id: 'sess-1',
  expected_coordinate: '100',
  expected_state_digest: step100.session.state_digest,
  intention: {...fibIntention, coordinate: '250', revision_pin: null}
});
assert.equal(step250.ok, true);
const direct250 = await rt.observe({...fibIntention, coordinate: '250', revision_pin: null});
assert.deepEqual(step250.session.registers, direct250.value);

// 6. Epoch-fenced authority publication (commit_fenced).
const c1 = rt.commitFenced({
  authority_id: 'vlk.test.auth',
  epoch: 1,
  expected_head_digest: GENESIS,
  receipt: fibObs.receipt
});
assert.equal(c1.ok, true);
assert.equal(c1.current_epoch, 1);

// Stale/duplicate epoch refused.
const staleEpoch = rt.commitFenced({
  authority_id: 'vlk.test.auth',
  epoch: 1,
  expected_head_digest: c1.head_digest,
  receipt: fibObs.receipt
});
assert.equal(staleEpoch.ok, false);
assert.equal(staleEpoch.error, 'stale_epoch_refused');

// Tampered receipt digest refused.
const tampered = {...fibObs.receipt, charged: fibObs.receipt.charged + 1};
const badTamper = rt.commitFenced({
  authority_id: 'vlk.test.auth',
  epoch: 2,
  expected_head_digest: c1.head_digest,
  receipt: tampered
});
assert.equal(badTamper.ok, false);
assert.match(badTamper.error, /receipt_verification_failed/);

// Rehashed HYPOTHESIS receipt refused (observed != authorized).
const hypBody = {...fibObs.receipt, epistemic_tier: 'HYPOTHESIS'};
const hypReceipt = {...hypBody, digest: domainDigest(RECEIPT_SCHEMA, hypBody)};
const badTier = rt.commitFenced({
  authority_id: 'vlk.test.auth',
  epoch: 2,
  expected_head_digest: c1.head_digest,
  receipt: hypReceipt
});
assert.equal(badTier.ok, false);
assert.equal(badTier.error, 'ungrounded_epistemic_tier_refused');

// Wrong authority refused.
const badAuth = rt.commitFenced({
  authority_id: 'imposter',
  epoch: 2,
  expected_head_digest: c1.head_digest,
  receipt: fibObs.receipt
});
assert.equal(badAuth.ok, false);
assert.equal(badAuth.error, 'authority_mismatch');

// 7. Subprocess JSON-lines CLI entrypoint (Windows & Linux safe via fileURLToPath).
const cliPath = fileURLToPath(new URL('../js/kernel-abi.mjs', import.meta.url));
const cliInput = [
  {op: 'observe', payload: {...fibIntention, revision_pin: null}},
  {op: 'verify', payload: fibObs.capsule}
].map(x => JSON.stringify(x)).join('\n') + '\n';
const proc = spawnSync(process.execPath, [cliPath], {input: cliInput, encoding: 'utf8', timeout: 15000});
assert.equal(proc.status, 0, proc.stderr);
const lines = proc.stdout.trim().split('\n').map(JSON.parse);
assert.equal(lines.length, 2);
assert.equal(lines[0].ok, true);
assert.deepEqual(lines[0].value, [1115770309, 906757858, 0, 0]);
assert.equal(lines[1].ok, true);

console.log(JSON.stringify({
  operator: OPERATOR_ID,
  domains: ['vlk.k1-block.v1', 'vlk.affine-u32.v1', 'vlk.driven-u32.v1'],
  fib1e12: fibObs.value,
  casSteps: ['0->100', '100->250'],
  fencedEpoch: rt.authorityState().current_epoch,
  cliChecks: 2
}));
