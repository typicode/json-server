import assert from 'node:assert/strict'
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import getPort from 'get-port'
import { Low } from 'lowdb'
import { JSONFile } from 'lowdb/node'

import { NormalizedAdapter } from './adapters/normalized-adapter.ts'
import type { RawData } from './adapters/normalized-adapter.ts'
import { createApp } from './app.ts'
import type { Data } from './service.ts'

await test('writes reach disk before responses and reloads replace data', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'json-server-persistence-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  const filename = join(dir, 'db.json')
  const original = { posts: [{ id: '1', title: 'original' }] }
  await writeFile(filename, JSON.stringify(original))

  const db = new Low<Data>(new NormalizedAdapter(new JSONFile<RawData>(filename)), {})
  await db.read()
  const app = createApp(db, { logger: false })
  const port = await getPort()

  await new Promise<void>((resolve) => {
    const server = app.listen(port, resolve)
    t.after(() => server.close())
  })

  const url = 'http://localhost:' + port + '/posts'
  const headers = { 'Content-Type': 'application/json' }
  const readPosts = async () => JSON.parse(await readFile(filename, 'utf8')).posts

  const created = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ title: 'created' }),
  })
  assert.equal(created.status, 201)
  const post = await created.json()
  assert.deepEqual(await readPosts(), [...original.posts, post])

  const patched = await fetch(url + '/' + post.id, {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ title: 'patched' }),
  })
  assert.equal(patched.status, 200)
  assert.deepEqual(await readPosts(), [...original.posts, await patched.json()])

  const updated = await fetch(url + '/' + post.id, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ title: 'updated' }),
  })
  assert.equal(updated.status, 200)
  assert.deepEqual(await readPosts(), [...original.posts, await updated.json()])

  // The file watcher reloads data through db.read() after an external edit.
  await writeFile(filename, JSON.stringify(original))
  await db.read()
  assert.deepEqual(await (await fetch(url)).json(), original.posts)

  const deleted = await fetch(url + '/1', { method: 'DELETE' })
  assert.equal(deleted.status, 200)
  await deleted.text()
  assert.deepEqual(await readPosts(), [])
})
