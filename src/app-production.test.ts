import assert from 'node:assert/strict'
import test from 'node:test'

import { Low, Memory } from 'lowdb'
import { temporaryDirectoryTask } from 'tempy'

import type { Data } from './service.ts'

await test('production starts without an implicit public directory', async () => {
  const env = process.env['NODE_ENV']
  const cwd = process.cwd()
  await temporaryDirectoryTask(async (dir) => {
    try {
      process.chdir(dir)
      process.env['NODE_ENV'] = 'production'
      const { createApp } = await import('./app.ts')
      const db = new Low<Data>(new Memory<Data>(), {})
      assert.doesNotThrow(() => createApp(db))
      assert.throws(() => createApp(db, { static: ['missing'] }), { code: 'ENOENT' })
    } finally {
      process.chdir(cwd)
      if (env === undefined) delete process.env['NODE_ENV']
      else process.env['NODE_ENV'] = env
    }
  })
})
