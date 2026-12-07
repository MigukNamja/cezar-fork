import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

it('never keeps a CEZ_HOME inherited from outside the system temp dir', () => {
  const live = mkdtempSync(join(process.cwd(), '.live-home-'))
  try {
    const run = spawnSync(process.execPath, ['../../node_modules/vitest/vitest.mjs', 'run', '--root', '.', 'src/__fixtures__/home-probe.test.ts'], {
      env: { ...process.env, CEZ_HOME: live },
      encoding: 'utf8',
    })
    expect(run.status).toBe(0)
    expect(readdirSync(live)).toEqual([])
  } finally {
    rmSync(live, { recursive: true, force: true })
  }
  expect(tmpdir()).toBeTruthy()
}, 120_000)
