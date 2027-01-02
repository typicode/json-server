import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DEFAULT_SCHEMA_PATH,
  NormalizedAdapter,
  type RawData,
} from './adapters/normalized-adapter.ts'

await test('writes keep the schema from the latest database read', async () => {
  let file: RawData = { $schema: './custom.json', posts: [] }
  const adapter = new NormalizedAdapter({
    async read() {
      return structuredClone(file)
    },
    async write(data) {
      file = data
    },
  })

  const data = await adapter.read()
  assert.deepEqual(data, { posts: [] })
  await adapter.write({ ...data, posts: [{ id: '1' }] })
  assert.deepEqual(file, { $schema: './custom.json', posts: [{ id: '1' }] })

  // Simulate removing the schema while the server is watching the file.
  file = { posts: [] }
  await adapter.read()
  await adapter.write({ posts: [] })
  assert.equal(file.$schema, DEFAULT_SCHEMA_PATH)
})
