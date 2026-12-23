import assert from 'node:assert/strict'
import test from 'node:test'

import { parseJSON } from './parse-json.ts'

await test('parseJSON', () => {
  assert.deepEqual(parseJSON('{ "posts": [] }'), { posts: [] })
  assert.deepEqual(parseJSON('﻿{ "posts": [] }'), { posts: [] })
  assert.throws(() => parseJSON('﻿{'), SyntaxError)
})
