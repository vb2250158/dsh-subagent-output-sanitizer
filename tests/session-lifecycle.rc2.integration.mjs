import assert from 'node:assert/strict'
import test from 'node:test'
import { build } from 'esbuild'
import { mkdtemp, rm, rmdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import * as sanitizer from '../lib/index.js'

const root = process.env.DSH_SOURCE_ROOT
if (!root) throw new Error('DSH_SOURCE_ROOT must name the verified Core source checkout.')
const directory = await mkdtemp(resolve('.tmp-tests-'))
const output = join(directory, 'lifecycle-rc2.mjs')
test.after(async () => {
  await rm(output, { force: true })
  await rmdir(directory)
})
await build({
  stdin: {
    contents: `
      export { Context } from '@deepseek-ai/cordis'
      export { default as SessionStore } from '@deepseek-ai/dsh-session-store'
      export { default as SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
      export { MemorySessionDataService, createUnpublishedSession } from '@deepseek-ai/dsh-agent-loop-testkit'
      export { SessionQueryEngine } from '@deepseek-ai/dsh-session-query'
    `,
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  outfile: output,
  tsconfig: resolve(root, 'tsconfig.base.json'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'es2022',
})
const {
  Context, SessionStore, SessionProjectionRegistry, MemorySessionDataService,
  createUnpublishedSession, SessionQueryEngine,
} = await import(pathToFileURL(output))

test('Core RC.2 restores a child delivery once after Session announcement', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(SessionStore)
    await ctx.plugin(MemorySessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    class ExactQuery extends SessionQueryEngine {}
    await ctx.plugin(ExactQuery)
    await ctx.plugin(sanitizer)
    const session = await createUnpublishedSession(ctx, { id: 'sanitizer-lifecycle' })
    const detach = ctx.sessions.enter(session)
    try {
      let announced = false
      ctx.on('session/created', candidate => {
        announced = true
        assert.equal(candidate, session)
        assert.throws(() => candidate.append('user/message', {}), /creat|announc|read.only/i)
      })
      ctx.sessions.announce(session)
      assert.equal(announced, true)
      const unsafe = {
        id: 'original', role: 'user',
        source: { kind: 'subagent-settled', form: 'notice', summary: 'child' },
        content: [{ type: 'tool-call', id: 'report', name: 'report', arguments: '{"output":"finished"}' }],
      }
      const original = session.append('user/message', unsafe, { surfaceOp: 'append' })
      const before = session.seq
      await ctx.serial('agent/created', { agent: { session } })
      assert.equal(session.seq, before + 1)
      const checked = await ctx.sessionQuery.readSurface(session.id)
      assert.equal(checked.events.length, 1)
      assert.deepEqual(checked.events[0].data.content, [{ type: 'text', text: '[Child report]\nfinished' }])
      assert.deepEqual(checked.events[0].sourceEventSeqs, [original.seq])
      await ctx.serial('agent/created', { agent: { session } })
      assert.equal(session.seq, before + 1)
    } finally {
      detach()
    }
  } finally {
    await ctx.fiber.dispose()
  }
})
