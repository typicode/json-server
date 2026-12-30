import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import test from 'node:test'

await test('port 0 prints the assigned port and reachable URLs', { timeout: 10000 }, async (t) => {
  const child = spawn(
    process.execPath,
    ['--experimental-strip-types', 'src/bin.ts', '--port', '0', 'fixtures/db.json'],
    { env: { ...process.env, HOST: 'localhost', FORCE_COLOR: '0', NODE_ENV: 'production' } },
  )
  t.after(() => {
    child.kill()
  })

  const lines = createInterface({ input: child.stdout })
  const output: string[] = []
  for await (const line of lines) {
    output.push(line)
    if (line.endsWith('/posts')) break
  }

  const port = output[0]?.match(/PORT :(\d+)/)?.[1]
  assert.ok(Number(port) > 0)
  const url = `http://localhost:${port}/`
  assert.ok(output.includes(url))
  assert.ok(output.includes(url + 'posts'))
  const response = await fetch(url + 'posts')
  assert.equal(response.status, 200)
})
