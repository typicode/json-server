import assert from 'node:assert/strict'
import test from 'node:test'

import { Observer } from './adapters/observer.ts'

await test('Observer ends a failed write and propagates the adapter error', async () => {
  const error = new Error('Write failed')
  const events: string[] = []
  const observer = new Observer<string>({
    async read() {
      return null
    },
    async write() {
      events.push('write')
      throw error
    },
  })
  observer.onWriteStart = () => {
    events.push('start')
  }
  observer.onWriteEnd = () => {
    events.push('end')
  }

  await assert.rejects(observer.write('data'), (err) => err === error)
  assert.deepEqual(events, ['start', 'write', 'end'])
})
