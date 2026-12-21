import assert from 'node:assert/strict'
import test from 'node:test'
import { desktopSessionId } from '../../radar-core/src/standalone-claude-desktop.js'
import { bindCoworkTarget, coworkRequest, coworkSelection, createClaudeCoworkActionCandidate } from '../src/providers/claude-cowork-action.js'

const blocked = {
  src: 'claude-desktop', action: 'resume', state: 'blocked', reason: 'MAPPING_UNVERIFIED',
  authorized: false, canAccept: false, persistence: 'session-only',
}

test('Cowork full-ID binding, A/B request targets and foreground result receipts are distinct from the blocked transport', () => {
  const now = 1_800_000_000_000, directory = 'abcdef12', cli = 'deadbeef-1111-4111-8111-111111111111'
  const binding = (account, suffix) => ({ account, directory, cli,
    event: { sessionId: desktopSessionId(account, directory), src: 'claude-desktop', ts: now, root: true, state: 'done' },
    mirror: { id: `local_${directory}-1111-4111-8111-11111111111${suffix}`, cli, title: '同名' } })
  const first = binding('fixture-a', 1), second = binding('fixture-b', 2)
  const a = bindCoworkTarget(first), b = bindCoworkTarget(second)
  for (const invalid of [{ account: 'fixture-b' }, { cli: cli.slice(0, -1) + '9' }, { directory: 'deadbeef' },
    { mirror: { id: 'local_abcdef12', cli } }, { mirror: { id: first.mirror.id + '?send=1', cli } },
    { event: { ...first.event, root: false } }]) assert.equal(bindCoworkTarget({ ...first, ...invalid }), undefined)
  assert.equal(coworkRequest(a, b, now), undefined)
  assert.equal(coworkRequest(a, bindCoworkTarget(binding('fixture-a', 2)), now), undefined)
  assert.equal(coworkRequest(a, a, now + 30 * 60_000), undefined)
  for (const [target, other] of [[a, b], [b, a], [a, b]]) {
    const action = coworkRequest(target, target, now + 10)
    assert.equal(action.url, `claude://claude.ai/cowork/${target.id}`)
    const view = { id: target.id, account: target.account, foreground: true, selected: true, loaded: true,
      finishedAt: now, observedAt: now + 100 }
    const expected = { sessionId: target.ref, foreground: true, selected: true, loaded: true, finishedAt: now, observedAt: now + 100 }
    assert.deepEqual(coworkSelection(target, view, now + 100), expected)
    const reply = { ...view, requestId: action.requestId }
    assert.deepEqual(coworkSelection(target, reply, now + 100, action), expected)
    for (const bad of [{ account: other.account }, { id: other.id }, { id: directory }, { selected: false }, { loaded: false },
      { foreground: false }, { finishedAt: now - 1 }, { observedAt: now }, { observedAt: now + 101 }, { requestId: 'other' }]) {
      assert.equal(coworkSelection(target, { ...reply, ...bad }, now + 100, action), undefined)
    }
    assert.equal(coworkSelection(target, reply, now + 10_000, action), undefined)
  }
})

test('Cowork exposes an isolated blocked preview, not a precise capability', () => {
  const candidate = createClaudeCoworkActionCandidate()
  assert.deepEqual(candidate.status(), blocked)
  const { planId, reads, writes, dialogs, risks, ...status } = candidate.preview()
  assert.deepEqual(status, blocked)
  assert.deepEqual([reads, writes, dialogs], [[], [], []])
  assert.ok(risks.length)
  assert.equal('invoke' in candidate, false)
  assert.equal('capabilities' in candidate, false)
  assert.throws(() => candidate.accept({ planId, allow: true }), { code: 'ACTION_UNAVAILABLE' })
  assert.deepEqual(candidate.status(), blocked)
  assert.throws(() => candidate.accept({ planId, allow: true }), { code: 'PLAN_EXPIRED' })
})

test('an authentic digest for a short audit key is not a full destination identity or consent token', () => {
  const account = 'synthetic-account'
  const directory = 'abcdef12'
  const ref = desktopSessionId(account, directory)
  const candidate = createClaudeCoworkActionCandidate()
  const { planId } = candidate.preview()
  assert.throws(() => candidate.accept({ planId: ref, allow: true }), { code: 'INVALID_REQUEST' })
  for (const localId of ['local_abcdef12-1111-4111-8111-111111111111', 'local_abcdef12-2222-4222-8222-222222222222']) {
    assert.throws(() => candidate.accept({ planId, allow: true, localId }), { code: 'INVALID_REQUEST' })
    assert.throws(() => candidate.accept({ planId, allow: true, account, ref, pathname: '/untrusted' }), { code: 'INVALID_REQUEST' })
  }
  assert.deepEqual(candidate.accept({ planId, allow: false }), { ...blocked, decision: 'declined' })
  assert.throws(() => candidate.accept({ planId, allow: false }), { code: 'PLAN_EXPIRED' })
})

test('only the latest preview in this session can be declined; expiry and revocation fence it', () => {
  let time = 0
  const candidate = createClaudeCoworkActionCandidate({ now: () => time })
  const decline = (planId) => candidate.accept({ planId, allow: false })
  const older = candidate.preview().planId
  const current = candidate.preview().planId
  assert.notEqual(older, current)
  assert.throws(() => decline(older), { code: 'PLAN_EXPIRED' })
  const restart = createClaudeCoworkActionCandidate()
  assert.deepEqual(restart.status(), blocked)
  assert.throws(() => restart.accept({ planId: current, allow: false }), { code: 'PLAN_EXPIRED' })
  time = 10 * 60_000
  assert.throws(() => decline(current), { code: 'PLAN_EXPIRED' })
  const revoked = candidate.preview().planId
  assert.deepEqual(candidate.revoke(), blocked)
  assert.deepEqual(candidate.revoke(), blocked)
  assert.throws(() => decline(revoked), { code: 'PLAN_EXPIRED' })
  assert.equal(decline(candidate.preview().planId).decision, 'declined')
})
